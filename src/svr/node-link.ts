// svr 一侧的节点链路 (热载模块; 协议 docs/design/multi-deploy-cochannel.md 附录 A 与 §8.10, 纯规则 shared/node-link.ts + shared/link-crypto.ts):
//   · `GET /node/link` 升级: 来源闸 (本机直连 / allowFrom / public) → 握手头 (非本机直连的 v1 拒 insecure) → 限频 (每 (来源, id) 次数 +
//     每来源不同 id 数) → 经 daemon socket `GET /node/key` 查钥 (有效回答缓存 5s, unknown-node 负缓存 5 分钟) → 时窗 / nonce / 验签 → 收下;
//     v2 另取中枢临时钥, 101 回包带 x-corps-hub-kx, 派生两方向会话钥;
//   · 连接内: v2 每帧是二进制 AEAD (解不开 / 计数器不对 = 4005 bad-box), 拆出的 JSON 帧与 v1 同一条路: ping 在这里就答,
//     其余帧 (含 hello) 原样 `POST /node/frame` 给 daemon, 它回的帧由这里编 seq (v2 再封) 发回;
//   · 同节点新连接只在它的 hello 解开、验过之后才取代旧连接 —— 截获重放的握手算不出会话钥, 挤不掉真节点;
//   · 每 15s (及每次变化) 把在线链路的快照 `POST /node/links` 报给 daemon —— daemon 重启后表自己长回来, 回包里点名已撤销的就地 4001 断开;
//   · `GET /node/hubkey` 回中枢公钥与指纹; `POST /node/redeem` (节点 `corps attach` 时): sealed (v2) 拆封后转给 daemon、封回包,
//     明文只收本机直连; 都带真实客户端地址头 (daemon 按它限流), 兑换成功清掉该 id 的负缓存。
//
// 跨热载的状态全在 state.bag (连接表 / nonce 表 / 查钥缓存 / 握手计数 / 定时器): 已建立的连接持有接受它那一代的闭包,
// 新一代只接新连接; 表是共享的, 所以「同节点重连取代旧连接」跨代也成立。
import { randomBytes } from "node:crypto";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Logger } from "pino";
import { WebSocketServer, type WebSocket } from "ws";
import { WEB_CLIENT_SUFFIX, header } from "../shared/brand-ids.js";
import { LINK_V2, ephemeral, frameBox, hubSessionKeys, openRedeem, type FrameBox, type HubKey } from "../shared/link-crypto.js";
import { DAEMON_TOKEN_HEADER, readDaemonToken } from "../shared/daemon-token.js";
import { frameTimeoutMs } from "../shared/node-replica.js";
import {
  CLOSE, HANDSHAKES_PER_MIN, LINK_PATH, MAX_FRAME, NODE_IDS_PER_MIN, NONCE_TTL_MS, PING_SEC, headerName, judgeHandshake, noteNodeId, parseFrame, plainAllowed,
  parseHandshake, rejectResponse, remoteAllowed, seqCounter, unknownCached, viaProxy, type Frame, type KeyAnswer, type RejectCode,
} from "../shared/node-link.js";

/** daemon 回非 200 且没给帧时要不要叫节点重发: 只有网关类 (502/503/504) 或 daemon 明说可重试。500 (处理函数抛了) 之类重发同一帧还是 500 ——
 *  标可重试会让节点上行队头永远堵着。 */
export const hubErrorRetry = (status: number, body: Record<string, unknown>): boolean => status >= 502 || body.retry === true;

export interface NodeLinkDeps {
  log: Logger;
  /** 跨热载的状态袋 (SvrState.bag)。 */
  bag: Map<string, unknown>;
  daemonSock: string;
  /** 现读: 是否对任意来源开放 (svr.nodeLink.public; 旧名 allowRemote)。 */
  isPublic: () => boolean;
  /** 现读: 来源网段 (svr.nodeLink.allowFrom, CIDR)。public 关 = 额外放行的网段; public 开 = 非本机来源还要命中它 (空 = 不加固)。 */
  allowFrom?: () => readonly string[];
  /** 中枢静态 X25519 钥 (<daemon stateDir>/hub-link-key); 读不到 = undefined (v2 握手回 hub-down, /node/hubkey 503)。 */
  hubKey?: () => HubKey | undefined;
  /** 现读 daemon 口令 (/node/* 是 guarded 路由)。缺省读 <home>/daemon-token。 */
  daemonToken?: () => string;
  now?: () => number;
}

interface LinkConn {
  ws: WebSocket; nodeId: string; connId: string; remote: string; since: number; lastSeen: number; label?: string; v: 1 | 2;
  /** 终止这条连接: 先发一帧 (v2 即加密的) error{code}, 再以 code 关 —— v2 节点只认这样的 4001 / 4003 (裸 close 帧不在 AEAD 里, 中间人写得出)。 */
  end: (code: number, errCode: string, reason: string) => void;
}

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
  const unknown = slot(deps.bag, "nodeUnknown", () => new Map<string, number>()); // nodeId → daemon 答 unknown-node 的时刻
  // nodeId → 经 svr 兑换成功的时刻: 兑换前发出、兑换后才回来的查钥答案 (unknown-node) 不能再把它写回负缓存。
  const redeemed = slot(deps.bag, "nodeRedeemed", () => new Map<string, number>());
  /** 过期的负缓存 / 兑换记录整表清掉: 宽网段下换来源刷新 id 不能让表无限长。 */
  const sweepUnknown = (t: number): void => {
    for (const m of [unknown, redeemed]) for (const [k, at] of m) if (!unknownCached(at, t)) m.delete(k);
  };
  const idsBySrc = slot(deps.bag, "nodeIdsBySrc", () => new Map<string, Map<string, number>>()); // 来源 → {nodeId → 最近一次}
  const allowFrom = deps.allowFrom ?? (() => []);
  const gateOpen = (remote: string | undefined, proxied: boolean): boolean => remoteAllowed(remote, allowFrom(), deps.isPublic(), proxied);
  const REFUSED = "来源不在闸内: svr.nodeLink.public 关着时只收本机直连与 allowFrom 网段; public 开着且 allowFrom 非空时非本机来源要命中它 (经反代时写反代地址)";
  const INSECURE = "非本机直连 (或 svr.nodeLink.public 开着) 必须走加密链路 (v2): 升级节点上的 corps 再连 / 再 attach";
  const hubKey = deps.hubKey ?? (() => undefined);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  // v2 的 101 回包带中枢临时公钥: handleUpgrade 前按请求记下, ws 写 101 头时 (headers 事件) 取出。
  const hubKx = new WeakMap<IncomingMessage, string>();
  wss.on("headers", (headers, req) => { const kx = hubKx.get(req); if (kx) headers.push(`${headerName("hubKx")}: ${kx}`); });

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

  /** 查钥: 有效回答缓存 5s; 撤销每次现问 (最迟 5s 生效); 未登记负缓存 5 分钟 —— 没登记的 id 刷不动 daemon。
   *  刚 attach 的节点不受负缓存拖累: 兑换经 svr 转发, 成功时清掉它 (见 redeem)。 */
  const keyOf = async (nodeId: string): Promise<KeyAnswer> => {
    const t = now();
    const hit = keyCache.get(nodeId);
    if (hit && t - hit.at < KEY_TTL_MS) return hit.answer;
    if (unknownCached(unknown.get(nodeId), t)) return { ok: false, code: "unknown-node", reason: "未登记 (svr 负缓存)" };
    unknown.delete(nodeId);
    const r = await daemon("GET", `/node/key?id=${encodeURIComponent(nodeId)}`);
    if (!r) return { ok: false, code: "hub-down", reason: "svr 连不上中枢 daemon 的控制 socket" };
    const b = r.body;
    if (r.status === 200 && typeof b.pubkey === "string" && typeof b.hubId === "string") {
      const answer: KeyAnswer = { ok: true, pubkey: b.pubkey, hubId: b.hubId, owner: String(b.owner ?? ""), label: String(b.label ?? "") };
      keyCache.set(nodeId, { at: now(), answer });
      return answer;
    }
    keyCache.delete(nodeId);
    if (b.code === "unknown-node" && (redeemed.get(nodeId) ?? -Infinity) < t) { sweepUnknown(now()); unknown.set(nodeId, now()); }
    if (b.code === "revoked" || b.code === "unknown-node") return { ok: false, code: b.code, reason: String(b.reason ?? b.code) };
    return { ok: false, code: "hub-down", reason: `中枢 daemon 查钥失败 (http ${r.status}${b.reason ? `: ${String(b.reason)}` : ""})` };
  };

  const sweepNonces = (t: number): void => { for (const [n, exp] of nonces) if (exp <= t) nonces.delete(n); };
  /** 握手限流只数**失败的**握手 (验签通过的不计、也不受它挡, 见 upgrade 里的超限分支): 同一 (来源地址, nodeId) 一分钟失败 ≥ 10 次,
   *  或同一来源一分钟失败过的不同 nodeId 已有 5 个而这是第 6 个 = 超限。经反代时来源都是反代地址、大家共用一个桶, 所以不能让失败挤掉成功的;
   *  svr 重启后一批节点经同一反代重连也不会撞「不同 id 数」。超限 = 理由, 否则 undefined。 */
  const overLimit = (remote: string, nodeId: string, t: number): string | undefined => {
    if ((attempts.get(`${remote}|${nodeId}`) ?? []).filter((x) => t - x < 60_000).length >= HANDSHAKES_PER_MIN) return `握手失败过频 (每分钟 ≥ ${HANDSHAKES_PER_MIN} 次)`;
    if (noteNodeId(idsBySrc.get(remote), nodeId, t).over) return `同一来源每分钟握手失败的不同 nodeId > ${NODE_IDS_PER_MIN} 个`;
    return undefined;
  };
  /** 记一次失败的握手; 顺手清掉一分钟内没动静的键与来源。 */
  const noteFailure = (remote: string, nodeId: string, t: number): void => {
    const key = `${remote}|${nodeId}`;
    // 只留最近 HANDSHAKES_PER_MIN 个: 判超限只看这么多, 刷得再快数组也不长 (否则每秒 R 次的开销按 R² 涨)。
    attempts.set(key, [...(attempts.get(key) ?? []).filter((x) => t - x < 60_000), t].slice(-HANDSHAKES_PER_MIN));
    for (const [k, xs] of attempts) if (!xs.some((x) => t - x < 60_000)) attempts.delete(k);
    idsBySrc.set(remote, noteNodeId(idsBySrc.get(remote), nodeId, t).seen);
    for (const [k, m] of idsBySrc) if (![...m.values()].some((x) => t - x < 60_000)) idsBySrc.delete(k);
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
    for (const id of revoked) links.get(id)?.end(CLOSE.revoked, "revoked", "本节点已被中枢撤销");
  };
  const prev = deps.bag.get("nodeSnapshotTimer") as NodeJS.Timeout | undefined;
  if (prev) clearInterval(prev); // 上一代的定时器: 换代后由这一代接手, 不然两代各报一份
  const timer = setInterval(() => void snapshot(), SNAPSHOT_MS);
  timer.unref();
  deps.bag.set("nodeSnapshotTimer", timer);

  // ── 连接 ──
  const onConn = (ws: WebSocket, nodeId: string, remote: string, label: string, box?: FrameBox): void => {
    const conn: LinkConn = {
      ws, nodeId, connId: randomBytes(4).toString("hex"), remote, since: now(), lastSeen: now(), label, v: box ? 2 : 1,
      end: (code, errCode, reason) => { send({ type: "error", code: errCode, reason, retry: false }); ws.close(code, errCode); },
    };
    /** 首帧 hello 解开、验过才进连接表并取代同节点的旧连接 (之前它什么也做不了: 非 hello 帧一律 4002)。 */
    let claimed = false;
    const claim = (): void => {
      if (claimed) return;
      claimed = true;
      const old = links.get(nodeId);
      links.set(nodeId, conn);
      if (old && old !== conn) { log.info({ nodeId, old: old.connId, conn: conn.connId }, "node link: superseded by a new connection"); old.end(CLOSE.superseded, "superseded", "被同一节点的新连接取代"); }
    };
    log.info({ nodeId, label, remote, conn: conn.connId, v: conn.v }, "node link: connected");
    const nextSeq = seqCounter();
    const send = (f: Record<string, unknown>): void => {
      if (ws.readyState !== ws.OPEN) return;
      const text = JSON.stringify({ v: 1, ...f, seq: nextSeq() });
      if (box) ws.send(box.seal(text), { binary: true }); else ws.send(text);
    };
    const fatal = (reason: string): void => { send({ type: "error", code: "protocol", reason, retry: true }); ws.close(CLOSE.protocol, reason.slice(0, 120)); };
    const badBox = (reason: string): void => { log.warn({ nodeId, conn: conn.connId, reason }, "node link: bad box"); ws.close(CLOSE.badBox, "bad-box"); };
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
      let text: string;
      if (box) {
        // 没解开之前不刷 lastSeen: 乱发的字节保不了活。
        if (!isBinary) { fatal("v2 连接上只收二进制密文帧"); return; }
        const o = box.open(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
        if (!o.ok) { badBox(o.reason); return; }
        text = o.text;
      } else {
        if (isBinary) { fatal("二进制帧不受理"); return; }
        text = data.toString();
      }
      conn.lastSeen = now();
      const p = parseFrame(text);
      if (!p.ok) { fatal(p.reason); return; }
      const f = p.frame;
      if (!hello && f.type !== "hello") { fatal("第一帧必须是 hello"); return; }
      if (f.type === "hello") {
        const id = (f.node as { nodeId?: unknown } | undefined)?.nodeId;
        if (id !== nodeId) { fatal("hello.node.nodeId 与握手头不符"); return; }
        claim();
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
      const proxied = viaProxy(get);
      if (!gateOpen(remote, proxied)) { reject(socket, "remote-refused", REFUSED, ctx); return; }
      const h = parseHandshake(get);
      if (!h.ok) { reject(socket, h.code, h.reason, ctx); return; }
      ctx.nodeId = h.value.nodeId;
      if (h.value.version !== LINK_V2 && !plainAllowed(remote, proxied, deps.isPublic())) { reject(socket, "insecure", INSECURE, ctx); return; }
      const t = now();
      const src = remote ?? "";
      const failed = (code: RejectCode, reason: string, extra: Record<string, number> = {}): void => { noteFailure(src, h.value.nodeId, t); reject(socket, code, reason, ctx, extra); };
      // 超限: 这个 id 在查钥缓存里上次的回答是 ok (不论多旧) = 已登记的真 id, 照常 keyOf (自带 5s 缓存: 每个已知 id 至多每 5s 打一次
      // daemon) 再验签, 验过放行 —— 窃听者拿明文头里的 nodeId 刷失败刷多久都挤不掉真节点; 没回答过 ok 的 (未登记 / 撤销后缓存已删)
      // 直接 rate-limited, 不打 daemon。缓存只在 svr 进程里: 重启后要先有一次 ok 的查钥 (未超限时的握手) 才走这条路。
      const over = overLimit(src, h.value.nodeId, t);
      if (over && !keyCache.get(h.value.nodeId)?.answer.ok) { failed("rate-limited", over); return; }
      const key = await keyOf(h.value.nodeId);
      sweepNonces(t);
      const hk = h.value.version === LINK_V2 ? hubKey() : undefined;
      const v = judgeHandshake(h.value, key, t, (n) => nonces.has(n), hk?.fp);
      if (!v.ok) { failed(over && v.code !== "hub-down" ? "rate-limited" : v.code, over ? `${over}; 且验签没过 (${v.reason})` : v.reason, v.hubTime === undefined ? {} : { hubTime: v.hubTime }); return; }
      nonces.set(h.value.nonce, t + NONCE_TTL_MS);
      let box: FrameBox | undefined;
      if (hk) {
        const eph = ephemeral();
        const keys = hubSessionKeys(hk.privateKey, eph.privateKey, h.value.kx ?? "", v.canonical);
        if (!keys) { failed("bad-request", `${headerName("kx")} 不是可用的 X25519 公钥`); return; }
        box = frameBox(keys, "hub");
        hubKx.set(req, eph.pub);
      }
      wss.handleUpgrade(req, socket, head, (ws) => onConn(ws, h.value.nodeId, remote ?? "", key.ok ? key.label : "", box));
    })().catch((e: unknown) => { log.error({ err: (e as Error).message }, "node link: upgrade failed"); socket.destroy(); });
  };

  const out = (res: ServerResponse, status: number, body: unknown): void => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };

  /** `GET /node/hubkey`: 过来源闸, 回中枢静态公钥与指纹 (节点核 attach 码里的指纹 / TOFU 钉住)。 */
  const hubkey = (req: IncomingMessage, res: ServerResponse): void => {
    if (!gateOpen(req.socket?.remoteAddress, viaProxy(headerOf(req)))) { out(res, 403, { ok: false, code: "remote-refused", reason: REFUSED }); return; }
    const hk = hubKey();
    if (!hk) { out(res, 503, { ok: false, code: "hub-down", reason: "中枢钥读不到 (hub-link-key)" }); return; }
    out(res, 200, { ok: true, v: LINK_V2, pub: hk.pub, fp: hk.fp });
  };

  /** `POST /node/redeem`: 来源闸后转给 daemon (带真实客户端地址, daemon 按它限流); 成功 = 该 id 已登记, 清负缓存。
   *  sealed (`{v:2, kx, box}`) = 拆封转 daemon (daemon 路由不变), 回包整个封回去; 明文只收本机直连 (别处 426 insecure)。 */
  const redeem = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const remote = req.socket?.remoteAddress;
    const proxied = viaProxy(headerOf(req)); // 同 upgrade: 经反代的不算本机
    if (!gateOpen(remote, proxied)) { out(res, 403, { ok: false, code: "remote-refused", reason: REFUSED }); return; }
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) { n += (c as Buffer).length; if (n > MAX_REDEEM_BODY) { out(res, 413, { ok: false, reason: "请求体过大" }); return; } chunks.push(c as Buffer); }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { out(res, 400, { ok: false, code: "bad-request", reason: "不是 JSON" }); return; }
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    let reply = (status: number, v: Record<string, unknown>): void => out(res, status, v);
    if (b.v === LINK_V2) {
      const hk = hubKey();
      if (!hk) { out(res, 503, { ok: false, code: "hub-down", reason: "中枢钥读不到 (hub-link-key)" }); return; }
      const o = openRedeem(hk, b);
      // 拆不开 = 节点用的不是这把中枢钥 (或中途被改): 明文回, 反正对方也解不开封的。
      if (!o) { out(res, 400, { ok: false, code: "bad-box", reason: "sealed redeem 拆不开 (中枢钥对不上或被篡改)" }); return; }
      body = { code: o.plain.code, pubkey: o.plain.pubkey, label: o.plain.label };
      reply = (status, v) => out(res, status, { v: LINK_V2, box: o.sealReply(v) });
    } else if (!plainAllowed(remote, proxied, deps.isPublic())) { out(res, 426, { ok: false, code: "insecure", reason: INSECURE }); return; }
    const r = await daemon("POST", "/node/redeem", body, remote || "unknown", 10_000);
    if (!r) { reply(503, { ok: false, code: "hub-down", reason: "svr 连不上中枢 daemon" }); return; }
    if (r.status === 200 && typeof r.body.nodeId === "string") { unknown.delete(r.body.nodeId); sweepUnknown(now()); redeemed.set(r.body.nodeId, now()); }
    reply(r.status, r.body);
  };

  /** 关机: 每条链路发 1012 (节点退避重连)。 */
  const shutdown = (): void => {
    clearInterval(timer);
    for (const c of links.values()) { try { c.ws.close(CLOSE.restart, "svr restart"); } catch { /* ignore */ } }
  };

  return { upgrade, redeem, hubkey, shutdown, links: () => [...links.values()] };
};
