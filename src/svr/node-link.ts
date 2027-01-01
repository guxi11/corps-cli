// svr 一侧的节点链路 (热载模块; 协议 docs/design/multi-deploy-cochannel.md 附录 A, 纯规则 shared/node-link.ts):
//   · `GET /node/link` 升级: 来源闸 → 握手头 → 限频 → 经 daemon socket `GET /node/key` 查钥 (短缓存) → 时窗 / nonce / 验签 → 收下;
//   · 连接内: ping 在这里就答 (保活不打扰 daemon), 其余帧 (含 hello) 原样 `POST /node/frame` 给 daemon, 它回的帧由这里编 seq 发回;
//   · 每 15s (及每次变化) 把在线链路的快照 `POST /node/links` 报给 daemon —— daemon 重启后表自己长回来, 回包里点名已撤销的就地 4001 断开;
//   · `POST /node/redeem` (节点 `corps attach` 时) 原样转给 daemon, 带真实客户端地址头 (daemon 按它限流)。
//
// ⚠ 明文 WS: 缺省只收 loopback 来源 (svr.nodeLink.allowRemote 关), 只适合同机 / 受信网络验证; 跨机前必须加 TLS (§8.7-1)。
//
// 跨热载的状态全在 state.bag (连接表 / nonce 表 / 查钥缓存 / 握手计数 / 定时器): 已建立的连接持有接受它那一代的闭包,
// 新一代只接新连接; 表是共享的, 所以「同节点重连取代旧连接」跨代也成立。
import { randomBytes } from "node:crypto";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Logger } from "pino";
import { WebSocketServer, type WebSocket } from "ws";
import { WEB_CLIENT_SUFFIX, header } from "../shared/brand-ids.js";
import { DAEMON_TOKEN_HEADER, readDaemonToken } from "../shared/daemon-token.js";
import { frameTimeoutMs } from "../shared/node-replica.js";
import {
  CLOSE, HANDSHAKES_PER_MIN, LINK_PATH, MAX_FRAME, NONCE_TTL_MS, PING_SEC, judgeHandshake, parseFrame, parseHandshake, rejectResponse,
  remoteAllowed, seqCounter, viaProxy, type Frame, type KeyAnswer, type RejectCode,
} from "../shared/node-link.js";

/** daemon 回非 200 且没给帧时要不要叫节点重发: 只有网关类 (502/503/504) 或 daemon 明说可重试。500 (处理函数抛了) 之类重发同一帧还是 500 ——
 *  标可重试会让节点上行队头永远堵着。 */
export const hubErrorRetry = (status: number, body: Record<string, unknown>): boolean => status >= 502 || body.retry === true;

export interface NodeLinkDeps {
  log: Logger;
  /** 跨热载的状态袋 (SvrState.bag)。 */
  bag: Map<string, unknown>;
  daemonSock: string;
  /** 现读: 是否接受非 loopback 来源 (svr.nodeLink.allowRemote)。 */
  allowRemote: () => boolean;
  /** 现读 daemon 口令 (/node/* 是 guarded 路由)。缺省读 <home>/daemon-token。 */
  daemonToken?: () => string;
  now?: () => number;
}

interface LinkConn { ws: WebSocket; nodeId: string; connId: string; remote: string; since: number; lastSeen: number; label?: string }

const KEY_TTL_MS = 5_000;
const HELLO_TIMEOUT_MS = 10_000;
const SNAPSHOT_MS = 15_000;
const MAX_REDEEM_BODY = 16 * 1024;

/** state.bag 里按键取 (没有就建) —— 键名就是契约, 别改。 */
const slot = <T>(bag: Map<string, unknown>, key: string, init: () => T): T => {
  if (!bag.has(key)) bag.set(key, init());
  return bag.get(key) as T;
};

type DaemonReply = { status: number; body: Record<string, unknown> } | undefined;

export const createNodeLink = (deps: NodeLinkDeps) => {
  const now = deps.now ?? Date.now;
  const log = deps.log;
  const token = deps.daemonToken ?? (() => readDaemonToken());
  const links = slot(deps.bag, "nodeLinks", () => new Map<string, LinkConn>());
  const nonces = slot(deps.bag, "nodeNonces", () => new Map<string, number>());
  const keyCache = slot(deps.bag, "nodeKeyCache", () => new Map<string, { at: number; answer: KeyAnswer }>());
  const attempts = slot(deps.bag, "nodeHandshakes", () => new Map<string, number[]>());
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });

  /** 打 daemon 控制 socket (带口令; 有 peer 时带真实客户端地址头)。连不上 = undefined。 */
  const daemon = (method: string, path: string, body?: unknown, peer?: string, timeoutMs = 5_000): Promise<DaemonReply> =>
    new Promise((resolve) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request({
        socketPath: deps.daemonSock, method, path, timeout: timeoutMs,
        headers: {
          [DAEMON_TOKEN_HEADER]: token(), ...(data ? { "content-type": "application/json", "content-length": String(data.length) } : {}),
          ...(peer ? { [header(WEB_CLIENT_SUFFIX)]: peer } : {}),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try { resolve({ status: res.statusCode ?? 502, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }); }
          catch { resolve({ status: res.statusCode ?? 502, body: {} }); }
        });
        res.on("error", () => resolve(undefined));
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", () => resolve(undefined));
      req.end(data);
    });

  /** 查钥: 只缓存「有效」的回答 (5s); 撤销 / 未登记每次现问 —— 刚 attach 的节点不用等缓存过期, 撤销最迟 5s 生效。 */
  const keyOf = async (nodeId: string): Promise<KeyAnswer> => {
    const hit = keyCache.get(nodeId);
    if (hit && now() - hit.at < KEY_TTL_MS) return hit.answer;
    const r = await daemon("GET", `/node/key?id=${encodeURIComponent(nodeId)}`);
    if (!r) return { ok: false, code: "hub-down", reason: "svr 连不上中枢 daemon 的控制 socket" };
    const b = r.body;
    if (r.status === 200 && typeof b.pubkey === "string" && typeof b.hubId === "string") {
      const answer: KeyAnswer = { ok: true, pubkey: b.pubkey, hubId: b.hubId, owner: String(b.owner ?? ""), label: String(b.label ?? "") };
      keyCache.set(nodeId, { at: now(), answer });
      return answer;
    }
    keyCache.delete(nodeId);
    if (b.code === "revoked" || b.code === "unknown-node") return { ok: false, code: b.code, reason: String(b.reason ?? b.code) };
    return { ok: false, code: "hub-down", reason: `中枢 daemon 查钥失败 (http ${r.status}${b.reason ? `: ${String(b.reason)}` : ""})` };
  };

  const sweepNonces = (t: number): void => { for (const [n, exp] of nonces) if (exp <= t) nonces.delete(n); };
  /** 同一 (来源地址, nodeId) 一分钟内的握手次数 (含失败的); 超了 rate-limited。按来源分开计: 知道某个 nodeId 的人
   *  从别处刷握手只会把自己限住, 挡不住真节点 (跨机后这点才要紧, 现在缺省只收本机)。顺手清掉一分钟内没动静的键。 */
  const tooMany = (remote: string, nodeId: string, t: number): boolean => {
    const key = `${remote}|${nodeId}`;
    const recent = (attempts.get(key) ?? []).filter((x) => t - x < 60_000);
    recent.push(t);
    attempts.set(key, recent);
    for (const [k, xs] of attempts) if (!xs.some((x) => t - x < 60_000)) attempts.delete(k);
    return recent.length > HANDSHAKES_PER_MIN;
  };

  const reject = (socket: Duplex, code: RejectCode, reason: string, ctx: Record<string, unknown>, extra: Record<string, number> = {}): void => {
    log.warn({ ...ctx, code, reason }, "node link: handshake rejected");
    try { socket.end(rejectResponse(code, reason, extra)); } catch { /* 对端已走 */ }
    setTimeout(() => socket.destroy(), 1000).unref();
  };

  // ── 在线链路快照 → daemon ──
  const snapshot = async (): Promise<void> => {
    const view = [...links.values()].map((c) => ({ nodeId: c.nodeId, connId: c.connId, remote: c.remote, since: c.since, lastSeen: c.lastSeen }));
    // 一直没有链路就不报 (没接节点的 svr 别每 15s 打一次 daemon); 从有到无那一次照报, daemon 才知道清表。
    if (!view.length && deps.bag.get("nodeSnapshotEmpty") === true) return;
    deps.bag.set("nodeSnapshotEmpty", !view.length);
    const r = await daemon("POST", "/node/links", { links: view });
    const revoked = Array.isArray(r?.body.revoked) ? (r!.body.revoked as unknown[]).filter((x): x is string => typeof x === "string") : [];
    for (const id of revoked) links.get(id)?.ws.close(CLOSE.revoked, "revoked");
  };
  const prev = deps.bag.get("nodeSnapshotTimer") as NodeJS.Timeout | undefined;
  if (prev) clearInterval(prev); // 上一代的定时器: 换代后由这一代接手, 不然两代各报一份
  const timer = setInterval(() => void snapshot(), SNAPSHOT_MS);
  timer.unref();
  deps.bag.set("nodeSnapshotTimer", timer);

  // ── 连接 ──
  const onConn = (ws: WebSocket, nodeId: string, remote: string, label: string): void => {
    const conn: LinkConn = { ws, nodeId, connId: randomBytes(4).toString("hex"), remote, since: now(), lastSeen: now(), label };
    const old = links.get(nodeId);
    links.set(nodeId, conn);
    if (old) { log.info({ nodeId, old: old.connId, conn: conn.connId }, "node link: superseded by a new connection"); old.ws.close(CLOSE.superseded, "superseded"); }
    log.info({ nodeId, label, remote, conn: conn.connId }, "node link: connected");
    const nextSeq = seqCounter();
    const send = (f: Record<string, unknown>): void => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ v: 1, ...f, seq: nextSeq() })); };
    const fatal = (reason: string): void => { send({ type: "error", code: "protocol", reason, retry: true }); ws.close(CLOSE.protocol, reason.slice(0, 120)); };
    let hello = false;
    const helloTimer = setTimeout(() => { if (!hello) fatal("10s 内没有收到 hello"); }, HELLO_TIMEOUT_MS);
    const beat = setInterval(() => { if (now() - conn.lastSeen > 3 * PING_SEC * 1000) ws.close(CLOSE.heartbeat, "heartbeat timeout"); }, 5_000);
    beat.unref();

    const forward = async (f: Frame): Promise<void> => {
      // pull 是长轮询 (daemon 挂到有写入 / waitMs): socket 超时放宽到 waitMs + 余量, 其余帧仍 5s。
      const r = await daemon("POST", "/node/frame", { nodeId, connId: conn.connId, frame: f }, undefined, frameTimeoutMs(f));
      if (!r) {
        send({ type: "error", re: f.seq, code: "hub-down", reason: "中枢 daemon 暂时不可达", retry: true });
        if (f.type === "hello") ws.close(CLOSE.restart, "hub daemon down");
        return;
      }
      if (r.status === 403 && r.body.code === "revoked") { send({ type: "error", re: f.seq, code: "revoked", reason: String(r.body.reason ?? "revoked"), retry: false }); ws.close(CLOSE.revoked, "revoked"); return; }
      const frames = Array.isArray(r.body.frames) ? (r.body.frames as Record<string, unknown>[]) : [];
      if (r.status !== 200 && !frames.length) { send({ type: "error", re: f.seq, code: String(r.body.code ?? "hub-error"), reason: String(r.body.reason ?? `http ${r.status}`), retry: hubErrorRetry(r.status, r.body) }); return; }
      for (const out of frames) send(f.type === "hello" && out.type === "ack" ? { ...out, limits: { maxFrame: MAX_FRAME, pingSec: PING_SEC } } : out);
      const close = r.body.close as { code?: number; reason?: string } | undefined;
      if (close && typeof close.code === "number") ws.close(close.code, String(close.reason ?? "").slice(0, 120));
      if (f.type === "hello") { hello = true; clearTimeout(helloTimer); void snapshot(); }
    };

    ws.on("message", (data, isBinary) => {
      conn.lastSeen = now();
      if (isBinary) { fatal("二进制帧不受理"); return; }
      const p = parseFrame(data.toString());
      if (!p.ok) { fatal(p.reason); return; }
      const f = p.frame;
      if (!hello && f.type !== "hello") { fatal("第一帧必须是 hello"); return; }
      if (f.type === "hello") {
        const id = (f.node as { nodeId?: unknown } | undefined)?.nodeId;
        if (id !== nodeId) { fatal("hello.node.nodeId 与握手头不符"); return; }
      }
      if (f.type === "ping") { send({ type: "ack", re: f.seq, t: f.t }); return; }
      void forward(f);
    });
    ws.on("close", (code) => {
      clearTimeout(helloTimer);
      clearInterval(beat);
      if (links.get(nodeId) === conn) links.delete(nodeId);
      log.info({ nodeId, conn: conn.connId, code }, "node link: closed");
      void snapshot();
    });
    ws.on("error", (e) => log.warn({ nodeId, err: e.message }, "node link: socket error"));
  };

  const headerOf = (req: IncomingMessage) => (n: string): string | undefined => { const v = req.headers?.[n]; return Array.isArray(v) ? v[0] : v; };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    void (async () => {
      const path = (req.url ?? "").split("?")[0];
      if (path !== LINK_PATH) { socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"); return; }
      const remote = req.socket?.remoteAddress;
      const ctx: Record<string, unknown> = { remote };
      const get = headerOf(req);
      // 带转发头 = 经过了反代, socket 上的 loopback 不是真来源 (同机明文反代会把所有来源变成 127.0.0.1): 按非本机算。
      if (!remoteAllowed(remote, deps.allowRemote(), viaProxy(get))) {
        reject(socket, "remote-refused", "明文链路只收本机直连 (svr.nodeLink.allowRemote 关着; 经反代转来的也不算本机); 跨机要先加 TLS 再打开它", ctx);
        return;
      }
      const h = parseHandshake(get);
      if (!h.ok) { reject(socket, h.code, h.reason, ctx); return; }
      ctx.nodeId = h.value.nodeId;
      const t = now();
      if (tooMany(remote ?? "", h.value.nodeId, t)) { reject(socket, "rate-limited", `握手过频 (每分钟 > ${HANDSHAKES_PER_MIN} 次)`, ctx); return; }
      const key = await keyOf(h.value.nodeId);
      sweepNonces(t);
      const v = judgeHandshake(h.value, key, t, (n) => nonces.has(n));
      if (!v.ok) { reject(socket, v.code, v.reason, ctx, v.hubTime === undefined ? {} : { hubTime: v.hubTime }); return; }
      nonces.set(h.value.nonce, t + NONCE_TTL_MS);
      wss.handleUpgrade(req, socket, head, (ws) => onConn(ws, h.value.nodeId, remote ?? "", key.ok ? key.label : ""));
    })().catch((e: unknown) => { log.error({ err: (e as Error).message }, "node link: upgrade failed"); socket.destroy(); });
  };

  /** `POST /node/redeem`: 来源闸后原样转给 daemon (带真实客户端地址, daemon 按它限流)。 */
  const redeem = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const out = (status: number, body: unknown): void => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify(body));
    };
    const remote = req.socket?.remoteAddress;
    const proxied = viaProxy(headerOf(req)); // 同 upgrade: 经反代的不算本机
    if (!remoteAllowed(remote, deps.allowRemote(), proxied)) { out(403, { ok: false, code: "remote-refused", reason: "明文链路只收本机直连 (svr.nodeLink.allowRemote 关着; 经反代转来的也不算本机)" }); return; }
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) { n += (c as Buffer).length; if (n > MAX_REDEEM_BODY) { out(413, { ok: false, reason: "请求体过大" }); return; } chunks.push(c as Buffer); }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { out(400, { ok: false, code: "bad-request", reason: "不是 JSON" }); return; }
    const r = await daemon("POST", "/node/redeem", body, remote || "unknown", 10_000);
    if (!r) { out(503, { ok: false, code: "hub-down", reason: "svr 连不上中枢 daemon" }); return; }
    out(r.status, r.body);
  };

  /** 关机: 每条链路发 1012 (节点退避重连)。 */
  const shutdown = (): void => {
    clearInterval(timer);
    for (const c of links.values()) { try { c.ws.close(CLOSE.restart, "svr restart"); } catch { /* ignore */ } }
  };

  return { upgrade, redeem, shutdown, links: () => [...links.values()] };
};
