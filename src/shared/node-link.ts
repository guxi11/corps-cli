// 节点 ↔ 中枢链路协议 v1 的纯规则 (docs/design/multi-deploy-cochannel.md 附录 A): 握手头、签名规范串、拒连判定、
// 帧解析、关闭码、重连退避。无 IO —— svr 一侧 (src/svr/node-link.ts) 管 socket, 节点一侧 (src/daemon/node-link-client.ts) 管外拨。
//
// ⚠ 明文 WS: v1 只在同机 / 受信网络验证 (svr 缺省只收 loopback 来源, 见 svr.nodeLink.allowRemote); 跨机前必须加 TLS (§8.7-1)。
// 握手签名防的是「冒充节点」与「重放握手」, 不防窃听 —— 连接建立后的帧不逐帧签名, 明文链路上任何人都看得见、改得了。
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { header, headerFrom } from "./brand-ids.js";
import { isLoopback } from "./web-auth.js";

export const LINK_VERSION = 1;
export const LINK_PATH = "/node/link";
/** 握手时窗 (ms): |now − ts| 超过它 = clock-skew。 */
export const TS_WINDOW_MS = 60_000;
/** nonce 记多久 (ms): 至少两倍时窗 —— 过了时窗的重放先被 ts 挡掉。 */
export const NONCE_TTL_MS = 120_000;
export const MAX_FRAME = 1024 * 1024;
export const PING_SEC = 25;
/** 同一 (来源地址, nodeId) 每分钟最多握手几次 (超了 rate-limited)。 */
export const HANDSHAKES_PER_MIN = 10;

/** 握手头的后缀 (写侧 `x-corps-<后缀>`, 读侧两代都认)。 */
export const H = { version: "link-v", nodeId: "node-id", ts: "node-ts", nonce: "node-nonce", sig: "node-sig", reject: "link-reject" } as const;
export const headerName = (k: keyof typeof H): string => header(H[k]);

// ── 拒连码 (附录 A.1) ────────────────────────────────────────────────────

export type RejectCode =
  | "bad-version" | "bad-request" | "unknown-node" | "revoked" | "bad-sig" | "clock-skew" | "replay" | "rate-limited" | "hub-down" | "remote-refused";

/** 每个码的 HTTP 状态与「节点该不该退避重连」。 */
export const REJECT: Readonly<Record<RejectCode, { http: number; retry: boolean }>> = {
  "bad-version": { http: 426, retry: false },
  "bad-request": { http: 400, retry: false },
  "unknown-node": { http: 401, retry: false },
  revoked: { http: 403, retry: false },
  "bad-sig": { http: 401, retry: false },
  "clock-skew": { http: 401, retry: true },
  replay: { http: 401, retry: true },
  "rate-limited": { http: 429, retry: true },
  "hub-down": { http: 503, retry: true },
  // 明文链路缺省只收本机来源 (svr.nodeLink.allowRemote 关着): 配好之前重连也没用。
  "remote-refused": { http: 403, retry: false },
};
export const isRejectCode = (s: unknown): s is RejectCode => typeof s === "string" && Object.prototype.hasOwnProperty.call(REJECT, s);

// ── 关闭码 (附录 A.1) ────────────────────────────────────────────────────

export const CLOSE = { normal: 1000, goingAway: 1001, restart: 1012, revoked: 4001, protocol: 4002, superseded: 4003, heartbeat: 4004 } as const;
/** 连接关掉之后节点要不要重连: 被撤销 / 被同节点的新连接取代 = 不重连, 其余退避重连。 */
export const reconnectAfterClose = (code: number): boolean => code !== CLOSE.revoked && code !== CLOSE.superseded;
/** ws 的 1009 (Message Too Big): 某一侧收到超过 maxPayload 的帧就这样断 (通常是中枢下行了截不了的超大 op, 见中枢 nodes.oversizeOps)。 */
export const CLOSE_TOO_BIG = 1009;
/** 关闭码 → 节点 /status nodeLink.lastError.code (纯)。 */
export const closeErrorCode = (code: number): string =>
  code === CLOSE.revoked ? "revoked" : code === CLOSE.superseded ? "superseded" : code === CLOSE_TOO_BIG ? "frame-too-large" : `close-${code}`;
/** 对端没给原因时的说明。 */
export const closeErrorReason = (code: number): string =>
  code === CLOSE_TOO_BIG ? "帧超过链路上限被断开 (1009) —— 多半是中枢下行了截不了的超大 op, 看中枢 /status 的 nodes.oversizeOps 与日志" : `连接关闭 (${code})`;

// ── 规范串与签名 ────────────────────────────────────────────────────────

export interface HandshakeFields { nodeId: string; hubId: string; ts: number; nonce: string }

/** 签名覆盖的规范串 (UTF-8, `\n` 分隔, 末尾无换行)。任一字段含换行 = undefined (拒)。
 *  首段 "corps-link" 是协议常量 (签名的域分隔标签, 附录 A 冻结), 不是品牌字面量 —— 以后品牌再改名它也不变, 否则新旧两侧互相验不过。 */
export const canonicalString = (f: HandshakeFields, version = LINK_VERSION): string | undefined => {
  const parts = ["corps-link", String(version), f.nodeId, f.hubId, String(f.ts), f.nonce, `GET ${LINK_PATH}`];
  return parts.some((p) => /[\r\n]/.test(p)) ? undefined : parts.join("\n");
};

/** raw 32 字节 base64url 公钥 → KeyObject; 不合形 = undefined。 */
export const publicKeyOf = (pubkey: string): KeyObject | undefined => {
  try { return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pubkey }, format: "jwk" }); } catch { return undefined; }
};

export const verifySig = (pubkey: string, message: string, sigB64: string): boolean => {
  const key = publicKeyOf(pubkey);
  if (!key || !/^[A-Za-z0-9_-]{86}$/.test(sigB64)) return false;
  try { return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(sigB64, "base64url")); } catch { return false; }
};

export interface NodeKeyPair { privatePem: string; pubkey: string }
export const generateNodeKey = (): NodeKeyPair => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), pubkey: publicKey.export({ format: "jwk" }).x as string };
};
/** PEM 私钥 → 对应的公钥 (raw base64url); 读不懂 = undefined。 */
export const pubkeyOfPrivate = (privatePem: string): string | undefined => {
  try { return createPublicKey(createPrivateKey(privatePem)).export({ format: "jwk" }).x as string; } catch { return undefined; }
};

/** 节点侧: 拼出握手头 (含签名)。 */
export const handshakeHeaders = (privatePem: string, f: HandshakeFields): Record<string, string> => {
  const msg = canonicalString(f);
  if (!msg) throw new Error("handshake field contains a newline");
  const sig = sign(null, Buffer.from(msg, "utf8"), createPrivateKey(privatePem)).toString("base64url");
  return {
    [headerName("version")]: String(LINK_VERSION), [headerName("nodeId")]: f.nodeId, [headerName("ts")]: String(f.ts),
    [headerName("nonce")]: f.nonce, [headerName("sig")]: sig,
  };
};

// ── 中枢侧握手判定 ──────────────────────────────────────────────────────

const NODE_ID_RE = /^n[0-9a-f]{16}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const TS_RE = /^\d{1,16}$/;

export interface ParsedHandshake { version: string; nodeId: string; ts: number; nonce: string; sig: string }
export interface Reject { ok: false; code: RejectCode; reason: string; /** clock-skew 时带中枢时间, 回包 body 里给节点诊断。 */ hubTime?: number }

/** 头 → 字段; 版本先判 (版本不对其余字段可能根本不同形)。 */
export const parseHandshake = (get: (name: string) => string | undefined): { ok: true; value: ParsedHandshake } | Reject => {
  const v = (headerFrom(get, H.version) ?? "").trim();
  if (v !== String(LINK_VERSION)) return { ok: false, code: "bad-version", reason: v ? `协议版本 ${v} 不认识, 中枢只支持 ${LINK_VERSION}` : `缺 ${headerName("version")} 头 (中枢只支持协议版本 ${LINK_VERSION})` };
  const nodeId = (headerFrom(get, H.nodeId) ?? "").trim();
  const ts = (headerFrom(get, H.ts) ?? "").trim();
  const nonce = (headerFrom(get, H.nonce) ?? "").trim();
  const sig = (headerFrom(get, H.sig) ?? "").trim();
  if (!NODE_ID_RE.test(nodeId)) return { ok: false, code: "bad-request", reason: `${headerName("nodeId")} 缺失或不合形` };
  if (!TS_RE.test(ts)) return { ok: false, code: "bad-request", reason: `${headerName("ts")} 要 unix 毫秒` };
  if (!NONCE_RE.test(nonce)) return { ok: false, code: "bad-request", reason: `${headerName("nonce")} 要 16 字节的 base64url (22 字符)` };
  if (!sig) return { ok: false, code: "bad-request", reason: `缺 ${headerName("sig")} 头` };
  return { ok: true, value: { version: v, nodeId, ts: Number(ts), nonce, sig } };
};

/** 查钥结果 (daemon `GET /node/key` 的回答); hub-down = 问不到。 */
export type KeyAnswer =
  | { ok: true; pubkey: string; hubId: string; owner: string; label: string }
  | { ok: false; code: "unknown-node" | "revoked" | "hub-down"; reason: string };

/** 头已解析、钥已查到之后的判定: 已登记 → 未撤销 → 时窗 → nonce 未见过 → 签名。nonce 只在全部通过后由调用方记下
 *  (先验签再记: 拿乱签名刷 nonce 不能把别人的 nonce 占掉)。 */
export const judgeHandshake = (
  h: ParsedHandshake, key: KeyAnswer, now: number, nonceSeen: (nonce: string) => boolean,
): { ok: true } | Reject => {
  if (!key.ok) return { ok: false, code: key.code, reason: key.reason };
  if (Math.abs(now - h.ts) > TS_WINDOW_MS)
    return { ok: false, code: "clock-skew", hubTime: now, reason: `时间戳与中枢差 ${Math.round((h.ts - now) / 1000)}s, 超出 ±${TS_WINDOW_MS / 1000}s (中枢时间 ${new Date(now).toISOString()})` };
  if (nonceSeen(h.nonce)) return { ok: false, code: "replay", reason: "nonce 已用过 (重放的握手)" };
  const msg = canonicalString({ nodeId: h.nodeId, hubId: key.hubId, ts: h.ts, nonce: h.nonce });
  if (!msg || !verifySig(key.pubkey, msg, h.sig)) return { ok: false, code: "bad-sig", reason: "签名不对 (钥匙或 hubId 对不上)" };
  return { ok: true };
};

/** 请求带了反代转发头 (X-Forwarded-For / Forwarded / X-Real-IP): 经过了一层代理, socket 上的来源地址不是真客户端。 */
export const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"] as const;
export const viaProxy = (get: (name: string) => string | undefined): boolean => PROXY_HEADERS.some((h) => get(h) !== undefined);

/** 明文链路的来源闸: 缺省只收本机 (loopback); allowRemote 显式打开才收别处。remote 取不到 = 拒。
 *  proxied (带转发头) 一律按非本机处理: 同机明文反代 (nginx → 127.0.0.1) 会把所有来源都变成 loopback, 只看 socket 地址闸就形同虚设;
 *  转发头本身可伪造也无妨 —— 伪造只会让自己被拒, 不会被放行。 */
export const remoteAllowed = (remote: string | undefined, allowRemote: boolean, proxied = false): boolean =>
  allowRemote || (!proxied && remote !== undefined && isLoopback(remote));

/** 拒连的 HTTP 响应 (写在升级前的裸 socket 上)。 */
export const rejectResponse = (code: RejectCode, reason: string, extra: Record<string, string | number> = {}): string => {
  const body = JSON.stringify({ ok: false, code, reason, ...extra });
  const head = [
    `HTTP/1.1 ${REJECT[code].http} ${code}`, "content-type: application/json; charset=utf-8", `content-length: ${Buffer.byteLength(body)}`,
    `${headerName("reject")}: ${code}`, ...(code === "bad-version" ? [`${headerName("version")}: ${LINK_VERSION}`] : []), "connection: close",
  ];
  return `${head.join("\r\n")}\r\n\r\n${body}`;
};

// ── 帧 (附录 A.2) ───────────────────────────────────────────────────────

export interface Frame { v: number; type: string; seq: number; re?: number; [k: string]: unknown }
export type FrameParse = { ok: true; frame: Frame } | { ok: false; reason: string };

export const parseFrame = (text: string, maxFrame = MAX_FRAME): FrameParse => {
  if (Buffer.byteLength(text) > maxFrame) return { ok: false, reason: `帧超过 ${maxFrame} 字节` };
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { ok: false, reason: "不是 JSON" }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, reason: "帧不是对象" };
  const f = v as Record<string, unknown>;
  if (f.v !== LINK_VERSION) return { ok: false, reason: `帧版本 ${String(f.v)} 不对 (要 ${LINK_VERSION})` };
  if (typeof f.type !== "string" || !f.type) return { ok: false, reason: "缺 type" };
  if (!Number.isSafeInteger(f.seq) || (f.seq as number) < 1) return { ok: false, reason: "seq 要正整数" };
  if (f.re !== undefined && (!Number.isSafeInteger(f.re) || (f.re as number) < 1)) return { ok: false, reason: "re 要正整数" };
  return { ok: true, frame: f as Frame };
};

/** 本方的帧序号器 (每条连接一个, 从 1 起)。 */
export const seqCounter = (): (() => number) => { let n = 0; return () => ++n; };

// ── 重连退避 ────────────────────────────────────────────────────────────

/** 第 attempt 次失败后的等待 (ms): 1s 起 ×2, 上限 60s, ±20% 抖动 (rand ∈ [0,1))。 */
export const backoffMs = (attempt: number, rand: number): number => {
  const base = Math.min(60_000, 1000 * 2 ** Math.max(0, Math.min(attempt, 16)));
  return Math.round(base * (0.8 + 0.4 * rand));
};

/** http(s) base (存在 node-link.json 里) → ws(s) 链路 URL。 */
export const linkUrlOf = (base: string): string => {
  const u = new URL(base);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = LINK_PATH;
  u.search = "";
  u.hash = "";
  return u.toString();
};
