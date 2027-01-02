// 节点 daemon 的常驻链路客户端 (阶段 2 远端入座; 协议 docs/design/multi-deploy-cochannel.md 附录 A, 纯规则 shared/node-link.ts):
// 有 `<stateDir>/node-link.json` 就外拨中枢 svr 的 `/node/link`, 握手签名 → hello → ack 后算「通」; ping 保活; 断了按退避重连。
// 拒连码 / 关闭码决定要不要重连 (REJECT[code].retry / reconnectAfterClose): 撤销、未登记、签名错、版本不对、来源被拒都停下等人处理,
// 原因写进 `/status` 的 nodeLink.lastError。链接配置每 5s 看一眼 mtime: `corps attach` 写了新的就换着连, 删了就断开。
//
// ⚠ 明文 WS (ws://): 只适合同机 / 受信网络验证, 跨机前必须加 TLS (§8.7-1)。
import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import WebSocket from "ws";
import type { Config } from "../shared/config.js";
import {
  CLOSE, CLOSE_TOO_BIG, MAX_FRAME, closeErrorCode, closeErrorReason, PING_SEC, REJECT, backoffMs, handshakeHeaders, headerName, isRejectCode, linkUrlOf, parseFrame, pubkeyOfPrivate, reconnectAfterClose, seqCounter,
} from "../shared/node-link.js";
import { forgetNodeLink, readNodeKey, readNodeLink, type NodeLinkConf } from "../shared/node-local.js";
import { nodeIdOf } from "../shared/node-registry.js";
import { readNodeSeats } from "./node-seat.js";

export type LinkState = "off" | "connecting" | "handshaking" | "up" | "backoff" | "stopped";
export interface LinkError { code: string; reason: string; at: number }
export interface LinkStatus {
  state: LinkState;
  url?: string; nodeId?: string; hubId?: string; owner?: string; label?: string;
  /** 进入当前 state 的时刻 (up = 连通起点)。 */
  since: number;
  lastError?: LinkError;
  attempts: number;
  nextRetryAt?: number;
}

export interface NodeLinkClientDeps {
  cfg: () => Config;
  log: Logger;
  version: string;
  now?: () => number;
  /** 链接配置的轮询间隔 (ms); 测试注入短值。 */
  pollMs?: number;
  /** hello 里报的各副本游标 (步骤 4; 下行实际以 pull 帧里的游标为准)。 */
  helloCursors?: (hubId: string) => Record<string, number>;
  /** hello 里额外带的字段 (§8.9 预登记: seatable / avoid); 缺省 = 不带。 */
  helloExtra?: (hubId: string) => Record<string, unknown> | undefined;
  /** hello 的 ack 收到之后 (链路已 up): 节点据 ack.seatable 就地改名。抛错不影响连通。 */
  onHelloAck?: (ack: Record<string, unknown>) => void;
}

const ACK_TIMEOUT_MS = 30_000;
/** hello 的 seats: 节点认为已在这个中枢入座的 uid (node-seats.json)。 */
const seatUidsOf = (stateDir: string, hubId: string): string[] =>
  Object.entries(readNodeSeats(stateDir)).filter(([, s]) => s.hubId === hubId).map(([uid]) => uid);
const HANDSHAKE_TIMEOUT_MS = 10_000;

export const createNodeLinkClient = (deps: NodeLinkClientDeps) => {
  const now = deps.now ?? Date.now;
  const log = deps.log;
  const stateDir = (): string => deps.cfg().daemon.stateDir;
  const seatUids = (hubId: string): string[] => seatUidsOf(stateDir(), hubId);
  const helloExtra = (hubId: string): Record<string, unknown> => {
    try { return deps.helloExtra?.(hubId) ?? {}; } catch (e) { log.warn({ err: (e as Error).message }, "node link: hello 附加字段算不出, 照常 hello"); return {}; }
  };
  let status: LinkStatus = { state: "off", since: now(), attempts: 0 };
  let ws: WebSocket | undefined;
  let confMtime = -1;
  let conf: NodeLinkConf | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;
  let stopped = false;
  /** 等回答的请求: seq → 到期时刻 / 回调; fail = 连接没了 (断链时当场回, 不让调用方干等自己的超时)。 */
  const waiting = new Map<number, { until: number; done: (f: Record<string, unknown>) => void; fail?: (reason: string) => void }>();
  /** 当前连接的发帧口 (序号随连接走); 没连着 = undefined。 */
  let activeSend: ((f: Record<string, unknown>, onReply?: (r: Record<string, unknown>) => void, onFail?: (reason: string) => void) => number) | undefined;

  const set = (patch: Partial<LinkStatus>): void => {
    const changed = patch.state !== undefined && patch.state !== status.state;
    status = { ...status, ...patch, ...(changed ? { since: now() } : {}) };
  };
  const fail = (code: string, reason: string): void => { set({ lastError: { code, reason, at: now() } }); log.warn({ code, reason, url: conf?.url }, "node link: 失败"); };

  const clearTimers = (): void => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = undefined; }
    // 挂着的请求 (pull 挂 ~20s、上行帧) 随连接一起作废: 当场回 ok:false, 重连后下行 / 上行立刻重发, 不等各自的超时。
    const gone = [...waiting.values()];
    waiting.clear();
    for (const w of gone) { try { w.fail?.("链路断了, 请求作废"); } catch { /* 调用方的回调不拖垮断链 */ } }
  };
  const drop = (code: number = CLOSE.goingAway, reason = ""): void => {
    const w = ws;
    ws = undefined;
    activeSend = undefined;
    clearTimers();
    if (w) { w.removeAllListeners(); w.on("error", () => undefined); try { w.close(code, reason); } catch { w.terminate(); } }
  };

  const schedule = (): void => {
    if (stopped || !conf) return;
    const wait = backoffMs(status.attempts, Math.random());
    set({ state: "backoff", attempts: status.attempts + 1, nextRetryAt: now() + wait });
    retryTimer = setTimeout(() => { retryTimer = undefined; connect(); }, wait);
    retryTimer.unref?.();
  };
  /** 拒连 / 关闭之后: retry = 退避重连, 否则停下 (等人 attach / 修配置; 链接配置一变就会重新开始)。 */
  const after = (retry: boolean): void => {
    drop();
    if (retry) schedule();
    else set({ state: "stopped", nextRetryAt: undefined });
  };

  const connect = (): void => {
    if (stopped || !conf) return;
    const key = readNodeKey(stateDir());
    const pub = key ? pubkeyOfPrivate(key) : undefined;
    if (!key || !pub || nodeIdOf(pub) !== conf.nodeId) {
      fail("no-key", key ? `本机钥匙对应的 nodeId 不是 ${conf.nodeId} (换过钥匙?) —— 重新 corps attach` : "没有节点钥匙 (node-key) —— 重新 corps attach");
      set({ state: "stopped" });
      return;
    }
    const url = linkUrlOf(conf.url);
    set({ state: "connecting", nextRetryAt: undefined });
    let headers: Record<string, string>;
    try { headers = handshakeHeaders(key, { nodeId: conf.nodeId, hubId: conf.hubId, ts: now(), nonce: randomBytes(16).toString("base64url") }); }
    catch (e) { fail("bad-request", (e as Error).message); after(false); return; }
    const w = new WebSocket(url, { headers, handshakeTimeout: HANDSHAKE_TIMEOUT_MS, maxPayload: MAX_FRAME });
    // 本端收到超过 maxPayload 的帧: ws 先报 error (WS_ERR_UNSUPPORTED_MESSAGE_LENGTH) 再关, close 码是对端回的 (常是 1006) —— 记下来按 1009 报。
    let tooBig = false;
    ws = w;
    const nextSeq = seqCounter();
    const send = (f: Record<string, unknown>, onReply?: (r: Record<string, unknown>) => void, onFail?: (reason: string) => void): number => {
      const seq = nextSeq();
      if (onReply) waiting.set(seq, { until: now() + ACK_TIMEOUT_MS, done: onReply, ...(onFail ? { fail: onFail } : {}) });
      w.send(JSON.stringify({ v: 1, ...f, seq }));
      return seq;
    };
    activeSend = send;

    // 升级前就被拒: 读 x-corps-link-reject 头 / JSON body 里的码。
    w.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { /* 非 JSON */ }
        const h = res.headers[headerName("reject")];
        const code = (Array.isArray(h) ? h[0] : h) ?? (typeof body.code === "string" ? body.code : `http-${res.statusCode}`);
        fail(code, typeof body.reason === "string" ? body.reason : `http ${res.statusCode}`);
        after(isRejectCode(code) ? REJECT[code].retry : true);
      });
      res.on("error", () => { fail(`http-${res.statusCode}`, "读拒连回包失败"); after(true); });
    });
    w.on("open", () => {
      set({ state: "handshaking" });
      send({ type: "hello", node: { nodeId: conf!.nodeId, label: conf!.label, corps: deps.version }, seats: seatUids(conf!.hubId), cursors: deps.helloCursors?.(conf!.hubId) ?? {}, ...helloExtra(conf!.hubId) }, (ack) => {
        if (ack.type !== "ack") { fail(String(ack.code ?? "hello-refused"), String(ack.reason ?? "hello 没被接受")); return; }
        set({ state: "up", attempts: 0, hubId: typeof ack.hubId === "string" ? ack.hubId : conf!.hubId, owner: typeof ack.owner === "string" ? ack.owner : conf!.owner });
        log.info({ url, nodeId: conf!.nodeId, hubId: status.hubId }, "node link: 已连通");
        try { deps.onHelloAck?.(ack); } catch (e) { log.warn({ err: (e as Error).message }, "node link: 处理 hello ack 失败"); }
        const pingSec = Number((ack.limits as { pingSec?: unknown } | undefined)?.pingSec) || PING_SEC;
        pingTimer = setInterval(() => {
          // 回答超时的请求 (含 ping) = 链路坏了: 断开重连。
          if ([...waiting.values()].some((x) => x.until < now())) { fail("heartbeat", "中枢 30s 没有回答"); after(true); return; }
          send({ type: "ping", t: now() }, () => undefined);
        }, pingSec * 1000);
        pingTimer.unref?.();
      });
    });
    w.on("message", (data, isBinary) => {
      if (isBinary) return;
      const p = parseFrame(data.toString());
      if (!p.ok) { log.warn({ reason: p.reason }, "node link: 中枢发来坏帧"); return; }
      const f = p.frame;
      if (f.re !== undefined) {
        const wait = waiting.get(f.re);
        if (wait) { waiting.delete(f.re); wait.done(f); }
      }
      if (f.type === "error") fail(String(f.code ?? "error"), String(f.reason ?? ""));
    });
    w.on("close", (rawCode, reasonBuf) => {
      if (ws !== w) return; // 已被 drop / 取代
      const code = tooBig ? CLOSE_TOO_BIG : rawCode;
      const reason = tooBig ? "" : reasonBuf.toString();
      if (status.state === "up" || status.state === "handshaking") fail(closeErrorCode(code), reason || closeErrorReason(code));
      after(reconnectAfterClose(code));
    });
    w.on("error", (e) => {
      if (ws !== w) return;
      if ((e as { code?: unknown }).code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") tooBig = true;
      // unexpected-response 已处理的不再覆盖; 连不上 (ECONNREFUSED 等) 记网络错, close 事件随后排重连。
      if (status.state === "connecting" && !(e.message || "").startsWith("Unexpected server response")) fail("network", e.message);
    });
  };

  /** 链接配置变了就重来 (attach 写了新的 / detach 删了)。 */
  const poll = (): void => {
    if (stopped) return;
    const r = readNodeLink(stateDir());
    const m = r?.mtimeMs ?? -2;
    if (m === confMtime) return;
    confMtime = m;
    drop(CLOSE.goingAway, "link config changed");
    conf = r?.conf;
    if (!conf) { status = { state: "off", since: now(), attempts: 0 }; return; }
    status = { state: "connecting", since: now(), attempts: 0, url: conf.url, nodeId: conf.nodeId, hubId: conf.hubId, owner: conf.owner, label: conf.label };
    log.info({ url: conf.url, nodeId: conf.nodeId }, "node link: 读到链接配置, 外拨");
    connect();
  };
  poll();
  const pollTimer = setInterval(poll, deps.pollMs ?? 5_000);
  pollTimer.unref?.();

  /** `corps detach`: 连着就先经链路通知中枢 (等 ack ≤3s), 然后删本地链接配置与钥匙。 */
  const detach = async (): Promise<{ notified: boolean; removed: string[]; reason?: string }> => {
    let notified = false;
    let reason: string | undefined;
    const send = activeSend;
    if (send && status.state === "up") {
      notified = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 3_000);
        try { send({ type: "detach" }, (f) => { clearTimeout(t); resolve(f.type === "ack"); }); }
        catch { clearTimeout(t); resolve(false); }
      });
      if (!notified) reason = "中枢 3s 内没回 ack";
    } else reason = `链路不通 (state ${status.state})`;
    drop(CLOSE.normal, "detached");
    const removed = forgetNodeLink(stateDir());
    conf = undefined;
    confMtime = -2;
    status = { state: "off", since: now(), attempts: 0 };
    log.info({ notified, removed }, "node link: detach");
    return { notified, removed, ...(reason ? { reason } : {}) };
  };

  /** 发一帧并等它的回答 (按 re 配对); 链路不通 / 超时 / 发不出去 = ok:false。入座 (seat.req) 用。
   *  超时只放弃这一次等待 (从 waiting 摘掉), 不算心跳失败 —— 心跳只看 ping 与 ACK_TIMEOUT_MS 内的请求。 */
  const request = (f: Record<string, unknown>, timeoutMs: number): Promise<{ ok: true; frame: Record<string, unknown> } | { ok: false; reason: string }> => {
    const send = activeSend;
    if (!send || status.state !== "up") return Promise.resolve({ ok: false, reason: `链路不通 (state ${status.state})` });
    return new Promise((resolve) => {
      let seq = -1;
      const t = setTimeout(() => { waiting.delete(seq); resolve({ ok: false, reason: `中枢 ${Math.round(timeoutMs / 1000)}s 内没回答` }); }, timeoutMs);
      try { seq = send(f, (r) => { clearTimeout(t); resolve({ ok: true, frame: r }); }, (reason) => { clearTimeout(t); resolve({ ok: false, reason }); }); }
      catch (e) { clearTimeout(t); resolve({ ok: false, reason: `发不出去: ${(e as Error).message}` }); }
    });
  };

  const stop = (): void => { stopped = true; clearInterval(pollTimer); drop(CLOSE.goingAway, "node daemon shutdown"); };

  return { status: (): LinkStatus => status, detach, stop, poll, request };
};
