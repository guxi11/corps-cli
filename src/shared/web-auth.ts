// web 接入点的鉴权判定 (纯函数, 无 IO; 契约 docs/design/web-transport.md §4): 登录码的生成 / 规范化 / 批的一次性与过期,
// 三层限流, 每次写入的重校验 (§4.4), 传输安全门槛 (§4.5)。随机数与时间都由调用方注入 —— 状态住 daemon/web-chat.ts 的内存里,
// 这里只做「给定状态 → 判定 / 新状态」。
import { createHash } from "node:crypto";
import { DEFAULT_ACCOUNT, parseNs } from "./account-ns.js";
import { secureEqual } from "./secure-equal.js";
import { WEB_CSRF_HEADER } from "./brand-ids.js";
import { parseThreadRoomId, channelBaseOf } from "./topic-room.js";
import { dmRoomOfUser, principalOfHuman } from "./user-id.js";
import { parseWebRoom } from "./web-room.js";
import { isBoundId } from "./room-kind.js";

// ── 登录码 ──────────────────────────────────────────────────────────────

/** Crockford base32, 去掉 I L O U (抄错 / 读错的重灾区)。 */
export const SHORT_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const SHORT_LEN = 10;
export const LONG_LEN = 43; // 32 字节的 base64url 无填充

/** 10 位短码: 每字节取低 5 位 (256 % 32 === 0, 无取模偏差)。bytes 至少 10 个。 */
export const shortCodeOf = (bytes: Uint8Array): string =>
  Array.from(bytes.slice(0, SHORT_LEN), (b) => SHORT_ALPHABET[b & 31]).join("");

/** 32 字节 → 长码 (base64url, 43 字符)。 */
export const longCodeOf = (bytes: Uint8Array): string => Buffer.from(bytes.slice(0, 32)).toString("base64url");

/** 显示形态 `XXXXX-XXXXX`。 */
export const showShort = (code: string): string => `${code.slice(0, 5)}-${code.slice(5)}`;

export type NormalizedCode = { kind: "short" | "long"; code: string };

const SHORT_RE = /^[0-9A-HJKMNP-TV-Z]{10}$/;
const LONG_RE = /^[A-Za-z0-9_-]{43}$/;

/** 人输入 / 链接里取到的码 → 规范形态。短码忽略大小写 / 空白 / 连字符; 长码区分大小写、原样。认不出 = undefined。 */
export const normalizeCode = (raw: unknown): NormalizedCode | undefined => {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  if (LONG_RE.test(t)) return { kind: "long", code: t };
  const s = t.replace(/[\s-]+/g, "").toUpperCase();
  return SHORT_RE.test(s) ? { kind: "short", code: s } : undefined;
};

/** 码只以 hash 落存。 */
export const hashCode = (code: string): string => createHash("sha256").update(code).digest("hex");

/** 签发人 = 他在某个 IM 上的身份 (human = 账本里的作者 id)。 */
export interface Issuer { human: string; transport: string; account?: string }
/** 人的 principal (`user:<id>` / `feishu:ou_x` / `wecom@b2:zs` / `slack@t:U1`) → 签发人; 群 / 单聊 room principal / 认不出 = undefined。
 *  `corps chat code --as` 与 IM `/chat` 的发话人同一口径 (principalOfHuman 的逆)。 */
export const issuerOfPrincipal = (p: string): Issuer | undefined => {
  const t = p.trim();
  const ns = parseNs(t);
  if (!ns) return /^user:[^:#\s]+$/.test(t) ? { human: t.slice("user:".length), transport: "wecom" } : undefined;
  if (/^(chat|thread|user):/.test(ns.rest) || !ns.rest) return undefined;
  return { human: t, transport: ns.kind, ...(ns.account !== DEFAULT_ACCOUNT ? { account: ns.account } : {}) };
};

export const issuerKey = (i: Issuer): string => `${i.transport}|${i.account ?? ""}|${i.human}`;

export const CODE_TTL_MS = 5 * 60_000;

/** 码的用途: `web` = 网页登录 (缺省, 老批不带这个字段), `attach` = 节点入网 (`/attach`, docs/design/multi-deploy-cochannel.md §8.4)。
 *  两种码住在 daemon 的两张表里; 这里再按 purpose 过滤一次 —— 即使哪天两张表被误并, 网页码也兑不成入网, 入网码也登不了网页。 */
export type CodePurpose = "web" | "attach";
export interface CodeBatch { issuer: Issuer; short: string; long: string; issuedAt: number; expiresAt: number; purpose?: CodePurpose }
export type CodeTable = readonly CodeBatch[];

const live = (t: CodeTable, now: number): CodeTable => t.filter((b) => b.expiresAt > now);

const purposeOf = (b: CodeBatch): CodePurpose => b.purpose ?? "web";
/** 码 → 存表的 hash; 空串 = 这一批没有这种码 (存 "", 永远对不上: 任何能通过 normalizeCode 的输入 hash 都是 64 位 hex)。 */
const hashOrNone = (code: string): string => (code ? hashCode(code) : "");

/** 签一批 (短码 + 长码互为一批): 该签发人同用途的旧批作废, 过期的顺手清掉。入网码只发短码 (long 给 "")。 */
export const issueBatch = (t: CodeTable, issuer: Issuer, codes: { short: string; long: string }, now: number, ttlMs = CODE_TTL_MS, purpose: CodePurpose = "web"): CodeTable => [
  ...live(t, now).filter((b) => issuerKey(b.issuer) !== issuerKey(issuer) || purposeOf(b) !== purpose),
  { issuer, short: hashOrNone(codes.short), long: hashOrNone(codes.long), issuedAt: now, expiresAt: now + ttlMs, ...(purpose !== "web" ? { purpose } : {}) },
];

/** 链接登录码 (挂在发给本人单聊的 chatlink 上, `#l=<长码>`): 与 `/chat` 的批同表同兑换口 (redeemCode 认长码), 区别只有三点 ——
 *  不顶掉该人已有的批 (一条消息一张码, 多条链接可同时有效)、有效期更长 (LINK_TTL_MS)、每人同时有效的张数封顶 (LINK_MAX_LIVE, 超了作废最旧的)。
 *  没有短码 (short = "" 永远对不上任何输入的 hash), 所以只能靠链接兑换。 */
export const LINK_TTL_MS = 10 * 60_000;
export const LINK_MAX_LIVE = 50;
export const addLinkBatch = (t: CodeTable, issuer: Issuer, long: string, now: number, ttlMs = LINK_TTL_MS): CodeTable => {
  const k = issuerKey(issuer);
  const all = live(t, now);
  const mine = all.filter((b) => issuerKey(b.issuer) === k && b.short === "").slice(-(LINK_MAX_LIVE - 1));
  return [...all.filter((b) => issuerKey(b.issuer) !== k || b.short !== ""), ...mine, { issuer, short: "", long: hashCode(long), issuedAt: now, expiresAt: now + ttlMs }];
};

export type Redeem = { ok: true; issuer: Issuer; table: CodeTable } | { ok: false; table: CodeTable };

/** 兑换: 命中任一张 → 整批作废 (一次性); 错码 / 过期 / 已用 / 用途不对一律 ok:false (调用方不区分原因)。
 *  hash 比较走常数时间 (secureEqual), 且逐张比完不提前返回 —— 不靠时间差泄露「前几位对了」或「命中的是第几张」。 */
export const redeemCode = (t: CodeTable, raw: unknown, now: number, purpose: CodePurpose = "web"): Redeem => {
  const table = live(t, now);
  const n = normalizeCode(raw);
  if (!n) return { ok: false, table };
  const h = hashCode(n.code);
  const hit = table.reduce<CodeBatch | undefined>((found, b) => {
    const eq = secureEqual(n.kind === "short" ? b.short : b.long, h);
    return !found && eq && purposeOf(b) === purpose ? b : found;
  }, undefined);
  return hit ? { ok: true, issuer: hit.issuer, table: table.filter((b) => b !== hit) } : { ok: false, table };
};

/** 全部未兑换的码作废 (全局限流触发): 返回受影响的签发人, 好给他们的单聊发告警。 */
export const voidAll = (t: CodeTable, now: number): { table: CodeTable; issuers: Issuer[] } =>
  ({ table: [], issuers: live(t, now).map((b) => b.issuer) });

// ── 三层限流 ────────────────────────────────────────────────────────────

export const LIMITS = { windowMs: 60_000, ipPerWindow: 5, globalPerWindow: 20, pauseMs: 60_000, issuePerHour: 10, hourMs: 3_600_000 } as const;

export interface AuthLimits {
  fails: ReadonlyArray<{ at: number; ip: string }>;
  /** 全局熔断: 此刻之前暂停兑换。 */
  pausedUntil: number;
  issues: ReadonlyArray<{ at: number; key: string }>;
}
export const EMPTY_LIMITS: AuthLimits = { fails: [], pausedUntil: 0, issues: [] };

export type Gate = { ok: true } | { ok: false; status: 429; reason: string; retryAfterMs: number };

/** 兑换前: 全局暂停中, 或这个 IP 本分钟已失败满额 → 429 (连正确的码也不理)。 */
export const judgeRedeem = (l: AuthLimits, ip: string, now: number): Gate => {
  if (now < l.pausedUntil) return { ok: false, status: 429, reason: "兑换暂停中, 稍后再试", retryAfterMs: l.pausedUntil - now };
  const mine = l.fails.filter((f) => f.ip === ip && now - f.at < LIMITS.windowMs);
  return mine.length >= LIMITS.ipPerWindow
    ? { ok: false, status: 429, reason: "失败次数过多, 稍后再试", retryAfterMs: Math.max(0, mine[0]!.at + LIMITS.windowMs - now) }
    : { ok: true };
};

/** 记一次兑换失败; 全局本分钟失败 > 20 → tripped (调用方作废全部未兑换的码并告警), 同时暂停兑换 60s。 */
export const recordFailure = (l: AuthLimits, ip: string, now: number): { limits: AuthLimits; tripped: boolean } => {
  const fails = [...l.fails.filter((f) => now - f.at < LIMITS.windowMs), { at: now, ip }];
  return fails.length > LIMITS.globalPerWindow
    ? { limits: { ...l, fails: [], pausedUntil: now + LIMITS.pauseMs }, tripped: true }
    : { limits: { ...l, fails }, tripped: false };
};

/** 签发: 每签发人每小时 ≤ 10 批。 */
export const judgeIssue = (l: AuthLimits, issuer: Issuer, now: number): Gate => {
  const mine = l.issues.filter((i) => i.key === issuerKey(issuer) && now - i.at < LIMITS.hourMs);
  return mine.length >= LIMITS.issuePerHour
    ? { ok: false, status: 429, reason: "签发过于频繁, 一小时后再试", retryAfterMs: mine[0]!.at + LIMITS.hourMs - now }
    : { ok: true };
};
export const recordIssue = (l: AuthLimits, issuer: Issuer, now: number): AuthLimits =>
  ({ ...l, issues: [...l.issues.filter((i) => now - i.at < LIMITS.hourMs), { at: now, key: issuerKey(issuer) }] });

// ── 会话 ────────────────────────────────────────────────────────────────

export interface WebSession extends Issuer { hash: string; issuedAt: number; expires: number; lastSeen: number }
export const sessionLive = (s: Pick<WebSession, "expires"> | undefined, now: number): boolean => !!s && s.expires > now;

/** 每会话每分钟 ≤ perMinute 条: stamps = 该会话近期的发话时刻。 */
export const judgeSessionRate = (stamps: readonly number[], now: number, perMinute: number): Gate => {
  const recent = stamps.filter((t) => now - t < LIMITS.windowMs);
  return recent.length >= perMinute
    ? { ok: false, status: 429, reason: `发话太快了 (每分钟最多 ${perMinute} 条)`, retryAfterMs: recent[0]! + LIMITS.windowMs - now }
    : { ok: true };
};

// ── §4.4 每次写入的重校验 ──────────────────────────────────────────────

export const MAX_TEXT = 8000;

export interface WriteReq {
  /** 会话的签发人 (已校验会话有效); 无会话由调用方先回 401。 */
  who: Issuer;
  room: string;
  text: string;
  /** 签发人所在实例的 allowFrom (全局 ∪ 实例, 即 allowFromOf)。 */
  selfAllow: readonly string[];
  /** 目标 room 所属实例的 allowFrom (绑定 IM room 用)。 */
  roomAllow: readonly string[];
  /** 此人以人作者身份在该 room 账本里出现过。 */
  appeared: boolean;
  /** 名册上有这个 wizard uid (web 1:1 room 用)。 */
  wizardKnown: (uid: string) => boolean;
  /** 该 room 是不是容器 (话题群 / 频道的虚地址): 本期不可写。 */
  isContainer: boolean;
  /** 随这句发出的图片附件数 (web 上传落 inbox 后传回的文件); 有附件时正文可以为空。 */
  files?: number;
}

export type WriteVerdict = { ok: true } | { ok: false; status: 400 | 403; reason: string; /** 签发人已不在 allowFrom: 调用方作废他的全部会话。 */ revoke?: true };

const inAllow = (allow: readonly string[], ps: readonly string[]): boolean => allow.includes("all") || ps.some((p) => allow.includes(p));

/** ⚑1 / ⚑2: 签发人本人的 principal 在其实例 allowFrom (或含 all)。签发前与每次写入都判它。 */
export const selfAllowed = (who: Issuer, selfAllow: readonly string[]): boolean => inAllow(selfAllow, [principalOfHuman(who.human)]);

/** 一个 room 对该人「发话」的口径准入 (不含正文校验): 给 /api/web/me 的 rooms 快照和 judgeWrite 共用。 */
export const judgeRoomWrite = (r: Omit<WriteReq, "text">): WriteVerdict => {
  if (!selfAllowed(r.who, r.selfAllow))
    return { ok: false, status: 403, reason: "你已不在放行名单里, 登录已作废", revoke: true };
  const web = parseWebRoom(r.room);
  if (web) {
    if (web.human !== r.who.human) return { ok: false, status: 403, reason: "这不是你的 web 对话" };
    return r.wizardKnown(web.wizardUid) ? { ok: true } : { ok: false, status: 403, reason: "对方 wizard 已不在名册" };
  }
  // dm: / adhoc: / me: 与容器本期不放行; 空 / 非绑定 id 同理
  if (!isBoundId(r.room) || r.room.startsWith("me:") || r.isContainer) return { ok: false, status: 403, reason: "这个 room 不接受 web 发话" };
  const thread = parseThreadRoomId(r.room);
  const principals = [r.room, ...(thread ? [channelBaseOf(thread.channel)] : []), principalOfHuman(r.who.human)];
  if (!inAllow(r.roomAllow, principals)) return { ok: false, status: 403, reason: "这个 room 不在放行名单里" };
  return r.appeared || r.room === dmRoomOfUser(r.who.human)
    ? { ok: true }
    : { ok: false, status: 403, reason: "你没在这个 room 里说过话, 不能代发进去" };
};

export const judgeWrite = (r: WriteReq): WriteVerdict => {
  const room = judgeRoomWrite(r);
  if (!room.ok) return room;
  const len = r.text.trim().length;
  return (len >= 1 || (r.files ?? 0) > 0) && r.text.length <= MAX_TEXT ? { ok: true } : { ok: false, status: 400, reason: `正文需 1..${MAX_TEXT} 字` };
};

// ── §4.5 传输安全门槛 / 来源 ───────────────────────────────────────────

const v4Of = (addr: string): number[] | undefined => {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(addr);
  return m ? m.slice(1).map(Number) : undefined;
};
export const isLoopback = (addr: string): boolean => {
  const v4 = v4Of(addr);
  return v4 ? v4[0] === 127 : addr === "::1";
};
/** tailscale: 100.64.0.0/10 与 fd7a:115c:a1e0::/48 (wireguard 已加密)。 */
export const isTailscale = (addr: string): boolean => {
  const v4 = v4Of(addr);
  return v4 ? v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127 : addr.toLowerCase().startsWith("fd7a:115c:a1e0:");
};

/** remote = 对端地址; undefined = 控制面 unix socket (本机进程, 视同 loopback)。 */
export const judgeTransport = (remote: string | undefined, allowPlainHttp: boolean): WriteVerdict =>
  remote === undefined || isLoopback(remote) || isTailscale(remote) || allowPlainHttp
    ? { ok: true }
    : { ok: false, status: 403, reason: "明文 HTTP 不受理写入 (见 transports.web.allowPlainHttp)" };

/** IPv6 → 所在 /64 (前 4 组, 补零展开后的 `a:b:c:d::/64`); IPv4 / v4-mapped / 非地址原样。一个 /64 在攻击者手里等于无数个 IP, 按地址限流等于没限。 */
export const ipKeyOf = (addr: string): string => {
  if (!addr.includes(":") || v4Of(addr)) return addr;
  const [head = "", tail] = addr.toLowerCase().split("::");
  const side = (x: string): string[] => (x ? x.split(":") : []);
  const h = side(head);
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - side(tail).length)).fill("0"), ...side(tail)];
  return groups.length === 8 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))
    ? groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64"
    : addr;
};

/** 限流用的来源 IP: 同机反代 (对端是 loopback) 时取 X-Forwarded-For 最后一项 (反代自己追加的那条), 否则就是对端; IPv6 按 /64 聚合 (ipKeyOf)。 */
export const clientIpOf = (remote: string | undefined, xff: string | undefined): string => {
  if (remote === undefined) return "local";
  const last = xff?.split(",").map((s) => s.trim()).filter(Boolean).pop();
  return ipKeyOf(isLoopback(remote) && last ? last : remote);
};

/** CSRF: 必带 `x-corps-web: 1` (WEB_CSRF_HEADER), 且 Origin (若有) 的 host 等于请求 Host。 */
export const judgeCsrf = (h: { webHeader?: string; origin?: string; host?: string }): WriteVerdict => {
  if (h.webHeader !== "1") return { ok: false, status: 403, reason: `缺 ${WEB_CSRF_HEADER} 头` };
  if (h.origin !== undefined) {
    const oh = (() => { try { return new URL(h.origin!).host; } catch { return undefined; } })();
    if (!oh || oh !== h.host) return { ok: false, status: 403, reason: "来源 (Origin) 与 Host 不符" };
  }
  return { ok: true };
};

/** 视图端口 (浏览器) 与控制面都挂的 web 路由 (单一来源; 与 shared/chat-http.ts 的 CHAT_ROUTE_KEYS 并列)。svr 不注册它们 (404 = 页面只读)。
 *  POST /web/code 是控制面专属 (guarded), 不在此列。 */
export const WEB_WRITE_ROUTES = [
  "GET /api/web/me", "GET /api/web/stewards", "POST /api/web/login", "POST /api/web/logout", "POST /api/web/say", "POST /api/web/open", "POST /api/web/room/rename",
  "POST /api/web/upload", "GET /api/web/media", "GET /api/web/seen", "POST /api/web/seen", "GET /api/web/list-prefs", "POST /api/web/list-prefs", "POST /api/web/card",
] as const;
