// 节点 ↔ 中枢链路协议的纯规则 (docs/design/multi-deploy-cochannel.md 附录 A, v2 加密见 §8.10): 握手头、签名规范串、拒连判定、
// 来源闸、帧解析、关闭码、重连退避。无 IO —— svr 一侧 (src/svr/node-link.ts) 管 socket, 节点一侧 (src/daemon/node-link-client.ts) 管外拨;
// 加密原语在 shared/link-crypto.ts。
//
// v1 是明文 (握手签名只防冒充 / 重放, 帧不加密): 只剩「socket 是 loopback 且不带转发头」这一种来源能用; 其余来源必须 v2
// (握手派生会话钥, 逐帧 AEAD), v1 握手 / 明文 redeem 拒 insecure。
import { BlockList, isIP } from "node:net";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { header, headerFrom } from "./brand-ids.js";
import { LINK_V2, canonicalV2, isRawKey } from "./link-crypto.js";
import { isLoopback } from "./web-auth.js";

export const LINK_VERSION = 1;
/** 中枢认的握手版本 (bad-version 回包的 x-corps-link-v 列出它们)。帧 JSON 的 `v` 仍是 1 (帧格式没变, v2 只是外面包了一层 AEAD)。 */
export const LINK_VERSIONS = [LINK_VERSION, LINK_V2] as const;
export const LINK_PATH = "/node/link";
/** 握手时窗 (ms): |now − ts| 超过它 = clock-skew。 */
export const TS_WINDOW_MS = 60_000;
/** nonce 记多久 (ms): 至少两倍时窗 —— 过了时窗的重放先被 ts 挡掉。 */
export const NONCE_TTL_MS = 120_000;
export const MAX_FRAME = 1024 * 1024;
export const PING_SEC = 25;
/** 同一 (来源地址, nodeId) 每分钟最多握手几次 (超了 rate-limited)。 */
export const HANDSHAKES_PER_MIN = 10;
/** 同一来源地址一分钟内最多握手几个不同的 nodeId (超了 rate-limited): 挡「拿一串没登记的 id 轮着刷 daemon 查钥」。 */
export const NODE_IDS_PER_MIN = 5;
/** daemon 答过 unknown-node 的 id 在 svr 记多久 (期间直接 unknown-node, 不再问 daemon); 经 svr 兑换成功即清。 */
export const UNKNOWN_TTL_MS = 5 * 60_000;

/** 握手头的后缀 (写侧 `x-corps-<后缀>`, 读侧两代都认)。 */
export const H = { version: "link-v", nodeId: "node-id", ts: "node-ts", nonce: "node-nonce", sig: "node-sig", reject: "link-reject", kx: "node-kx", hubKx: "hub-kx" } as const;
export const headerName = (k: keyof typeof H): string => header(H[k]);

// ── 拒连码 (附录 A.1) ────────────────────────────────────────────────────

export type RejectCode =
  | "bad-version" | "bad-request" | "unknown-node" | "revoked" | "bad-sig" | "clock-skew" | "replay" | "rate-limited" | "hub-down" | "remote-refused" | "insecure";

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
  // 来源不在闸内 (svr.nodeLink.public 关着且不在 allowFrom, 或 public 开着但 allowFrom 加固没命中): 配好之前重连也没用。
  "remote-refused": { http: 403, retry: false },
  // 非本机直连却走明文 (v1 握手 / 明文 redeem): 要升级节点 corps 走 v2, 重连没用。
  insecure: { http: 426, retry: false },
};
export const isRejectCode = (s: unknown): s is RejectCode => typeof s === "string" && Object.prototype.hasOwnProperty.call(REJECT, s);

// ── 关闭码 (附录 A.1) ────────────────────────────────────────────────────

/** 4005 bad-box: v2 连接上的帧解不开 / 计数器不是恰好 +1 (篡改 / 重放 / 乱序 / 截断插入), 退避重连。 */
export const CLOSE = { normal: 1000, goingAway: 1001, restart: 1012, revoked: 4001, protocol: 4002, superseded: 4003, heartbeat: 4004, badBox: 4005 } as const;
/** 连接关掉之后节点要不要重连: 被撤销 / 被同节点的新连接取代 = 不重连, 其余退避重连。 */
export const reconnectAfterClose = (code: number): boolean => code !== CLOSE.revoked && code !== CLOSE.superseded;
/** ws 的 1009 (Message Too Big): 某一侧收到超过 maxPayload 的帧就这样断 (通常是中枢下行了截不了的超大 op, 见中枢 nodes.oversizeOps)。 */
export const CLOSE_TOO_BIG = 1009;
/** 关闭码 → 节点 /status nodeLink.lastError.code (纯)。 */
export const closeErrorCode = (code: number): string =>
  code === CLOSE.revoked ? "revoked" : code === CLOSE.superseded ? "superseded" : code === CLOSE.badBox ? "bad-box" : code === CLOSE_TOO_BIG ? "frame-too-large" : `close-${code}`;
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

/** 节点侧: 拼出握手头 (含签名)。给 v2 = 签 v2 规范串 (带节点临时公钥 kx 与钉住的中枢指纹), 另发 x-corps-node-kx;
 *  canonical 是签过的那一串 (会话钥的 salt)。 */
export const handshakeHeaders = (privatePem: string, f: HandshakeFields, v2?: { kx: string; hubFp: string }): Record<string, string> => {
  const msg = v2 ? canonicalV2({ ...f, ...v2 }) : canonicalString(f);
  if (!msg) throw new Error("handshake field contains a newline");
  const sig = sign(null, Buffer.from(msg, "utf8"), createPrivateKey(privatePem)).toString("base64url");
  return {
    [headerName("version")]: String(v2 ? LINK_V2 : LINK_VERSION), [headerName("nodeId")]: f.nodeId, [headerName("ts")]: String(f.ts),
    [headerName("nonce")]: f.nonce, [headerName("sig")]: sig, ...(v2 ? { [headerName("kx")]: v2.kx } : {}),
  };
};

// ── 中枢侧握手判定 ──────────────────────────────────────────────────────

const NODE_ID_RE = /^n[0-9a-f]{16}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const TS_RE = /^\d{1,16}$/;

export interface ParsedHandshake { version: 1 | 2; nodeId: string; ts: number; nonce: string; sig: string; /** v2: 节点临时 X25519 公钥。 */ kx?: string }
export interface Reject { ok: false; code: RejectCode; reason: string; /** clock-skew 时带中枢时间, 回包 body 里给节点诊断。 */ hubTime?: number }

/** 头 → 字段; 版本先判 (版本不对其余字段可能根本不同形)。 */
export const parseHandshake = (get: (name: string) => string | undefined): { ok: true; value: ParsedHandshake } | Reject => {
  const v = (headerFrom(get, H.version) ?? "").trim();
  const known = LINK_VERSIONS.map(String).join(",");
  if (!LINK_VERSIONS.map(String).includes(v)) return { ok: false, code: "bad-version", reason: v ? `协议版本 ${v} 不认识, 中枢支持 ${known}` : `缺 ${headerName("version")} 头 (中枢支持协议版本 ${known})` };
  const version = Number(v) as 1 | 2;
  const kx = (headerFrom(get, H.kx) ?? "").trim();
  if (version === LINK_V2 && !isRawKey(kx)) return { ok: false, code: "bad-request", reason: `v2 握手要 ${headerName("kx")} (X25519 raw 32 字节的 base64url)` };
  const nodeId = (headerFrom(get, H.nodeId) ?? "").trim();
  const ts = (headerFrom(get, H.ts) ?? "").trim();
  const nonce = (headerFrom(get, H.nonce) ?? "").trim();
  const sig = (headerFrom(get, H.sig) ?? "").trim();
  if (!NODE_ID_RE.test(nodeId)) return { ok: false, code: "bad-request", reason: `${headerName("nodeId")} 缺失或不合形` };
  if (!TS_RE.test(ts)) return { ok: false, code: "bad-request", reason: `${headerName("ts")} 要 unix 毫秒` };
  if (!NONCE_RE.test(nonce)) return { ok: false, code: "bad-request", reason: `${headerName("nonce")} 要 16 字节的 base64url (22 字符)` };
  if (!sig) return { ok: false, code: "bad-request", reason: `缺 ${headerName("sig")} 头` };
  return { ok: true, value: { version, nodeId, ts: Number(ts), nonce, sig, ...(version === LINK_V2 ? { kx } : {}) } };
};

/** 查钥结果 (daemon `GET /node/key` 的回答); hub-down = 问不到。 */
export type KeyAnswer =
  | { ok: true; pubkey: string; hubId: string; owner: string; label: string }
  | { ok: false; code: "unknown-node" | "revoked" | "hub-down"; reason: string };

/** 头已解析、钥已查到之后的判定: 已登记 → 未撤销 → 时窗 → nonce 未见过 → 签名。nonce 只在全部通过后由调用方记下
 *  (先验签再记: 拿乱签名刷 nonce 不能把别人的 nonce 占掉)。v2 的规范串带本中枢的指纹 hubFp: 节点钉的不是这把钥 = bad-sig;
 *  通过时回签过的规范串 (会话钥的 salt)。 */
export const judgeHandshake = (
  h: ParsedHandshake, key: KeyAnswer, now: number, nonceSeen: (nonce: string) => boolean, hubFp?: string,
): { ok: true; canonical: string } | Reject => {
  if (!key.ok) return { ok: false, code: key.code, reason: key.reason };
  if (Math.abs(now - h.ts) > TS_WINDOW_MS)
    return { ok: false, code: "clock-skew", hubTime: now, reason: `时间戳与中枢差 ${Math.round((h.ts - now) / 1000)}s, 超出 ±${TS_WINDOW_MS / 1000}s (中枢时间 ${new Date(now).toISOString()})` };
  if (nonceSeen(h.nonce)) return { ok: false, code: "replay", reason: "nonce 已用过 (重放的握手)" };
  const f = { nodeId: h.nodeId, hubId: key.hubId, ts: h.ts, nonce: h.nonce };
  if (h.version === LINK_V2 && !hubFp) return { ok: false, code: "hub-down", reason: "中枢钥读不到 (hub-link-key), 暂时接不了 v2" };
  const msg = h.version === LINK_V2 ? canonicalV2({ ...f, kx: h.kx ?? "", hubFp: hubFp! }) : canonicalString(f);
  if (!msg || !verifySig(key.pubkey, msg, h.sig)) return { ok: false, code: "bad-sig", reason: h.version === LINK_V2 ? "签名不对 (钥匙 / hubId / 钉住的中枢指纹对不上)" : "签名不对 (钥匙或 hubId 对不上)" };
  return { ok: true, canonical: msg };
};

/** 请求带了反代转发头 (X-Forwarded-For / Forwarded / X-Real-IP): 经过了一层代理, socket 上的来源地址不是真客户端。 */
export const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"] as const;
export const viaProxy = (get: (name: string) => string | undefined): boolean => PROXY_HEADERS.some((h) => get(h) !== undefined);

/** `::ffff:a.b.c.d` (IPv4-mapped IPv6, 双栈 socket 上的 IPv4 来源) → `a.b.c.d`; 其余原样。 */
export const unmapV4 = (addr: string): string => {
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  return m ? m[1]! : addr;
};

type Cidr = { addr: string; prefix: number; family: "ipv4" | "ipv6" };
/** `a.b.c.d/n` / `x::y/n` / 裸地址 (= 单机 /32 · /128) → 网段; 不合形 = undefined。 */
export const parseCidr = (s: string): Cidr | undefined => {
  const [a = "", p, ...rest] = s.trim().split("/");
  const addr = unmapV4(a);
  const v = isIP(addr);
  if (!v || rest.length) return undefined;
  const max = v === 4 ? 32 : 128;
  const prefix = p === undefined ? max : /^\d{1,3}$/.test(p) ? Number(p) : NaN;
  return Number.isInteger(prefix) && prefix >= 0 && prefix <= max ? { addr, prefix, family: v === 4 ? "ipv4" : "ipv6" } : undefined;
};

export interface AllowFromMatcher { match: (addr: string) => boolean; bad: string[] }
/** allowFrom 列表 → 匹配器; 坏条目忽略并列进 bad (由调用方打 warn)。 */
export const compileAllowFrom = (list: readonly string[]): AllowFromMatcher => {
  const bl = new BlockList();
  const bad = list.filter((s) => {
    const c = parseCidr(s);
    if (c) bl.addSubnet(c.addr, c.prefix, c.family);
    return !c;
  });
  const match = (addr: string): boolean => {
    const a = unmapV4(addr);
    const v = isIP(a);
    return v !== 0 && bl.check(a, v === 4 ? "ipv4" : "ipv6");
  };
  return { match, bad };
};
// 同一份列表 (热配置读一次、缓存 5s 的同一个数组) 只编译一次。
const compiled = new WeakMap<readonly string[], AllowFromMatcher>();
const matcherOf = (list: readonly string[]): AllowFromMatcher => {
  const hit = compiled.get(list);
  if (hit) return hit;
  const m = compileAllowFrom(list);
  compiled.set(list, m);
  return m;
};

/** 本机直连: socket 是 loopback 且不带转发头 —— 明文 v1 只剩这一种来源能用。 */
export const localDirect = (remote: string | undefined, proxied: boolean): boolean => !proxied && remote !== undefined && isLoopback(remote);
/** 明文 (v1 握手 / 明文 redeem) 收不收: 只在 public 关着且本机直连时收。public 开着时本机来的也不收 —— L4 隧道 (frp / ssh -R / socat /
 *  nginx stream) 进来的连接在 svr 看来就是 127.0.0.1 且没有转发头, 对外开放了就分不清; 本机的新节点有 /node/hubkey, 照样走 v2。 */
export const plainAllowed = (remote: string | undefined, proxied: boolean, pub: boolean): boolean => !pub && localDirect(remote, proxied);

/** svr.nodeLink 配置 → 来源闸参数: allowRemote 是 public 的旧名 (读侧兼容)。 */
export const nodeLinkGate = (n: { public?: boolean; allowRemote?: boolean; allowFrom?: readonly string[] }): { public: boolean; allowFrom: readonly string[] } =>
  ({ public: n.public === true || n.allowRemote === true, allowFrom: n.allowFrom ?? [] });

/** 来源闸 (§8.10-1): 本机直连照收。pub (svr.nodeLink.public) 关 = 另外只收 allowFrom 网段里的 socket 对端, 带转发头的不看 allowFrom
 *  (同机反代会把所有来源都变成 loopback, 按它匹配白名单形同虚设; 伪造转发头只会让自己被拒)。pub 开 = 任意来源 (含经反代的 ——
 *  安全靠 v2 加密, 不靠来源); 此时 allowFrom 非空是加固: 非本机直连的还要 socket 对端命中它 (经反代时写反代地址)。remote 取不到 = 拒。 */
export const remoteAllowed = (remote: string | undefined, allowFrom: readonly string[], pub: boolean, proxied = false): boolean => {
  if (remote === undefined) return pub && !allowFrom.length;
  if (localDirect(remote, proxied)) return true;
  if (!pub) return !proxied && matcherOf(allowFrom).match(remote);
  return !allowFrom.length || matcherOf(allowFrom).match(remote);
};

/** 来源地址一分钟内握过手的不同 nodeId (id → 最近一次) 记上这一次: 过期的丢掉; 新 id 会让数目超过 max = over, 且不记它
 *  (刷新 id 不会把窗口越推越长; 已记着的 id 照常通过)。 */
export const noteNodeId = (
  seen: ReadonlyMap<string, number> | undefined, nodeId: string, t: number, max = NODE_IDS_PER_MIN,
): { over: boolean; seen: Map<string, number> } => {
  const live = new Map([...(seen ?? [])].filter(([, at]) => t - at < 60_000));
  if (!live.has(nodeId) && live.size >= max) return { over: true, seen: live };
  live.set(nodeId, t);
  return { over: false, seen: live };
};

/** 负缓存命中: 该 id 在 UNKNOWN_TTL_MS 内被 daemon 答过 unknown-node。 */
export const unknownCached = (at: number | undefined, t: number): boolean => at !== undefined && t - at < UNKNOWN_TTL_MS;

/** 拒连的 HTTP 响应 (写在升级前的裸 socket 上)。 */
export const rejectResponse = (code: RejectCode, reason: string, extra: Record<string, string | number> = {}): string => {
  const body = JSON.stringify({ ok: false, code, reason, ...extra });
  const head = [
    `HTTP/1.1 ${REJECT[code].http} ${code}`, "content-type: application/json; charset=utf-8", `content-length: ${Buffer.byteLength(body)}`,
    `${headerName("reject")}: ${code}`, ...(code === "bad-version" ? [`${headerName("version")}: ${LINK_VERSIONS.join(",")}`] : []), "connection: close",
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

/** v2 链路上没经认证的「停下」信号 (明文拒连 retry=否 / 裸 4001·4003 / bad-sig 后明文问到的换钥) 的等待: 10–30 分钟。
 *  中间人能伪造它们, 所以不进 stopped —— 他在场时只能拖住, 走了节点自己恢复。 */
export const LONG_BACKOFF_MIN_MS = 10 * 60_000;
export const longBackoffMs = (rand: number): number => Math.round(LONG_BACKOFF_MIN_MS + rand * 20 * 60_000);
/** v2 上真终止的依据: 收到过加密的 error 帧, code 是这两种之一 (之后的 4001 / 4003 才算数)。 */
export const TERMINAL_ERRORS = { revoked: CLOSE.revoked, superseded: CLOSE.superseded } as const;

/** 第 attempt 次失败后的等待 (ms): 1s 起 ×2, 上限 60s, ±20% 抖动 (rand ∈ [0,1))。 */
export const backoffMs = (attempt: number, rand: number): number => {
  const base = Math.min(60_000, 1000 * 2 ** Math.max(0, Math.min(attempt, 16)));
  return Math.round(base * (0.8 + 0.4 * rand));
};

/** 中枢 base URL 的主机是本机 (loopback / localhost): 只有这种中枢在没有 /node/hubkey (老版本) 时才退回明文 v1。 */
export const isLoopbackUrl = (base: string): boolean => {
  try {
    const h = new URL(base).hostname.replace(/^\[|\]$/g, "");
    return h === "localhost" || isLoopback(h);
  } catch { return false; }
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
