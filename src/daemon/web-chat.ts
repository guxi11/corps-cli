// chat (web 接入点) 的服务端 (契约 docs/design/web-transport.md §4 / §5): 码表 + 会话存储 + 五条页面路由 + 控制面签发。
// 判定全在 shared/web-auth.ts (纯); 这里只管状态 (码表 / 限流 / 会话住内存, 会话另落 <stateDir>/web/sessions.json 只存 hash)、
// HTTP 边界与落账。web 写入 = 一条 origin:"inbound" + via:"web" 的人话行, 经 hub.append (与 IM 人话同一扇 judge), 不经 InboundSink。
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join, sep } from "node:path";
import type { Logger } from "pino";
import { webCfgOf, type Config } from "../shared/config.js";
import { SYSTEM_HEAD, WEB_COOKIE, WEB_CSRF_HEADER } from "../shared/brand-ids.js";
import { isControlRequest, trustedPeerOf } from "../shared/web-forward.js";
import { allowFromOf } from "../shared/instance-policy.js";
import { expandHome } from "../shared/paths.js";
import { accountOfRoomId, isBoundId, transportOfRoomId } from "../shared/room-kind.js";
import { DAEMON, leaveOps, whoKey, type Draft, type FileRef, type RoomOp, type RoomState, type Verdict, type Who } from "../shared/room.js";
import { dmRoomOfUser } from "../shared/user-id.js";
import { viewScope } from "../shared/view-scope.js";
import {
  CODE_TTL_MS, EMPTY_LIMITS, addLinkBatch, clientIpOf, isLoopback, issueBatch, issuerKey, judgeCsrf, judgeIssue, judgeRedeem, judgeRoomWrite, judgeSessionRate, judgeTransport,
  judgeWrite, longCodeOf, recordFailure, recordIssue, redeemCode, selfAllowed, sessionLive, shortCodeOf, showShort, voidAll, issuerOfPrincipal,
  WEB_WRITE_ROUTES, type AuthLimits, type CodeTable, type Issuer, type WebSession, type WriteReq,
} from "../shared/web-auth.js";
import { isWebRoom, parseWebRoom, webRoomId } from "../shared/web-room.js";
import { leadingMe, leadingNamedSlash, ME_TAG } from "../shared/web-me.js";
import { checkMedia, inboxName, saveToInbox, sniffExt } from "./media.js";
import type { CardAction } from "../shared/transport.js";
import type { Handler } from "./http.js";
import type { RenameRoomResult } from "./room-rename.js";
import { applyPrefOp, emptyViewerPrefs, humanViewerKey, roleViewerKey, sanitizePrefsFile, type ListPrefsFile, type ViewerPrefs } from "../shared/list-prefs.js";

/** web 1:1 room 里不该有 monitor (人直接对 wizard 说, 无点名人话交 host): 把已入座的请出去。
 *  走 leaveOps —— monitor 名下人提的账转给 host (带一行 trigger 唤醒它), 不直写账本; 没有 monitor / 不是 web room = []。纯函数。 */
export const webMonitorEvictOps = (s: RoomState | undefined, at: number): RoomOp[] =>
  s && isWebRoom(s.id)
    ? [...s.members.values()].filter((m) => m.role === "monitor").flatMap((m) => leaveOps(s, m.who, DAEMON, at, "web 1:1 room 不设 monitor"))
    : [];

export const COOKIE = WEB_COOKIE;
const MAX_BODY = 64 * 1024;
/** 图片上传 body 上限 (base64 的 10MB 图片 ≈ 13.4MB 文本); 其余写路由仍 64KB。 */
const MAX_UPLOAD_BODY = 14 * 1024 * 1024;
/** open 新副本时等名册推到 svr 的上限: 本机回环推一次 ~几十 ms, 远端慢 / 挂了不该把「创建军团」卡住。 */
const FACTS_PUSH_WAIT_MS = 3000;
/** 等 p 落定 (成败都算) 或到 ms 为止; 计时器落定即清、不拖住进程退出。 */
const settleWithin = (p: Promise<unknown>, ms: number): Promise<void> => new Promise((done) => {
  const t = setTimeout(done, ms);
  t.unref?.();
  const fin = (): void => { clearTimeout(t); done(); };
  p.then(fin, fin);
});

export interface WizardRef { uid: string; name: string }

/** 「创建 chat」可选对象: 领主 (role=steward; 只列领主, 不列已有分身)。 */
export interface StewardGroup { id: string; name: string; workspace: string; description: string; /** 最后副本活跃时间 (ms; 0 = 没跑过)。 */ lastActiveAt?: number }
/** 为选中领主创建一份新副本的结果: 名字按 `<领主名>-<N>` 规则落定。 */
export type StewardCopy = { ok: true; uid: string; name: string; target: string } | { ok: false; status: number; reason: string };

export interface WebChatDeps {
  /** 活配置 (transports.web 与各实例 allowFrom 每次现读, 热生效)。 */
  cfg: () => Config;
  log: Logger;
  now?: () => number;
  /** 随机字节 (测试注入); 缺省 crypto.randomBytes。 */
  rand?: (n: number) => Uint8Array;
  // 账本
  state: (room: string) => RoomState | undefined;
  roomIds: () => string[];
  write: (room: string, ops: readonly RoomOp[]) => void;
  append: (room: string, d: Draft) => Verdict;
  // 名册 / 显示
  wizardByUid: (uid: string) => WizardRef | undefined;
  /** 名字 (带不带前导点都认) 或 uid → wizard。 */
  wizardByNameOrUid: (q: string) => WizardRef | undefined;
  nameOf: (human: string) => string;
  /** 这个 room 是不是容器 (话题群 / 频道虚地址): 本期不可写。 */
  isContainer: (room: string) => Promise<boolean>;
  /** 给签发人的单聊发一行 (熔断告警); 失败自己吞。 */
  notify: (issuer: Issuer, md: string) => void;
  /** 该人单聊的 chatlink (含 `?id=` 票据, 不含 fragment); 取不到 = undefined。 */
  linkOf: (issuer: Issuer) => string | undefined;
  /** 落行成功后 (非重复): 冷目标起会话等; 抛错被吞。 */
  afterWrite?: (room: string, row: Extract<Verdict, { ok: true }>["row"]) => void;
  /** 创建 chat 可选的领主 (缺省 = 空数组)。 */
  stewards?: () => StewardGroup[];
  /** 为选中领主创建一份新副本 (web「创建 chat」用); 缺省 = 不启用。 */
  createSteward?: (human: string, steward: string) => StewardCopy;
  /** 新副本建好后把名册现推给 svr (见 detail.ts pushFactsNow); open 回包前等它 (有上限)。缺省 = 不推 (daemon 自己的视图端口不需要)。 */
  pushFacts?: () => Promise<unknown>;
  /** `.me` 前缀路由: 拿到 (并幂等开出) 该人的 me-room 与 me 会话 target; 缺省 / 返回 undefined = 不启用分流。 */
  ensureMe?: (human: string) => { room: string; target: string; uid: string } | undefined;
  /** me 冷目标起会话 (与频道 meChannelSay 的 ensureSession 同一条路); 抛错被吞。 */
  wakeMe?: (target: string) => void;
  /** 人侧 room 改名 (统一入口): 系统身份写改名消息; 不建 dm / 不要求登录人是成员。缺省 = 路由不可用。 */
  renameRoom?: (room: string, rawName: string, by: Who) => RenameRoomResult;
  /** web 斜杠命令执行 (web 1:1 / 成员对话 / web 输入框所在 room): 返回 true = 已处理 (回执已落账本), false = 没有可执行目标。 */
  slash?: (o: { room: string; text: string; human: string; toUid?: string; named?: { own: boolean } }) => Promise<boolean>;
  /** web 卡片点击 (POST /api/web/card): 与 IM 点击同一入口 (审批 / ask / mirror 各自认 key); 缺省 = 点击路由不可用。 */
  onCardAction?: (a: CardAction) => Promise<void>;
}

export type IssueResult =
  | { ok: true; short: string; long: string; expiresAt: number; link?: string; host?: string }
  | { ok: false; status: number; reason: string };

export interface WebChat {
  /** 五条页面路由 (WEB_WRITE_ROUTES): daemon 控制面与视图口都挂。 */
  routes: Record<string, Handler>;
  /** 控制面 `POST /web/code {as?}` (调用方包 guarded)。 */
  codeRoute: Handler;
  /** 签发一批码 (IM `/chat` 与 `corps chat code` 共用); 前提 ⚑1: 本人 principal 在其实例 allowFrom。 */
  issue: (issuer: Issuer) => IssueResult;
  /** `/chat logout`: 作废该人全部会话, 返回条数。 */
  revokeAll: (issuer: Issuer) => number;
  /** boot 清扫: 全部已有 web room 里的 monitor 请出去 (旧版本 / 被误招的); 返回清了几个 room。 */
  sweepMonitors: () => number;
  /** 给「发给该人本人单聊」的链接签一张一次性登录码 (长码, 调用方挂 `#l=`); 总开关 / autoLoginLink 关了、该人不在 allowFrom = undefined。不占 `/chat` 的签发限额, 也不顶掉他手里的 `/chat` 码。 */
  mintLinkCode: (issuer: Issuer) => string | undefined;
  /** 这条请求的登录人 (rolepage 读路由用): 会话有效、总开关开着、本人还在 allowFrom 里才算; 否则 undefined。
   *  开发模式 (transports.web.devNoAuth) 的自动登录会话与 Cookie 会话同形, 下游不区分来源。 */
  viewerOf: (req: IncomingMessage) => Issuer | undefined;
  /** 控制面 `GET /web/who`: svr 把浏览器的 Cookie 转来问「这是谁」(svr 自己没有会话表)。 */
  whoRoute: Handler;
  /** 只给测试 / 诊断。 */
  sessionCount: () => number;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** 单聊回执: 短码 + (带码链接) + 页面地址 + 有效期。纯文本拼装, 给 `/chat` 与 CLI 共用。 */
export const renderReceipt = (r: { short: string; long: string; link?: string; host?: string; ttlMs: number; withLink: boolean }): string => [
  `🔑 chat 登录码: **${showShort(r.short)}**  (${Math.round(r.ttlMs / 60_000)} 分钟内有效, 只能用一次)`,
  ...(r.host ? [`页面地址应为 ${r.host} —— 不是这个地址就别输入。`] : []),
  ...(r.withLink && r.link ? [`点此直接登录: ${r.link}#c=${r.long}`] : []),
].join("\n");

const hostOfLink = (url: string | undefined): string | undefined => { try { return url ? new URL(url).host : undefined; } catch { return undefined; } };

const reply = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
};

/** 小请求体 (缺省 ≤64KB, 可放宽) 的 JSON; 超限 / 非法 = undefined。 */
const readJson = async (req: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown> | undefined> => {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) return undefined;
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch { return undefined; }
};

const cookieOf = (req: IncomingMessage): string | undefined => {
  const raw = String(req.headers.cookie ?? "");
  const hit = raw.split(";").map((p) => p.trim()).find((p) => p.startsWith(COOKIE + "="));
  return hit ? decodeURIComponent(hit.slice(COOKIE.length + 1)) : undefined;
};

const humanWho = (id: string): Who => ({ kind: "human", id });

/** 熔断告警对同一签发人的最小间隔 (10 分钟)。 */
const TRIP_ALERT_GAP_MS = 10 * 60_000;

export const createWebChat = (deps: WebChatDeps): WebChat => {
  const now = deps.now ?? Date.now;
  const rand = deps.rand ?? ((n: number) => randomBytes(n));
  const webCfg = () => webCfgOf(deps.cfg());
  const dir = join(expandHome(deps.cfg().daemon.stateDir), "web");
  const file = join(dir, "sessions.json");
  const inboxDir = () => expandHome(deps.cfg().wrc.mirror.inboxDir);
  /** 收件箱内的真实文件路径 (防目录穿越 / 符号链接外逃); 不在收件箱或不是普通文件 = undefined。 */
  const inboxFileOf = (p: string): string | undefined => {
    if (!p) return undefined;
    try {
      const root = realpathSync(inboxDir());
      const real = realpathSync(p);
      if (real === root || !real.startsWith(root + sep)) return undefined;
      return statSync(real).isFile() ? real : undefined;
    } catch { return undefined; }
  };
  /** 任意已存在普通文件的真实路径 (realpath 解析符号链接后再判 isFile; 目录 / 非常规文件 = undefined)。 */
  const realFileOf = (p: string): string | undefined => {
    if (!p) return undefined;
    try {
      const real = realpathSync(p);
      return statSync(real).isFile() ? real : undefined;
    } catch { return undefined; }
  };

  // ── 状态 (内存): 码表 / 限流 / 会话 / 发话时刻 ──
  let codes: CodeTable = [];
  let limits: AuthLimits = EMPTY_LIMITS;
  const sessions = new Map<string, WebSession>();
  const stamps = new Map<string, number[]>();
  const alertedAt = new Map<string, number>();

  const persist = (): void => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const tmp = `${file}.${process.pid}.tmp`;
      // 过期的会话落盘时就丢 (内存里也清): 否则只有 boot 和该 cookie 再次被用时才清
      for (const s of [...sessions.values()]) if (!sessionLive(s, now())) { sessions.delete(s.hash); stamps.delete(s.hash); }
      writeFileSync(tmp, JSON.stringify({ sessions: [...sessions.values()] }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (e) { deps.log.warn({ err: (e as Error).message, file }, "web: sessions.json 写失败 (会话只在内存里, reload 后需重登)"); }
  };
  const load = (): void => {
    try {
      if (!existsSync(file)) return;
      const j = JSON.parse(readFileSync(file, "utf8")) as { sessions?: WebSession[] };
      for (const s of j.sessions ?? []) if (s && typeof s.hash === "string" && typeof s.human === "string" && sessionLive(s, now())) sessions.set(s.hash, s);
    } catch (e) { deps.log.warn({ err: (e as Error).message, file }, "web: sessions.json 读失败, 当作没有会话"); }
  };
  load();

  const dropWhere = (pred: (s: WebSession) => boolean): number => {
    const gone = [...sessions.values()].filter(pred);
    gone.forEach((s) => { sessions.delete(s.hash); stamps.delete(s.hash); });
    if (gone.length) persist();
    return gone.length;
  };
  const revokeAll = (i: Issuer): number => dropWhere((s) => issuerKey(s) === issuerKey(i));

  const cookieSessionOf = (req: IncomingMessage): WebSession | undefined => {
    const c = cookieOf(req);
    const s = c ? sessions.get(sha(c)) : undefined;
    if (s && !sessionLive(s, now())) { dropWhere((x) => x.hash === s.hash); return undefined; }
    if (s && now() - s.lastSeen > 5 * 60_000) { sessions.set(s.hash, { ...s, lastSeen: now() }); persist(); }
    return s;
  };

  // ── 准入 ──
  const selfAllowOf = (i: Issuer): string[] => allowFromOf(deps.cfg(), i.transport, i.account);
  const principalAllowed = (i: Issuer): boolean => selfAllowed(i, selfAllowOf(i));
  // 契约 §4.4(b): 只认「此人在 IM 里亲口说过话」—— 以人作者身份落的 inbound 行, 且不是他自己从 web 发的 (via:"web") 也不是 .me 代他发的 (via:"me-proxy": 代发不是他亲口, 不能给他在这个 room 的 web 写权)。
  // **不认「是成员」**: host wizard 能 room_invite 任意 human 入座, 成员资格不是他在这个 IM 里出现过的证据。
  const appearedIn = (s: RoomState | undefined, human: string): boolean =>
    !!s && s.msgs.some((m) => m.author.kind === "human" && m.author.id === human && m.origin === "inbound" && m.via !== "web" && m.via !== "me-proxy");

  const reqFor = (i: Issuer, room: string, text: string, isContainer: boolean): WriteReq => {
    const web = isWebRoom(room);
    const st = deps.state(room);
    return {
      who: i, room, text, selfAllow: selfAllowOf(i), isContainer, appeared: appearedIn(st, i.human),
      roomAllow: web ? [] : allowFromOf(deps.cfg(), transportOfRoomId(room) ?? "wecom", accountOfRoomId(room)),
      wizardKnown: (uid) => !!deps.wizardByUid(uid),
    };
  };

  // ── 签发 ──
  const issue = (issuer: Issuer): IssueResult => {
    if (!webCfg().enabled) return { ok: false, status: 403, reason: "web 接入点已关闭 (transports.web.enabled)" };
    if (!principalAllowed(issuer)) return { ok: false, status: 403, reason: "你不在放行名单 (allowFrom) 里, 不能签发 web 登录码" };
    const t = now();
    const g = judgeIssue(limits, issuer, t);
    if (!g.ok) return { ok: false, status: g.status, reason: g.reason };
    const batch = { short: shortCodeOf(rand(10)), long: longCodeOf(rand(32)) };
    codes = issueBatch(codes, issuer, batch, t);
    limits = recordIssue(limits, issuer, t);
    const link = deps.linkOf(issuer);
    return { ok: true, ...batch, expiresAt: t + CODE_TTL_MS, ...(link ? { link } : {}), ...(hostOfLink(link) ? { host: hostOfLink(link) } : {}) };
  };

  const mintLinkCode = (issuer: Issuer): string | undefined => {
    if (!webCfg().enabled || !webCfg().autoLoginLink || !principalAllowed(issuer)) return undefined;
    const long = longCodeOf(rand(32));
    codes = addLinkBatch(codes, issuer, long, now());
    return long;
  };

  // ── 请求入口的公共闸 ──
  // 对端地址: 视图口 TCP 就是 socket 对端; 控制 socket 来的才信 svr 转发头里的真实客户端地址 (见 shared/web-forward.ts)。
  const header = (req: IncomingMessage, k: string): string | undefined => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : v; };
  const peerOf = (req: IncomingMessage): string | undefined => trustedPeerOf(isControlRequest(req), req.socket?.remoteAddress, (n) => header(req, n));
  const secureReq = (req: IncomingMessage): boolean =>
    !!(req.socket as { encrypted?: boolean } | undefined)?.encrypted || (isLoopback(peerOf(req) ?? "") && req.headers["x-forwarded-proto"] === "https");

  // ── 自动登录 (transports.web.devNoAuth): 认证层的一条规则 ─────────────────────────────
  // 开发期改 web/chat.js / chat.css 刷新浏览器就要看到真页面 —— 不用每次走 /chat 取登录码 / 带 Cookie / 带 ?id= 票据。
  // 规则只有一条: 没有有效 Cookie 会话的请求, 打开 devNoAuth 时以「缺省签发人」(全局 defaultChat 的人 —— 与 `corps chat code`
  // 缺省 --as 是同一个人; 须在本人实例 allowFrom 内, 与正常登录同一张准入表) 的普通会话对待, 不限来源 (含经 svr 转来的 10.x 地址)。
  // 合成会话与 Cookie 会话同形 (同一 WebSession / 限流键), 下游不区分来源; 不落 sessions.json, 可见范围仍按登录人的 view-scope 裁。
  // 免登录模式没有任何可被嗅探的凭证 —— 写路由的明文传输门槛因此等价 allowPlainHttp (见 blocked), CSRF / judgeRoomWrite 照旧。
  const defaultIssuer = (): Issuer | undefined => {
    const as = deps.cfg().defaultChat.trim();
    return as ? issuerOfPrincipal(as) : undefined;
  };
  const autoSession = (): WebSession | undefined => {
    const wc = webCfg();
    if (!wc.enabled || !wc.devNoAuth) return undefined;
    const i = defaultIssuer();
    if (!i || !principalAllowed(i)) return undefined;
    return { ...i, hash: sha("auto:" + issuerKey(i)), issuedAt: 0, expires: Number.MAX_SAFE_INTEGER, lastSeen: now() };
  };
  /** 登录会话: 有效 Cookie 会话优先, 没有 (或失效) 时按自动登录规则 (devNoAuth) 给出缺省签发人的会话。 */
  const sessionOf = (req: IncomingMessage): WebSession | undefined => cookieSessionOf(req) ?? autoSession();

  /** 写路由 (含 login) 的闸: 总开关 → 传输安全 (凭证只在明文里才怕嗅探: 自动登录模式没有凭证, 等价 allowPlainHttp) → CSRF。被拦 = 已回包, 返回 true。 */
  const blocked = (req: IncomingMessage, res: ServerResponse): boolean => {
    const wc = webCfg();
    if (!wc.enabled) { reply(res, 403, { ok: false, reason: "web 接入点已关闭 (transports.web.enabled)" }); return true; }
    const tv = judgeTransport(peerOf(req), wc.allowPlainHttp || wc.devNoAuth);
    if (!tv.ok) { reply(res, tv.status, { ok: false, reason: tv.reason }); return true; }
    const cv = judgeCsrf({ webHeader: header(req, WEB_CSRF_HEADER), origin: header(req, "origin"), host: header(req, "host") });
    if (!cv.ok) { reply(res, cv.status, { ok: false, reason: cv.reason }); return true; }
    return false;
  };
  const whoView = (s: Issuer) => ({ id: s.human, name: deps.nameOf(s.human), transport: s.transport, ...(s.account ? { account: s.account } : {}) });
  const needSession = (req: IncomingMessage, res: ServerResponse): WebSession | undefined => {
    const s = sessionOf(req);
    if (!s) reply(res, 401, { ok: false, reason: "未登录" });
    return s;
  };

  // ── web 1:1 room (daemon 以 DAEMON 身份开 + 入座, 幂等) ──
  const ensureWebRoom = (human: string, w: WizardRef): string => {
    const room = webRoomId(human, w.uid);
    const s = deps.state(room);
    const me: Who = { kind: "wizard", id: w.uid };
    const hu = humanWho(human);
    const evict = webMonitorEvictOps(s, now());
    if (evict.length) deps.write(room, evict);
    if (s && s.members.has(whoKey(me)) && s.members.has(whoKey(hu))) return room;
    const at = now();
    let ord = s?.nextOrd ?? 1;
    const ops: RoomOp[] = [];
    if (!s) ops.push({ op: "open", at, room, kind: "wecom-dm", by: DAEMON });
    if (!s?.members.has(whoKey(me))) ops.push({ op: "join", at, room, who: me, ord: ord++, via: "founder", by: DAEMON });
    if (!s?.members.has(whoKey(hu))) ops.push({ op: "join", at, room, who: hu, ord: ord++, via: "invite", by: DAEMON });
    if (ops.length) deps.write(room, ops);
    return room;
  };

  // ── 路由 ──
  const me: Handler = async (req, res) => {
    const s = sessionOf(req);
    if (!s) { reply(res, 200, { ok: false }); return; }
    const own = dmRoomOfUser(s.human);
    // 可写的绑定 room 快照 (只是 UX; 服务端写入时逐条重校验): 本人的单聊 + 他出现过的绑定 room, 过一遍 §4.4 的口径
    const rooms: string[] = [];
    for (const id of new Set([own, ...deps.roomIds()])) {
      if (!isBoundId(id) || isWebRoom(id) || id.startsWith("me:")) continue;
      if (id !== own && !appearedIn(deps.state(id), s.human)) continue;
      const v = judgeRoomWrite(reqFor(s, id, "", false));
      if (!v.ok && "revoke" in v && v.revoke) { revokeAll(s); reply(res, 200, { ok: false }); return; }
      if (v.ok) rooms.push(id);
    }
    reply(res, 200, { ok: true, who: whoView(s), rooms, anyAgent: true, perMinute: webCfg().perMinute });
  };

  const login: Handler = async (req, res) => {
    if (blocked(req, res)) return;
    const t = now();
    const ip = clientIpOf(peerOf(req), header(req, "x-forwarded-for"));
    const gate = judgeRedeem(limits, ip, t);
    if (!gate.ok) { reply(res, 429, { ok: false, reason: gate.reason }, { "retry-after": String(Math.ceil(gate.retryAfterMs / 1000)) }); return; }
    const body = await readJson(req);
    const red = redeemCode(codes, body?.code, t);
    codes = red.table;
    if (!red.ok || !principalAllowed(red.issuer)) {
      const f = recordFailure(limits, ip, t);
      limits = f.limits;
      if (f.tripped) {
        const v = voidAll(codes, t);
        codes = v.table;
        // 同一签发人 TRIP_ALERT_GAP_MS 内只告警一条: 熔断能被无凭据的人反复按下, 告警不能变成骚扰通道
        v.issuers.filter((i) => t - (alertedAt.get(issuerKey(i)) ?? -Infinity) >= TRIP_ALERT_GAP_MS).forEach((i) => {
          alertedAt.set(issuerKey(i), t);
          deps.notify(i, "⚠️ chat 登录码兑换失败过多, 已作废全部未使用的登录码。需要登录请重新发 /chat。");
        });
        deps.log.warn({ ip, voided: v.issuers.length }, "web: 兑换失败超全局上限, 暂停兑换并作废全部未兑换的码");
      }
      reply(res, 401, { ok: false, reason: "登录码无效或已过期" }); // 错码 / 过期 / 已用不区分
      return;
    }
    const cookie = Buffer.from(rand(32)).toString("base64url");
    const days = webCfg().sessionDays;
    sessions.set(sha(cookie), { ...red.issuer, hash: sha(cookie), issuedAt: t, expires: t + days * 86_400_000, lastSeen: t });
    persist();
    reply(res, 200, { ok: true, who: whoView(red.issuer) }, {
      "set-cookie": `${COOKIE}=${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${days * 86_400}${secureReq(req) ? "; Secure" : ""}`,
    });
  };

  const logout: Handler = async (req, res) => {
    if (blocked(req, res)) return;
    const c = cookieOf(req);
    if (c) dropWhere((s) => s.hash === sha(c));
    reply(res, 200, { ok: true }, { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureReq(req) ? "; Secure" : ""}` });
  };

  const say: Handler = async (req, res) => {
    if (blocked(req, res)) return;
    const s = needSession(req, res);
    if (!s) return;
    const b = await readJson(req);
    const room = typeof b?.room === "string" ? b.room : "";
    const text = typeof b?.text === "string" ? b.text : "";
    const nonce = typeof b?.nonce === "string" ? b.nonce : "";
    const re = typeof b?.re === "string" && b.re ? b.re : undefined;
    if (!b || !room || !nonce || nonce.length > 128) { reply(res, 400, { ok: false, reason: "需要 room / text / nonce" }); return; }
    // 随消息发出的图片附件: 只收 /api/web/upload 落进收件箱的图片 (路径必须在 inboxDir 内, 类型/大小按现有媒体规则复核)。
    const filesIn = Array.isArray(b?.files) ? (b.files as unknown[]).slice(0, 8).flatMap((x) => {
      if (!x || typeof x !== "object") return [];
      const o = x as { path?: unknown; name?: unknown };
      return typeof o.path === "string" ? [{ path: o.path, ...(typeof o.name === "string" ? { name: o.name } : {}) }] : [];
    }) : [];
    const fileRefs: FileRef[] = [];
    for (const f of filesIn) {
      const real = inboxFileOf(f.path);
      if (!real) { reply(res, 400, { ok: false, reason: "附件不在收件箱里 (先在输入框选图上传)" }); return; }
      const fallback = basename(real);
      const rawName = f.name?.trim() || fallback;
      const name = rawName.split(/[\/\\]/).pop()!.slice(0, 120) || fallback;
      const bad = checkMedia("image", name, statSync(real).size);
      if (bad) { reply(res, 400, { ok: false, reason: bad }); return; }
      fileRefs.push({ path: real, kind: "image", name });
    }
    // 可选收话人 (成员视图往非默认 room 说话时点名该成员, 让它被唤醒): 只认名册里的 wizard, 是不是本 room 成员由 judge 的 ⑤ 把关 (409), 写权判定不变
    const toQ = typeof b.to === "string" ? b.to.trim() : "";
    const toW = toQ ? deps.wizardByNameOrUid(toQ) : undefined;
    if (toQ && !toW) { reply(res, 404, { ok: false, reason: "名册里没有这个成员" }); return; }
    const container = !isWebRoom(room) && isBoundId(room) ? await deps.isContainer(room).catch(() => false) : false;
    const v = judgeWrite({ ...reqFor(s, room, text, container), files: fileRefs.length });
    if (!v.ok) {
      if (v.revoke) revokeAll(s);
      reply(res, v.status, { ok: false, reason: v.reason });
      return;
    }
    const rate = judgeSessionRate(stamps.get(s.hash) ?? [], now(), webCfg().perMinute);
    if (!rate.ok) { reply(res, 429, { ok: false, reason: rate.reason }, { "retry-after": String(Math.ceil(rate.retryAfterMs / 1000)) }); return; }
    // `.me` 前缀: 发到本人的 me-room (发生地 = 当前 room, 落在行 src 上); 当前 room 零行, 不带 to, re 忽略 (指向另一本账)。
    // 同 nonce 重投在 me-room 按 ext 去重。缺 ensureMe = 不启用分流, 照旧落当前 room。
    // `.name /cmd` (含 `.me /kill`): 斜杠命令作用于被点名的成员, 不进 me-room / 不落人话行; 走下面同一条 slash 通道。
    const ns = leadingNamedSlash(text);
    const nsWho = !ns ? undefined
      : ns.name === ME_TAG ? deps.ensureMe?.(s.human)
      : deps.wizardByNameOrUid(ns.name);
    if (ns && ns.name !== ME_TAG && !nsWho) { reply(res, 404, { ok: false, reason: "名册里没有这个成员" }); return; }
    const named = ns && nsWho ? { cmd: ns.cmd, uid: nsWho.uid, own: ns.name === ME_TAG } : undefined;
    const meDest = !named && leadingMe(text) ? deps.ensureMe?.(s.human) : undefined;
    if (meDest) {
      const verdict = deps.append(meDest.room, { author: humanWho(s.human), kind: "say", text: text.trim(), origin: "inbound", via: "web", ext: "web:" + nonce, src: room });
      if (!verdict.ok) { reply(res, verdict.status, { ok: false, reason: verdict.reason }); return; }
      stamps.set(s.hash, [...(stamps.get(s.hash) ?? []).filter((x) => now() - x < 60_000), now()]);
      if (!verdict.duplicate) { try { deps.wakeMe?.(meDest.target); } catch (e) { deps.log.warn({ err: (e as Error).message, target: meDest.target }, "web: wakeMe 失败 (不影响落行)"); } }
      reply(res, 200, { ok: true, id: verdict.row.id, me: true, room: meDest.room, ...(verdict.duplicate ? { duplicate: true } : {}) });
      return;
    }
    // web 1:1 room 由 daemon 开 + 入座 (幂等); 对方 wizard 名册上有 (judgeWrite 已验)
    const web = parseWebRoom(room);
    if (web) ensureWebRoom(s.human, deps.wizardByUid(web.wizardUid)!);
    const st = deps.state(room);
    if (!st) { reply(res, 404, { ok: false, reason: "room 不存在" }); return; }
    if (re && !st.byId.has(re)) { reply(res, 400, { ok: false, reason: "re 指向的消息不在这个 room" }); return; }
    // 斜杠命令: 不落人话行、不唤醒模型。daemon 自己执行的 / 透传 CLI 的都经 slash 回执落账本。
    const cmdText = named ? named.cmd : text.trim();
    if (named || cmdText.startsWith("/")) {
      let handled = false;
      if (deps.slash) {
        try { handled = await deps.slash({ room, text: cmdText, human: s.human, ...(named ? { toUid: named.uid, named: { own: named.own } } : toW ? { toUid: toW.uid } : {}) }); }
        catch (e) { deps.log.warn({ err: (e as Error).message, room }, "web: slash 执行失败"); }
      }
      if (!handled) {
        deps.append(room, { author: DAEMON, kind: "system", text: SYSTEM_HEAD + "这个房间还没有可执行斜杠命令的成员会话", origin: "daemon", sys: "web-slash" });
      }
      stamps.set(s.hash, [...(stamps.get(s.hash) ?? []).filter((x) => now() - x < 60_000), now()]);
      reply(res, 200, { ok: true, command: true });
      return;
    }
    stamps.set(s.hash, [...(stamps.get(s.hash) ?? []).filter((x) => now() - x < 60_000), now()]);
    // 图片附件: 正文里带 @<路径> (与 IM 人话同一通道, agent 能直接 Read), 账本行同时记 files (rolepage 显示缩略图)。
    const ledgerText = text.trim() + (fileRefs.length ? (text.trim() ? "\n" : "") + fileRefs.map((f) => "@" + f.path).join(" ") : "");
    // ext = 客户端 nonce (加前缀免得与 IM msgid 撞): judge 对 inbound 的同 ext 去重 → duplicate
    const verdict = deps.append(room, { author: humanWho(s.human), kind: "say", text: ledgerText, origin: "inbound", via: "web", ext: "web:" + nonce, ...(fileRefs.length ? { files: fileRefs } : {}), ...(toW ? { to: [{ kind: "wizard", id: toW.uid }] } : {}), ...(re ? { re: [re] } : {}) });
    if (!verdict.ok) { reply(res, verdict.status, { ok: false, reason: verdict.reason }); return; }
    if (!verdict.duplicate) { try { deps.afterWrite?.(room, verdict.row); } catch (e) { deps.log.warn({ err: (e as Error).message, room }, "web: afterWrite 失败 (不影响落行)"); } }
    // at / seq = 这一行的账本时刻与序号: 前端拿它当场改写侧栏 chatitem 的时间 / 排序 (不等下一拍 world)。
    reply(res, 200, { ok: true, id: verdict.row.id, at: verdict.row.at, seq: verdict.row.seq, ...(verdict.duplicate ? { duplicate: true } : {}) });
  };

  /** web 卡片点击: 只认自己的 web 1:1 room 里真实存在的 card op; 交给 onCardAction (审批 / ask / mirror 三路)。
   *  actor = 登录人的账本 human id, addr/handle 都带 room —— 处理器回话 / 改卡 (web 传输 updateCard) 不必再查。 */
  const cardClick: Handler = async (req, res) => {
    if (blocked(req, res)) return;
    const s = needSession(req, res);
    if (!s) return;
    const b = await readJson(req);
    const room = typeof b?.room === "string" ? b.room.trim() : "";
    const card = typeof b?.card === "string" ? b.card.trim() : "";
    const key = typeof b?.key === "string" ? b.key : "";
    if (!room || !card || !key || room.length > 512 || card.length > 512 || key.length > 512) { reply(res, 400, { ok: false, reason: "需要 room / card / key" }); return; }
    const web = parseWebRoom(room);
    if (!web || web.human !== s.human) { reply(res, 403, { ok: false, reason: "这不是你的 web 对话" }); return; }
    if (!selfAllowed(s, selfAllowOf(s))) { revokeAll(s); reply(res, 403, { ok: false, reason: "你已不在放行名单里, 登录已作废" }); return; }
    const st = deps.state(room);
    if (!st) { reply(res, 404, { ok: false, reason: "room 不存在" }); return; }
    if (!st.cards.has(card)) { reply(res, 404, { ok: false, reason: "卡片不存在" }); return; }
    if (!deps.onCardAction) { reply(res, 503, { ok: false, reason: "卡片点击不可用" }); return; }
    const selections = (Array.isArray(b?.selections) ? (b.selections as unknown[]).slice(0, 8) : []).flatMap((x) => {
      if (!x || typeof x !== "object") return [];
      const o = x as { question?: unknown; ids?: unknown };
      const question = typeof o.question === "string" ? o.question.slice(0, 64) : "";
      const ids = Array.isArray(o.ids) ? (o.ids as unknown[]).slice(0, 32).filter((v): v is string => typeof v === "string").map((v) => v.slice(0, 128)) : [];
      return [{ question, ids }];
    });
    const action: CardAction = {
      transport: "web", card, key, selections, actor: s.human, at: now(),
      addr: { kind: "direct", chat: room }, handle: { transport: "web", data: { room, card } },
    };
    try { await deps.onCardAction(action); }
    catch (e) { deps.log.warn({ err: (e as Error).message, room, card, key }, "web: 卡片点击处理失败"); reply(res, 500, { ok: false, reason: "卡片点击处理失败" }); return; }
    reply(res, 200, { ok: true });
  };

  /** 人侧 room 改名: 权限 = 有效会话 + 该 room 在登录人可见范围 (viewScope; 含 duty 链走过的嵌套子 room),
   *  不要成员资格 / join; 落 name op + 系统身份的「旧名 → 新名」消息, 不创建任何 dm / web 对话。 */
  const renameRoom: Handler = async (req, res) => {
    if (blocked(req, res)) return;
    const s = needSession(req, res);
    if (!s) return;
    if (!selfAllowed(s, selfAllowOf(s))) { revokeAll(s); reply(res, 403, { ok: false, reason: "你已不在放行名单里, 登录已作废" }); return; }
    if (!deps.renameRoom) { reply(res, 404, { ok: false, reason: "改名不可用" }); return; }
    const b = await readJson(req);
    const room = typeof b?.room === "string" ? b.room.trim() : "";
    const rawName = typeof b?.name === "string" ? b.name : "";
    if (!room) { reply(res, 400, { ok: false, reason: "需要 room / name" }); return; }
    const st = deps.state(room);
    if (!st) { reply(res, 404, { ok: false, reason: "room 不存在" }); return; }
    const states = deps.roomIds().map((id) => deps.state(id)).filter((x): x is NonNullable<typeof x> => !!x);
    const scope = viewScope(states, humanWho(s.human));
    if (!scope.rooms.has(room)) { reply(res, 403, { ok: false, reason: "这个 room 不在你的可见范围里" }); return; }
    const rate = judgeSessionRate(stamps.get(s.hash) ?? [], now(), webCfg().perMinute);
    if (!rate.ok) { reply(res, 429, { ok: false, reason: rate.reason }, { "retry-after": String(Math.ceil(rate.retryAfterMs / 1000)) }); return; }
    const r = deps.renameRoom(room, rawName, humanWho(s.human));
    if (!r.ok) { reply(res, r.status, { ok: false, reason: r.reason }); return; }
    stamps.set(s.hash, [...(stamps.get(s.hash) ?? []).filter((x) => now() - x < 60_000), now()]);
    reply(res, 200, { ok: true, room: r.room, name: r.name, ...(r.name ? {} : { cleared: true }), changed: r.changed, ...(r.messageId ? { messageId: r.messageId } : {}) });
  };

  const stewardsRoute: Handler = async (req, res) => {
    if (!webCfg().enabled) { reply(res, 403, { ok: false, reason: "web 接入点已关闭 (transports.web.enabled)" }); return; }
    const s = needSession(req, res);
    if (!s) return;
    const list = deps.stewards ? deps.stewards() : [];
    reply(res, 200, { ok: true, stewards: list });
  };

  // 对话列表的 per-viewer 偏好 (手工「已完成」/ pin 置顶): 落盘 <stateDir>/web/list-prefs.json (与 seen.json 同目录)。
  // 登录人写自己的 human:<id>; 未登录 role 视角只允许读写 role:<target> (不能碰 human:* 与别的 role)。
  const listPrefsRoutes = (() => {
    const prefsFile = join(dir, "list-prefs.json");
    let data: ListPrefsFile = (() => {
      try { return sanitizePrefsFile(JSON.parse(readFileSync(prefsFile, "utf8"))); } catch { return { viewers: {} }; }
    })();
    const persistPrefs = (): void => {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
        const tmp = `${prefsFile}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
        renameSync(tmp, prefsFile);
      } catch { /* 落盘失败不挡读 */ }
    };
    const prefsOf = (key: string): ViewerPrefs => data.viewers[key] ?? emptyViewerPrefs();
    const keyOfRead = (req: IncomingMessage, url: URL): string | undefined => {
      const s = sessionOf(req);
      if (s) return humanViewerKey(s.human);
      return roleViewerKey(url.searchParams.get("viewer"));
    };
    const get: Handler = (req, res) => {
      if (!webCfg().enabled) { reply(res, 403, { ok: false, reason: "web 接入点已关闭 (transports.web.enabled)" }); return; }
      const url = new URL(req.url ?? "/", "http://local");
      const key = keyOfRead(req, url);
      if (!key) { reply(res, 401, { ok: false, reason: "未登录" }); return; }
      reply(res, 200, { ok: true, prefs: prefsOf(key) });
    };
    const post: Handler = async (req, res) => {
      if (blocked(req, res)) return;
      const s = sessionOf(req);
      const b = await readJson(req);
      if (!b) { reply(res, 400, { ok: false, reason: "请求体不对" }); return; }
      let key: string;
      if (s) {
        key = humanViewerKey(s.human);
        // 登录态只能写自己的 human key; 带别的 viewer (尤其 role:*) 一律拒绝。
        if (b.viewer !== undefined) { reply(res, 400, { ok: false, reason: "登录态只写本人偏好" }); return; }
      } else {
        key = roleViewerKey(b.viewer) ?? "";
        if (!key) { reply(res, 401, { ok: false, reason: "未登录 (role 视角需要 viewer=role:<target>)" }); return; }
      }
      const r = applyPrefOp(prefsOf(key), b);
      if (!r.ok) { reply(res, r.status, { ok: false, reason: r.reason }); return; }
      if (r.changed) {
        if (Object.keys(r.prefs.done).length || Object.keys(r.prefs.pin).length) data.viewers[key] = r.prefs;
        else delete data.viewers[key];
        persistPrefs();
      }
      reply(res, 200, { ok: true, prefs: r.prefs });
    };
    return { get, post };
  })();

  // 查看者未读游标: 按登录人 (web viewer) 记每间 room 已看到哪条 seq, 落盘跨浏览器持久。
  // 红点口径统一为「查看者未读」: 不再用 wizard 成员的 member.seen (那只在唤醒投递时推进)。
  const seenRoutes = (() => {
    const seenFile = join(dir, "seen.json");
    let byHuman: Record<string, Record<string, number>> = (() => {
      try { const o = JSON.parse(readFileSync(seenFile, "utf8")) as unknown; return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, Record<string, number>>) : {}; } catch { return {}; }
    })();
    const persistSeen = (): void => {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
        const tmp = `${seenFile}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(byHuman), { mode: 0o600 });
        renameSync(tmp, seenFile);
      } catch { /* 落盘失败不挡读 */ }
    };
    const get: Handler = (req, res) => {
      if (!webCfg().enabled) { reply(res, 403, { ok: false, reason: "web 接入点已关闭 (transports.web.enabled)" }); return; }
      const s = needSession(req, res);
      if (!s) return;
      reply(res, 200, { ok: true, seen: byHuman[s.human] ?? {} });
    };
    const post: Handler = async (req, res) => {
      if (blocked(req, res)) return;
      const s = needSession(req, res);
      if (!s) return;
      const b = await readJson(req);
      const room = typeof b?.room === "string" ? b.room : "";
      const seqIn = typeof b?.seq === "number" && Number.isFinite(b.seq) ? Math.floor(b.seq) : NaN;
      if (!room || room.length > 512 || !Number.isFinite(seqIn) || seqIn < 0) { reply(res, 400, { ok: false, reason: "需要 room / seq" }); return; }
      const st = deps.state(room);
      if (!st) { reply(res, 404, { ok: false, reason: "room 不存在" }); return; }
      const seq = Math.min(seqIn, st.seq);
      const m = (byHuman[s.human] ??= {});
      if (seq > (m[room] ?? 0)) {
        m[room] = seq;
        const keys = Object.keys(m);
        if (keys.length > 500) keys.sort((a, c) => (m[a] ?? 0) - (m[c] ?? 0)).slice(0, keys.length - 500).forEach((k) => { delete m[k]; });
        persistSeen();
      }
      reply(res, 200, { ok: true, seen: { [room]: m[room] } });
    };
    return { get, post };
  })();

  /** 图片上传: 浏览器把选/粘的图片以 data URL (base64) POST 上来 → 按现有附件机制落进收件箱 → 回 FileRef 给 say。 */
  const upload: Handler = async (req, res) => {
    if (blocked(req, res)) return;
    const s = needSession(req, res);
    if (!s) return;
    const b = await readJson(req, MAX_UPLOAD_BODY);
    if (!b) { reply(res, 413, { ok: false, reason: "图片过大或请求格式不对 (图片 ≤10MB)" }); return; }
    const raw = typeof b.data === "string" ? b.data : "";
    const mm = /^data:[^;,]*;base64,(.*)$/is.exec(raw);
    const b64 = mm ? mm[1]! : raw;
    if (!b64) { reply(res, 400, { ok: false, reason: "缺少图片数据" }); return; }
    const buf = Buffer.from(b64, "base64");
    const ext = sniffExt(buf);
    if (ext !== ".png" && ext !== ".jpg" && ext !== ".gif") { reply(res, 400, { ok: false, reason: "只支持 png / jpg / gif 图片" }); return; }
    const orig = typeof b.name === "string" ? b.name : "";
    const stem = orig.replace(/\.[^./\\]*$/, "").split(/[\\/]/).pop()!.replace(/[^\p{L}\p{N}._ -]+/gu, "_").replace(/^\.+/, "").slice(0, 80) || "image";
    const name = stem + ext;
    const bad = checkMedia("image", name, buf.length);
    if (bad) { reply(res, 400, { ok: false, reason: bad }); return; }
    const rate = judgeSessionRate(stamps.get(s.hash) ?? [], now(), webCfg().perMinute);
    if (!rate.ok) { reply(res, 429, { ok: false, reason: rate.reason }, { "retry-after": String(Math.ceil(rate.retryAfterMs / 1000)) }); return; }
    const id = "web-" + now().toString(36) + "-" + Buffer.from(rand(6)).toString("hex");
    const saved = saveToInbox(inboxDir(), inboxName(id, 0, name), buf);
    if ("reason" in saved) { reply(res, 400, { ok: false, reason: saved.reason }); return; }
    stamps.set(s.hash, [...(stamps.get(s.hash) ?? []).filter((x) => now() - x < 60_000), now()]);
    const real = inboxFileOf(saved.path) ?? saved.path;
    reply(res, 200, { ok: true, file: { path: real, kind: "image", name } });
  };

  /** 图片读取 (rolepage 缩略图): 登录会话 + 被这位登录人看得到的某条账本行 files 引用的普通文件。
   *  收件箱内的附件照旧; 账本里引用过的真实路径 (如 send_file 落的 ~/.corps/shots/… 原路径) 同样放行 ——
   *  只认「账本行 files.path 或其 realpath 与该文件 realpath 精确相等」, 目录 / 符号链接外逃 / 未引用的路径一律 404。 */
  const media: Handler = (req, res) => {
    if (!webCfg().enabled) { reply(res, 403, { ok: false, reason: "web 接入点已关闭 (transports.web.enabled)" }); return; }
    const s = sessionOf(req);
    if (!s) { reply(res, 401, { ok: false, reason: "未登录" }); return; }
    const u = new URL(req.url ?? "/", "http://local");
    const asked = u.searchParams.get("path") ?? "";
    const real = realFileOf(asked);
    if (!real) { reply(res, 404, { ok: false, reason: "没有这个图片" }); return; }
    const sameFile = (fpath: string): boolean => fpath === real || fpath === asked || realFileOf(fpath) === real;
    // 可见性按 rolepage 同一套 viewScope (成员 room ∪ 观看者 duty 链走过的 room; 集合内整间可见) —— 与「你看得到的那一行」一致。
    const states = deps.roomIds().map((id) => deps.state(id)).filter((st): st is NonNullable<typeof st> => !!st);
    const scope = viewScope(states, humanWho(s.human));
    const ref = states.some((st) => scope.rooms.has(st.id) && st.msgs.some((m) => m.files?.some((f) => sameFile(f.path))));
    if (!ref) { reply(res, 404, { ok: false, reason: "没有这个图片" }); return; }
    const ct = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic" } as Record<string, string>)[extname(real).toLowerCase()] ?? "application/octet-stream";
    let buf: Buffer;
    try { buf = readFileSync(real); } catch { reply(res, 404, { ok: false, reason: "没有这个图片" }); return; }
    res.statusCode = 200;
    res.setHeader("content-type", ct);
    res.setHeader("content-length", String(buf.length));
    res.setHeader("cache-control", "private, max-age=300");
    res.end(buf);
  };

  const open: Handler = async (req, res) => {
    if (blocked(req, res)) return;
    const s = needSession(req, res);
    if (!s) return;
    const b = await readJson(req);
    const to = typeof b?.to === "string" ? b.to.trim() : "";
    const steward = typeof b?.steward === "string" ? b.steward.trim() : "";
    if (!to && !steward) { reply(res, 400, { ok: false, reason: "需要 to (wizard 名或 uid) 或 steward (领主 id 或名字)" }); return; }
    let w: WizardRef | undefined;
    // 新副本的注册 target: 前端拿它当视角 id 开组合视图 (uid: 形态的 role 对已注册副本取不到名片, 头上只剩占位名)。
    let target = "";
    if (to) {
      w = deps.wizardByNameOrUid(to);
      if (!w) { reply(res, 404, { ok: false, reason: "名册里没有这个成员" }); return; }
    } else {
      if (!deps.createSteward) { reply(res, 404, { ok: false, reason: "名册里没有这个领主" }); return; }
      // 先验放行名单再建副本: 会话已被移出 allowFrom 的不该留下一条新记录
      if (!selfAllowed(s, selfAllowOf(s))) {
        revokeAll(s);
        reply(res, 403, { ok: false, reason: "你已不在放行名单里, 登录已作废" });
        return;
      }
      const made = deps.createSteward(s.human, steward);
      if (!made.ok) { reply(res, made.status, { ok: false, reason: made.reason }); return; }
      w = { uid: made.uid, name: made.name };
      target = made.target;
    }
    const v = judgeRoomWrite({ ...reqFor(s, webRoomId(s.human, w.uid), "", false) });
    if (!v.ok) {
      if ("revoke" in v && v.revoke) revokeAll(s);
      reply(res, v.status, { ok: false, reason: v.reason });
      return;
    }
    const room = ensureWebRoom(s.human, w);
    // 新副本: 先让 svr 的名册有它再回包。open 本身经 svr 转发, 回包到浏览器时紧跟着的 /api/wizard?role=<新 target> 就认得出它 ——
    // 不然 svr 要等 daemon 下一次 30s 推送, 其间 pickRole 退回查看者本人, 右栏被带到登录人自己的页上。推不成 / 超时照常回包 (前端另有重取兜底)。
    if (target && deps.pushFacts) await settleWithin(deps.pushFacts(), FACTS_PUSH_WAIT_MS);
    reply(res, 200, { ok: true, room, ...(steward && !to ? { wizard: { uid: w.uid, name: w.name, target } } : {}) });
  };

  // ── 控制面: 签发 (guarded 由调用方包) ──
  const codeRoute: Handler = async (req, res) => {
    const b = await readJson(req);
    const as = typeof b?.as === "string" && b.as.trim() ? b.as.trim() : "";
    const issuer = as ? issuerOfPrincipal(as) : defaultIssuer();
    if (!issuer) {
      reply(res, 400, { ok: false, reason: as
        ? `--as 要人的 principal (user:<id> / feishu:ou_… / slack:U… / wecom@<名>:<id>), 收到 ${as}`
        : "没有缺省签发人 (全局 defaultChat 不是人的 principal): 请用 --as <principal>" });
      return;
    }
    const r = issue(issuer);
    if (!r.ok) { reply(res, r.status, { ok: false, reason: r.reason }); return; }
    const withLink = webCfg().linkCode;
    reply(res, 200, { ok: true, who: whoView(issuer), short: showShort(r.short), expiresAt: r.expiresAt, ...(r.host ? { host: r.host } : {}),
      ...(withLink && r.link ? { link: `${r.link}#c=${r.long}` } : {}),
      text: renderReceipt({ short: r.short, long: r.long, ...(r.link ? { link: r.link } : {}), ...(r.host ? { host: r.host } : {}), ttlMs: CODE_TTL_MS, withLink }) });
  };

  const viewerOf = (req: IncomingMessage): Issuer | undefined => {
    if (!webCfg().enabled) return undefined;
    const s = sessionOf(req);
    if (!s) return undefined;
    if (!principalAllowed(s)) { revokeAll(s); return undefined; }
    return { human: s.human, transport: s.transport, ...(s.account ? { account: s.account } : {}) };
  };
  const whoRoute: Handler = (req, res) => {
    const v = viewerOf(req);
    reply(res, 200, v ? { ok: true, who: { human: v.human, transport: v.transport, ...(v.account ? { account: v.account } : {}) } } : { ok: false });
  };

  const table: Record<string, Handler> = { "GET /api/web/me": me, "GET /api/web/stewards": stewardsRoute, "POST /api/web/login": login, "POST /api/web/logout": logout, "POST /api/web/say": say, "POST /api/web/open": open, "POST /api/web/room/rename": renameRoom, "POST /api/web/upload": upload, "GET /api/web/media": media, "GET /api/web/seen": seenRoutes.get, "POST /api/web/seen": seenRoutes.post, "GET /api/web/list-prefs": listPrefsRoutes.get, "POST /api/web/list-prefs": listPrefsRoutes.post, "POST /api/web/card": cardClick };
  return {
    routes: Object.fromEntries(WEB_WRITE_ROUTES.map((k) => [k, table[k]!])),
    codeRoute, issue, mintLinkCode, revokeAll, viewerOf, whoRoute, sessionCount: () => sessions.size,
    sweepMonitors: () => deps.roomIds().filter(isWebRoom).filter((id) => {
      const ops = webMonitorEvictOps(deps.state(id), now());
      if (ops.length) deps.write(id, ops);
      return ops.length > 0;
    }).length,
  };
};

/** IM `/chat` 的回执 (签发成功时): 与 `corps chat code` 同一段文字。 */
export const receiptFor = (r: Extract<IssueResult, { ok: true }>, withLink: boolean): string =>
  renderReceipt({ short: r.short, long: r.long, ...(r.link ? { link: r.link } : {}), ...(r.host ? { host: r.host } : {}), ttlMs: CODE_TTL_MS, withLink });

