// 节点 daemon 的常驻链路客户端 (阶段 2 远端入座; 协议 docs/design/multi-deploy-cochannel.md 附录 A, 纯规则 shared/node-link.ts):
// 有 `<stateDir>/node-link.json` 就外拨中枢 svr 的 `/node/link`, 握手签名 → hello → ack 后算「通」; ping 保活; 断了按退避重连。
// 拒连码 / 关闭码决定要不要重连 (REJECT[code].retry / reconnectAfterClose): 撤销、未登记、签名错、版本不对、来源被拒在 v1 停下等人处理;
// v2 下这些明文信号中间人伪造得出, 改成长退避 (10–30 分钟), 4001 / 4003 只在先收到加密的 error{revoked|superseded} 时才停 (§8.10 M1)。
// 原因写进 `/status` 的 nodeLink.lastError。链接配置每 5s 看一眼 mtime: `corps attach` 写了新的就换着连, 删了就断开。
//
// 加密 (§8.10-2): node-link.json 钉了中枢钥 (hubKey) 就走 v2 (握手派生会话钥, 逐帧 AEAD), 只认那把钥; 没钉的老接入第一次连时 TOFU
// 取 /node/hubkey 钉住 (/status 标 hubKeyPinned: "tofu"); 只有本机中枢且它没有 /node/hubkey (老版本) 才退回明文 v1。
import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import WebSocket from "ws";
import type { Config } from "../shared/config.js";
import { headerFrom } from "../shared/brand-ids.js";
import { canonicalV2, ephemeral, frameBox, hubFpOf, isRawKey, nodeSessionKeys, type FrameBox } from "../shared/link-crypto.js";
import {
  CLOSE, CLOSE_TOO_BIG, H, MAX_FRAME, TERMINAL_ERRORS, longBackoffMs, closeErrorCode, closeErrorReason, PING_SEC, REJECT, backoffMs, handshakeHeaders, headerName, isLoopbackUrl, isRejectCode, linkUrlOf, parseFrame, pubkeyOfPrivate, reconnectAfterClose, seqCounter,
} from "../shared/node-link.js";
import { forgetNodeLink, readNodeKey, readNodeLink, writeNodeLink, type HubKeyPin, type NodeLinkConf } from "../shared/node-local.js";
import { nodeIdOf } from "../shared/node-registry.js";
import { readNodeSeats } from "./node-seat.js";

export type LinkState = "off" | "connecting" | "handshaking" | "up" | "backoff" | "stopped";
/** unauthenticated = 这条「停下」信号是明文来的 (升级前拒连 / 裸关闭码 / 明文问到的换钥), 中间人伪造得出: 只长退避, 不停。 */
export interface LinkError { code: string; reason: string; at: number; unauthenticated?: true }
export interface LinkStatus {
  state: LinkState;
  url?: string; nodeId?: string; hubId?: string; owner?: string; label?: string;
  /** 链路版本: 2 = 加密, 1 = 明文 (只给本机老中枢)。 */
  linkV?: 1 | 2;
  /** 中枢钥怎么钉上的 (node-link.json 的 hubKeyPin); 没钉 = 缺。 */
  hubKeyPinned?: HubKeyPin;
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
  /** 问中枢公钥 (GET /node/hubkey); 测试注入。缺省 fetchHubKey。 */
  fetchHubKey?: (base: string) => Promise<HubKeyFetch>;
}

export type HubKeyFetch =
  | { ok: true; pub: string; fp: string }
  | { ok: false; code: string; reason: string; retry: boolean };

/** `GET <base>/node/hubkey` → 中枢静态公钥 (指纹按公钥现算核对, 不信回包里的 fp)。404 = no-endpoint (老中枢)。 */
export const fetchHubKey = async (base: string, timeoutMs = 8_000): Promise<HubKeyFetch> => {
  let res: Response;
  try { res = await fetch(new URL("/node/hubkey", base), { signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { return { ok: false, code: "network", reason: `取中枢钥失败: ${(e as Error).message}`, retry: true }; }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 404) return { ok: false, code: "no-endpoint", reason: "中枢没有 /node/hubkey", retry: false };
  if (res.status !== 200) {
    const code = typeof body.code === "string" ? body.code : `http-${res.status}`;
    return { ok: false, code, reason: String(body.reason ?? `取中枢钥 http ${res.status}`), retry: isRejectCode(code) ? REJECT[code].retry : res.status >= 500 };
  }
  if (!isRawKey(body.pub)) return { ok: false, code: "bad-hubkey", reason: "中枢回的公钥不合形", retry: true };
  const fp = hubFpOf(body.pub);
  if (body.fp !== undefined && body.fp !== fp) return { ok: false, code: "bad-hubkey", reason: "中枢回的指纹与公钥对不上", retry: true };
  return { ok: true, pub: body.pub, fp };
};

const ACK_TIMEOUT_MS = 30_000;
/** hello 的 seats: 节点认为已在这个中枢入座的 uid (node-seats.json)。 */
const seatUidsOf = (stateDir: string, hubId: string): string[] =>
  Object.entries(readNodeSeats(stateDir)).filter(([, s]) => s.hubId === hubId).map(([uid]) => uid);
const HANDSHAKE_TIMEOUT_MS = 10_000;

/** 两份链接配置逐字段相同 (键序无关)。 */
const sameConf = (a: NodeLinkConf, b: NodeLinkConf): boolean => {
  const norm = (c: NodeLinkConf): string => JSON.stringify(Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y))));
  return norm(a) === norm(b);
};

export const createNodeLinkClient = (deps: NodeLinkClientDeps) => {
  const now = deps.now ?? Date.now;
  const log = deps.log;
  const hubKeyFetch = deps.fetchHubKey ?? ((base: string) => fetchHubKey(base));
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
  const UNAUTH_NOTE = "未经认证, 长退避 (10–30 分钟后自己再试; 改 node-link.json / 重新 attach 立即重来)";
  const failUnauth = (code: string, reason: string): void => {
    set({ lastError: { code, reason: `${reason} (${UNAUTH_NOTE})`, at: now(), unauthenticated: true } });
    log.warn({ code, reason, url: conf?.url }, "node link: 未经认证的拒绝, 长退避");
  };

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
  /** 明文来的「别再连了」(中间人写得出): 不进 stopped, 等 10–30 分钟再试 —— 中间人在场时只能拖住, 走了节点自己恢复 (M1)。 */
  const parkLong = (): void => {
    drop();
    if (stopped || !conf) return;
    const wait = longBackoffMs(Math.random());
    set({ state: "backoff", attempts: status.attempts + 1, nextRetryAt: now() + wait });
    retryTimer = setTimeout(() => { retryTimer = undefined; connect(); }, wait);
    retryTimer.unref?.();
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
    set({ state: "connecting", nextRetryAt: undefined });
    if (conf.hubKey) { dial(conf, key, conf.hubKey); return; }
    // 没钉中枢钥 (本版之前 attach 的): 先问 /node/hubkey 钉住 (TOFU); 只有本机中枢且它是老版本 (没有这个端点) 才退回明文 v1。
    const c = conf;
    void hubKeyFetch(c.url).then((r) => {
      if (stopped || conf !== c) return; // 等的时候配置换了 / 停了: 新一轮自己会来
      if (r.ok) {
        const pinned = pinTofu(c, r.pub);
        if (pinned) dial(pinned, key, r.pub);
        return;
      }
      if (r.code === "no-endpoint" && isLoopbackUrl(c.url)) { dial(c, key, undefined); return; }
      // 以下都是明文回答 (没钉钥时什么都认证不了): 不停, 长退避。
      if (r.code === "no-endpoint") { failUnauth("hub-too-old", `中枢 ${c.url} 没有 /node/hubkey (老版本): 非本机中枢只走加密链路, 请中枢先升级 corps`); parkLong(); return; }
      if (r.retry) { fail(r.code, r.reason); after(true); return; }
      failUnauth(r.code, r.reason);
      parkLong();
    });
  };

  /** TOFU: 把中枢此刻给的公钥钉进 node-link.json (hubKeyPin: tofu), 并把 mtime 记成已看过 —— 自己写的不算「配置变了」。
   *  CAS: 写之前重读文件, mtime 与内容都还是取钥前那份才写 —— 取钥期间 `corps attach` 写了新配置 (还没 poll 到) 就放弃这次钉钥、
   *  交给 poll 按新配置重来, 不拿旧配置覆盖它。写完再读一次, 是自己写的那份才记 mtime。 */
  const pinTofu = (c: NodeLinkConf, hubPub: string): NodeLinkConf | undefined => {
    const cur = readNodeLink(stateDir());
    if (!cur || cur.mtimeMs !== confMtime || !sameConf(cur.conf, c)) {
      log.info({ url: c.url }, "node link: 取中枢钥期间 node-link.json 变了, 放弃这次 TOFU 钉钥, 按新配置重来");
      confMtime = -3; // 逼 poll 认作变了 (内容变而 mtime 没变的极端情况)
      poll();
      return undefined;
    }
    const next: NodeLinkConf = { ...c, hubKey: hubPub, hubKeyPin: "tofu" };
    try {
      writeNodeLink(stateDir(), next);
      const back = readNodeLink(stateDir());
      // 读回的整份内容就是 next 才记「看过」: 其间有人对同一中枢重新 attach (钥、URL 都一样) 也要让 poll 看见。
      if (back && sameConf(back.conf, next)) confMtime = back.mtimeMs;
    } catch (e) { log.warn({ err: (e as Error).message }, "node link: 钉中枢钥写不进 node-link.json (本次连接照样用它)"); }
    conf = next;
    set({ hubKeyPinned: "tofu" });
    log.warn({ url: c.url, hubFp: hubFpOf(hubPub) }, "node link: 没钉中枢钥的老接入 —— 按第一次见到的中枢钥钉住 (TOFU); 之后只认这把");
    return next;
  };

  /** 外拨一次。hubPub = 钉住的中枢静态公钥 → v2 (签 v2 规范串, 101 取中枢临时钥, 逐帧 AEAD); undefined = 明文 v1 (只给本机老中枢)。 */
  const dial = (c: NodeLinkConf, key: string, hubPub: string | undefined): void => {
    const url = linkUrlOf(c.url);
    const eph = hubPub ? ephemeral() : undefined;
    const fields = { nodeId: c.nodeId, hubId: c.hubId, ts: now(), nonce: randomBytes(16).toString("base64url") };
    const v2 = hubPub && eph ? { kx: eph.pub, hubFp: hubFpOf(hubPub) } : undefined;
    let headers: Record<string, string>;
    try { headers = handshakeHeaders(key, fields, v2); }
    catch (e) { fail("bad-request", (e as Error).message); after(false); return; }
    set({ linkV: v2 ? 2 : 1 });
    const w = new WebSocket(url, { headers, handshakeTimeout: HANDSHAKE_TIMEOUT_MS, maxPayload: MAX_FRAME });
    // 本端收到超过 maxPayload 的帧: ws 先报 error (WS_ERR_UNSUPPORTED_MESSAGE_LENGTH) 再关, close 码是对端回的 (常是 1006) —— 记下来按 1009 报。
    let tooBig = false;
    ws = w;
    /** v2 的帧封 / 拆 (101 回包里的中枢临时钥到了才有)。 */
    let box: FrameBox | undefined;
    /** v2: 收到过的加密 error 帧里的终止码 (revoked / superseded) —— 只有它在, 随后的 4001 / 4003 才当真。 */
    let terminal: string | undefined;
    const nextSeq = seqCounter();
    const send = (f: Record<string, unknown>, onReply?: (r: Record<string, unknown>) => void, onFail?: (reason: string) => void): number => {
      const seq = nextSeq();
      if (onReply) waiting.set(seq, { until: now() + ACK_TIMEOUT_MS, done: onReply, ...(onFail ? { fail: onFail } : {}) });
      const text = JSON.stringify({ v: 1, ...f, seq });
      w.send(box ? box.seal(text) : text);
      return seq;
    };
    activeSend = send;
    /** 本端判链路坏了 (密文解不开 / v2 上来了文本帧 / 101 没给可用的中枢临时钥): 记原因、以 code 关掉、退避重连。 */
    const abort = (code: number, errCode: string, reason: string): void => {
      if (ws !== w) return;
      fail(errCode, reason);
      drop(code, errCode);
      schedule();
    };

    if (v2 && eph && hubPub) {
      const canonical = canonicalV2({ ...fields, ...v2 });
      w.on("upgrade", (res) => {
        const kx = headerFrom((n) => { const h = res.headers[n]; return Array.isArray(h) ? h[0] : h; }, H.hubKx) ?? "";
        const keys = canonical ? nodeSessionKeys(eph.privateKey, hubPub, kx, canonical) : undefined;
        if (keys) box = frameBox(keys, "node");
      });
    }

    // 升级前就被拒: 读 x-corps-link-reject 头 / JSON body 里的码。
    w.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { /* 非 JSON */ }
        const h = res.headers[headerName("reject")];
        const code = (Array.isArray(h) ? h[0] : h) ?? (typeof body.code === "string" ? body.code : `http-${res.statusCode}`);
        const reason = typeof body.reason === "string" ? body.reason : `http ${res.statusCode}`;
        const retry = isRejectCode(code) ? REJECT[code].retry : true;
        if (retry) { fail(code, reason); after(true); return; }
        // 升级前的拒连是明文: v2 下中间人伪造得出, 不停, 长退避; v1 (只给本机老中枢) 照旧停下。
        if (!v2) { fail(code, reason); after(false); return; }
        failUnauth(code, reason);
        parkLong();
        // v2 签名带钉住的中枢指纹: bad-sig 多半是中枢换了钥 —— 问一下 /node/hubkey, 对不上就明说 hub-key-changed (同样未经认证, 仍长退避)。
        if (code === "bad-sig" && hubPub) void diagnoseHubKey(c, hubPub);
      });
      res.on("error", () => { fail(`http-${res.statusCode}`, "读拒连回包失败"); after(true); });
    });
    w.on("open", () => {
      if (v2 && !box) { abort(CLOSE.badBox, "bad-box", `中枢 101 没带可用的 ${headerName("hubKx")} (不是本版中枢, 或被中间人改过)`); return; }
      set({ state: "handshaking" });
      send({ type: "hello", node: { nodeId: c.nodeId, label: c.label, corps: deps.version }, seats: seatUids(c.hubId), cursors: deps.helloCursors?.(c.hubId) ?? {}, ...helloExtra(c.hubId) }, (ack) => {
        if (ack.type !== "ack") { fail(String(ack.code ?? "hello-refused"), String(ack.reason ?? "hello 没被接受")); return; }
        set({ state: "up", attempts: 0, hubId: typeof ack.hubId === "string" ? ack.hubId : c.hubId, owner: typeof ack.owner === "string" ? ack.owner : c.owner });
        log.info({ url, nodeId: c.nodeId, hubId: status.hubId, v: v2 ? 2 : 1 }, "node link: 已连通");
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
      let text: string;
      if (box) {
        if (!isBinary) { abort(CLOSE.protocol, "protocol", "v2 链路上收到明文文本帧"); return; }
        const o = box.open(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
        if (!o.ok) { abort(CLOSE.badBox, "bad-box", `中枢来的密文帧拆不开: ${o.reason}`); return; }
        text = o.text;
      } else {
        if (isBinary) return;
        text = data.toString();
      }
      const p = parseFrame(text);
      if (!p.ok) { log.warn({ reason: p.reason }, "node link: 中枢发来坏帧"); return; }
      const f = p.frame;
      if (f.re !== undefined) {
        const wait = waiting.get(f.re);
        if (wait) { waiting.delete(f.re); wait.done(f); }
      }
      if (f.type === "error") {
        fail(String(f.code ?? "error"), String(f.reason ?? ""));
        if (box && (f.code === "revoked" || f.code === "superseded")) terminal = f.code;
      }
    });
    w.on("close", (rawCode, reasonBuf) => {
      if (ws !== w) return; // 已被 drop / 取代
      const code = tooBig ? CLOSE_TOO_BIG : rawCode;
      const reason = tooBig ? "" : reasonBuf.toString();
      const terminalCode = terminal === "revoked" || terminal === "superseded" ? TERMINAL_ERRORS[terminal] : undefined;
      // v2: close 帧不在 AEAD 里 —— 没先收到加密的 error{revoked|superseded} 的 4001 / 4003 当普通断线, 照常退避重连。
      if (v2 && !reconnectAfterClose(code) && terminalCode !== code) {
        fail(closeErrorCode(code), `${reason || closeErrorReason(code)} (未经认证的关闭码: 之前没有加密的 error 帧, 按可重连处理)`);
        after(true);
        return;
      }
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

  /** v2 握手 bad-sig 之后: 中枢现在给的公钥与钉住的不同 = hub-key-changed。/node/hubkey 是明文问的, 所以只改 lastError, 仍是长退避
   *  (已由调用方排好); 真换了钥要人重新 attach。问不到就留 bad-sig。 */
  const diagnoseHubKey = async (c: NodeLinkConf, pinned: string): Promise<void> => {
    const r = await hubKeyFetch(c.url);
    if (conf !== c || !r.ok || r.pub === pinned) return;
    failUnauth("hub-key-changed", `中枢钥变了 (钉住 ${hubFpOf(pinned)}, 中枢现在是 ${r.fp}): 可能是中间人, 也可能中枢重建了钥 —— 向中枢主人核实后重新 /attach`);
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
    status = { state: "connecting", since: now(), attempts: 0, url: conf.url, nodeId: conf.nodeId, hubId: conf.hubId, owner: conf.owner, label: conf.label, ...(conf.hubKeyPin ? { hubKeyPinned: conf.hubKeyPin } : {}) };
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
