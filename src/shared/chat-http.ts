// Rolepage routes, shared verbatim by the daemon and the standalone svr — both own a
// DetailStore, so both serve the same view off it. Room 历史另需一个 room 账本读者 (RoomReader):
// daemon 有, svr 没有该参数时 room 视图退化成「只有图与成员」。
//
//   GET /role             → static SPA shell (shared/chat-render)
//   GET /chat/app.css     → 视图样式 (高亮主题 + detail 共用样式 + web/chat.css)
//   GET /chat/app.js      → 视图脚本 (web/chat.js)
//   GET /chat/vendor.js   → markdown-it + highlight.js (随包分发, 不走 CDN)
//   GET /chat/diff.js     → diff2html (ui-base 包) —— 提交 diff 弹层第一次打开时才懒加载; /chat/diff.css 是它的样式
//   GET /chat/assets      → 前端资源 ETag 清单 (css/js), 页面轮询它自动热换样式 / 脚本变化时整页重载
//   GET /api/world        → 二部图: rooms + wizard/人 节点 + 家谱图层 + plans / 日程
//   GET /api/room         → 一个 room 的快照 + 历史分页 (before / limit; parts=main 只回气泡那一份, parts=side 只回右栏依赖图 + monitor 轮次)
//   GET /api/wizard       → 一个 wizard 的名片 + 与它相关的消息 (它说的 + 指向它的)
//   GET /api/steps        → 一轮的步骤时间线 (turn= 按轮 id; uid= 按成员取它此刻开着的那一轮, 取不到带 why) (结构化: 类别 / 工具 / 参数摘要 / 耗时 / 状态; 右栏「过程」模式画它, 正文仍走 /api/tool)
//   GET /api/tool         → 一次工具调用的展开正文 —— 过程框的第二级, 展开时才取 (data 纯数据; html 仅过渡期兜底)
//   GET /api/transcript   → 一个 wizard 的完整上下文历史 (整个会话 transcript 的连续时间线, 可翻页; sid= 选旧会话, at/i= 取一项全文)
//   GET /api/charter      → 一个 wizard 出生时被压进系统提示的宪章
//   GET /api/search       → ⌘K: 搜 room 名 / 成员 / 消息正文 (账本全量)
//   GET /api/duties       → duty 账 (前端只剩左栏对话列表读它的 tree): duty 分五列 (超时 / 开着 / 完成 / 取消·passed / 陈年), 带时间范围与当事人 / room / 频道过滤; tree=1 另给进展树 (按 for 串成的森林)
//   GET /api/me           → 「我」面板: 登录人自己的 me 画像 / 规则 / 影子对账 (shared/me-view.ts; 只给本人, 只 daemon 侧有读口)
//   GET /api/diff         → 一轮提交的 diff (turn= 轮; sha= 一个 commit, 不给 = 列出这一轮的提交): 以 git 为准 (shared/commit-diff.ts), 没接 git 读口 = available:false
//   GET /api/stats        → 统计视图: 按模型的用量 / 延迟 / tok/s / 并行数, win=6h/24h/7d/30d (shared/stats.ts, 读 <stateDir>/stats)
//
// 资源路由 (GET /role · /chat/app.*) 不校验任何东西 —— 它们是纯静态前端代码, 不含会话数据 (没登录时前端要靠它画登录框)。
//
// 数据路由 (其余全部 + /detail) 两道门, 缺一不可:
//   1. 登录: 请求必须带有效的 web 会话 (cookie, 登录码经 IM `/chat` / `corps chat code` 签发, daemon/web-chat.ts); 没有 = 401 {login:true}。
//      daemon 读自己的会话表, svr 经控制 socket 问 daemon (svr/view-auth.ts); 没配 access 的部署同样一律 401 —— 缺省是拒绝, 不是放行。
//   2. 票据: ?id= 只负责「定位」(落点 role / room 与来源 daemon), 不再是看全部的凭据; 缺或失效时落地到登录人自己的页面。
// 通过之后, 账本状态 / 过程记录 / 名册快照三份输入按登录人的可见 room 裁一次 (shared/view-scope.ts: 他所在的 room ∪ 他的 duty 链走过的 room, 整间可见;
// 范围外的 room、成员、轮次、工具详情、搜索命中都不存在), 下游路由只见得到裁过的。算不出范围 (没有账本读口) = 503, 不给。
import type { IncomingMessage, ServerResponse } from "node:http";
import { SYSTEM_AUTHOR } from "./brand-ids.js";
import { createHash } from "node:crypto";
import { brotliCompress, constants, gzip, gzipSync } from "node:zlib";
import type { URL } from "node:url";
import { baseOfKey } from "./session-label.js";
import { channelBaseOf } from "./topic-room.js";
import { isSingleChatRoom, memberLabel } from "./room-label.js";
import { isMark, isTurn, turnDone } from "./chat-view.js";
import { buildWorld, EMPTY_FACTS, withChatNameFallback, withData, type WorldFacts } from "./world.js";
import { factsDigest } from "./facts-stable.js";
import { scopeExtraInputs, scopeWakeInput } from "./monitor-scope.js";
import { legacyMeRooms } from "./me-legacy.js";
import { buildChannelFacts, buildRoomFact, buildRoomFacts, dutyFacts, monitorRounds, verdictFacts, type ChannelOf, type OneShotFact, lastSaidAt, memberNotes, roomCreatedAt, toRoomMsg, whoRef, wizardMessages, wokeRows, type MonitorRoundFact, type RoomFact, type RoomMsg } from "./room-view.js";
import { hasMonitor, roomHash, unnamedWizard, unreadCount, whoKey, type CardDetailWire, type MsgRow, type RenderNames, type RoomState, type Who } from "./room.js";
import { scopeFacts, scopeStates, viewScope, visibleTurnIds, type ViewScope } from "./view-scope.js";
import { channelOf, makeDirectory, roleInfo, roleStats, sessionsOf, spanKey, type SessionSpan } from "./role-view.js";
import { roomMembers } from "./group-members.js";
import { charterBrief, charterBriefs, charterView, charterViewOf, chartersForSessions } from "./charter-view.js";
import { renderToolBody, toolBodyData } from "./detail-render.js";
import { streamPage } from "./stream-page.js";
import { scrubNames } from "./display-names.js";
import { webShownTitle } from "./web-room.js";
import { cardRow, noteRow, wireMsg, withNotes, wizardStream } from "./role-render.js";
import { searchRooms } from "./room-search.js";
import { accessPointsOf, classifyRoom, kindShortOf, withRoomClass } from "./room-class.js";
import { laneDeps, type LaneDep } from "./lane-deps.js";
import { buildDutyBoard, loadCut, roomWorthLoading, whoOfRef, type BoardCard } from "./duty-board.js";
import { activeLine, activityLine, currentTurnByTarget, digestTurn, procWindowsOf, rowIdsIn, rowItems, segmentLine, stepsOf, windowItems, type ProcWindow } from "./turn-digest.js";
import { boardCardsOf, debtsOf, enrichBoard, enrichCards, lateOracle, msgDecorator, type TurnReader } from "./duty-enrich.js";
import { dutyGraphOf } from "./duty-graph.js";
import { foldWebPairs, mergedHistory } from "./web-pair.js";
import { STALE_MS } from "./duty-tree.js";
import { assetVersion, chatScript, chatStyles, chatVendor, diffScriptAsset, diffStylesAsset, renderChatPage } from "./chat-render.js";
import type { Asset } from "./web-assets.js";
import { redactedStore, redactTl } from "./redact.js";
import type { DetailRecord, DetailStore, MarkDetailRecord, TurnDetailRecord } from "./detail-store.js";
import type { SeenLog } from "./seen-log.js";
import { isParBucket, isWin, parBucketOk, type WinName } from "./stats.js";
import type { StatsReader } from "./stats-store.js";
import type { MeReader } from "./me-view.js";
import { itemAt, pageBefore, resolveSid, type ByteSource, type SessionPick } from "./transcript-view.js";
import { answerDiff, type CommitReader } from "./commit-diff.js";
import { homedir } from "node:os";

export type SimpleHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => void;

/** room 视图账本行上的 /new 断点 (服务端把 cut mark 配给「🌱 新会话已就绪」回执行): 前端在那一行下方画分界线 + 新会话宪章条。 */
export interface SessionCutWire {
  id: string;
  target: string;
  uid?: string;
  sessionId?: string;
  cut: string;
  at: number;
  charter?: { tokens: number; at: number };
}

/** room 账本的读口 (daemon/rooms.ts 的 RoomStore 满足它)。svr 没有: room 视图只剩快照。 */
export interface RoomReader {
  ids: () => string[];
  get: (id: string) => RoomState | undefined;
  /** 账本此刻能不能读。daemon 的 reader 在 boot 早期先挂上、room store 之后才开
   *  (与 worldFacts 同一取舍), 所以「挂上了」不等于「读得到」。 */
  ready?: () => boolean;
  /** 这份账本属于哪个来源的票据 (多 daemon 共 svr): 不给 = 谁的票据都用它 (daemon 自己 / 单 daemon 的 svr)。 */
  serves?: (src: string | undefined) => boolean;
  /** 已归档 room 的轻状态 (只够列表用; 契约 §1a)。get(id) 会先恢复它。svr 没有 = 列表里不出现归档的 room。 */
  archived?: () => RoomState[];
}

/** transcript 的盘上读口 (daemon 有; 独立 svr 没有 → /api/transcript 回 available:false, 前端写「此处不可用」)。 */
export interface TranscriptReader {
  ready?: () => boolean;
  serves?: (src: string | undefined) => boolean;
  /** target 的可选会话, 新 → 旧; 带最后写入时刻 / 大小 (转录已不在盘上 = 两项都缺)。 */
  sessions: (target: string) => Array<SessionPick & { at?: number; size?: number }>;
  open: (sid: string) => ByteSource | undefined;
}

export interface ChatRoutes {
  page: SimpleHandler;
  styles: SimpleHandler;
  script: SimpleHandler;
  vendor: SimpleHandler;
  /** 提交 diff 弹层的渲染库 (diff2html): 第一次开弹层才取, 与 vendor.js 同一套 ETag / br 缓存。 */
  diffScript: SimpleHandler;
  diffStyles: SimpleHandler;
  /** 前端资源版本清单 (`/chat/assets`): 页面轮询它自动热换 CSS / 发现 JS 变化整页重载。 */
  assets: SimpleHandler;
  world: SimpleHandler;
  room: SimpleHandler;
  wizard: SimpleHandler;
  steps: SimpleHandler;
  /** 一轮提交的 diff (git 为准): 交代卡的 commit chip / 过程块的「diff」入口。 */
  diff: SimpleHandler;
  tool: SimpleHandler;
  transcript: SimpleHandler;
  charter: SimpleHandler;
  search: SimpleHandler;
  duties: SimpleHandler;
  stats: SimpleHandler;
  /** 「我」面板: 登录人自己的 me 画像 / 规则 / 影子对账 (shared/me-view.ts)。只给本人, 只在 daemon 侧可读。 */
  me: SimpleHandler;
  /** `/detail?id=` 这种不走路由表的单条详情页的闸: 登录了、且这条记录在登录人的可见范围内才放行 (非 turn 的记录 = 工具 / 审批原文, 一律不给)。 */
  canView: (req: IncomingMessage, url: URL) => Promise<{ ok: true } | { ok: false; status: 401 | 403 | 404 | 503; error: string }>;
}

/** 注册表侧的事实 (wizard 身份 / 家谱 / plans / 日程 / room 快照) —— 只有 daemon 给得出。
 *  async 是因为活体状态要问 tmux; 独立 svr 用 daemon 推来的快照。
 *  实现方自己做节流: 这条路由会被前端定时轮询。 */
/** src = 票据的来源 daemon (多 daemon 共 svr 时只给它那一份快照); daemon 自己的 provider 不看它。 */
export type WorldFactsProvider = (src?: string) => Promise<WorldFacts> | WorldFacts;

const DEFAULT_LIMIT = 60;
/** rolepage 只看最近这么久: 更早的轮次、wizard 登记与家谱一律不进视图。
 *  room 历史不受它限 —— 那是账本, 该翻多久翻多久。 */
export const HORIZON_MS = 3 * 24 * 3600_000;

const lastTsOf = (r: DetailRecord): number => (r as { updatedAt?: number }).updatedAt ?? r.createdAt;

/** 记录侧的源头裁剪 —— 下游 (节点 / 过程框) 都只见得到这一份。 */
const recentRecords = (records: readonly DetailRecord[], cutoff: number): DetailRecord[] =>
  records.filter((r) => lastTsOf(r) >= cutoff);

/** 注册表侧的源头裁剪: 久未活动、也没有 room 的 wizard 连同它挂着的家谱一起退场。 */
const recentFacts = (f: WorldFacts, records: readonly DetailRecord[], now: number): WorldFacts => {
  const participants = new Set(records.filter(isTurn).map((r) => (r as { target?: string }).target).filter((t): t is string => !!t));
  const cutoff = now - HORIZON_MS;
  const byTarget = new Map(f.wizards.map((w) => [w.target, w] as const));
  const retained = new Set<string>();
  const pending = [...retained];
  while (pending.length) {
    const parent = byTarget.get(pending.pop()!)?.parent;
    if (parent && !retained.has(parent)) { retained.add(parent); pending.push(parent); }
  }
  // room 成员的身份不能因为最近没说话就被裁掉 —— 图上的成员线会悬空。
  const inRoom = new Set((f.rooms ?? []).flatMap((r) => r.members.filter((m) => m.who.kind === "wizard").map((m) => m.who.id)));
  return {
    ...f,
    wizards: f.wizards.filter((w) => retained.has(w.target) || participants.has(w.target) || w.busy || (!!w.uid && inRoom.has(w.uid)) || Math.max(w.lastActivity, w.bornAt ?? 0) >= cutoff),
    plans: f.plans,
  };
};

// 多 daemon 共 svr: 记录由转发它的 daemon 署名 (`src`), 票据只看同一来源的。没署名的 (daemon 本地
// store、旧 daemon 推来的) 不分区, 维持原来的合并视图 —— 这是兼容, 不是放宽。
const srcOf = (r: DetailRecord): string | undefined => (r as { src?: string }).src || undefined;
const sameSrc = (src: string | undefined) => (r: DetailRecord): boolean => !src || !srcOf(r) || srcOf(r) === src;
/** 这张票据 + 这个登录人看得见的那一条: 同来源, 且在登录人的可见范围内 (view 没挂 = 还在建视图的路上, 只比来源)。 */
const sees = (t: Ticket) => (r: DetailRecord): boolean => sameSrc(t.src)(r) && (!t.view || t.view.recordOk(r));
const ticketRecords = (records: readonly DetailRecord[], t: Ticket): DetailRecord[] => records.filter(sees(t));

/** 浏览器收 gzip 吗 (ServerResponse.req 就是这条请求)。远端 svr 的 room / world 回包 5~70KB, 资源 200KB+, 全文本, 压后 1/5 ~ 1/8。 */
const wantsGzip = (res: ServerResponse): boolean => /\bgzip\b/i.test(String(res.req?.headers["accept-encoding"] ?? ""));
/** 浏览器收 brotli 吗 (无头 chromium 经 http 直连实测也声明 br; 别的客户端 / 反代可能只给 gzip, 照旧回 gzip)。 */
const wantsBr = (res: ServerResponse): boolean => /\bbr\b/i.test(String(res.req?.headers["accept-encoding"] ?? ""));
const GZIP_MIN = 1024;
/** 静态资源 br 质量: 一个版本只压一次 (按 etag 缓存、线程池里跑), 质量 11 比 9 再小 ~8% 但慢 ~15 倍 (chat.js 1.2s vs 80ms), 压在后台不占请求, 取 11。
 *  动态回包 (/api/world) 每拍可能换内容, 用 5: 7ms 级, 仍比 gzip 小 ~20%。 */
const BR_STATIC_Q = 11;
const BR_DYNAMIC_Q = 5;
/** zlib.brotliCompress (libuv 线程池, 不占主线程)。 */
const brotli = (raw: Buffer, quality: number, cb: (err: Error | null, out: Buffer) => void): void =>
  brotliCompress(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }, cb);
const sendText = (res: ServerResponse, body: string | Buffer, gz?: () => Buffer): void => {
  const raw = typeof body === "string" ? Buffer.from(body) : body;
  if (raw.length >= GZIP_MIN && wantsGzip(res)) {
    const z = gz ? gz() : gzipSync(raw);
    res.setHeader("content-encoding", "gzip");
    res.setHeader("vary", "accept-encoding");
    res.end(z);
    return;
  }
  res.end(raw);
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  sendText(res, JSON.stringify(body));
};

/** 票据自带的默认落点: turn/mark 的 target, 聊天票据的 base (= 那个聊天的默认 wizard)。 */
const ticketTarget = (store: DetailStore, rec: DetailRecord): string => {
  const direct = (rec as { target?: string }).target;
  if (direct) return direct;
  const sid = (rec as { sessionId?: string }).sessionId;
  if (!sid) return "";
  return store.list().filter(sameSrc(srcOf(rec))).filter(isTurn).filter((r) => r.sessionId === sid && r.target)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.target ?? "";
};

/** src: 签发这张票据的 daemon (svr 上才有); 没有 = 不分来源。
 *  view: 这位登录人在这张票据来源上的可见范围 (withTicket 先验登录、再建它, 才把票据交给路由)。 */
interface Ticket { selfTarget: string; turn?: TurnDetailRecord; src?: string; view?: View }

const resolveTicket = (store: DetailStore, url: URL): Ticket | undefined => {
  const rec = store.get(url.searchParams.get("id") ?? "");
  const src = rec ? srcOf(rec) : undefined;
  return rec ? { selfTarget: ticketTarget(store, rec), turn: isTurn(rec) && rec.target ? rec : undefined, ...(src ? { src } : {}) } : undefined;
};

const NOT_FOUND = "未找到该会话 (链接可能已过期)";
const NEED_LOGIN = "需要先登录 (在 IM 单聊里发 /chat 获取登录码)";

/** 登录人: who = 账本里的人类作者 (web 会话的 human); all = 不裁剪 —— 生产路径从不设它 (没有 admin 全可见), 只给测试 / 将来的管理员口。 */
export interface Viewer { who: Who; all?: true }
/** 从请求认出登录人; 认不出 = undefined = 401。daemon 读自己的会话表, svr 问 daemon (src/svr/view-auth.ts)。 */
export type Authn = (req: IncomingMessage) => Promise<Viewer | undefined> | Viewer | undefined;
export interface ViewAccess { authn: Authn }

/** 一位登录人在一个来源上的可见范围 (shared/view-scope.ts 的结果 + 路由边界要用的口子)。 */
interface View {
  viewer: Viewer;
  all: boolean;
  /** 已裁剪的 room 状态 (all = 账本原样)。 */
  states: RoomState[];
  recordOk: (r: DetailRecord) => boolean;
  facts: (f: WorldFacts) => WorldFacts;
  /** 这个视角 (target / human:x / uid:x) 看不看得到。 */
  roleOk: (role: string) => boolean;
  /** 账本直读 (all) 还是只认裁剪后的 (它们按 id 取同一个 room 的两份)。 */
  stateOf: (id: string) => RoomState | undefined;
  /** 世界整包缓存的键: 不同登录人的同名视角不能互用。 */
  key: string;
}

/** `role=` (名字 / target key / human:x) > 票据自带的那个 wizard; 看不到的视角退回票据落点, 再退回登录人自己。 */
const pickRole = (dir: ReturnType<typeof makeDirectory>, ticket: Ticket, url: URL): string => {
  const ref = url.searchParams.get("role") ?? "";
  // 只在 room 里出现过、注册表已经没有的 wizard 用 uid:<uid> 当节点 id —— 不经过名录。
  const asked = ref.startsWith("uid:") ? ref : dir.resolve(ref);
  const ok = (r: string | undefined): r is string => !!r && (!ticket.view || ticket.view.roleOk(r));
  return ok(asked) ? asked : ok(ticket.selfTarget) ? ticket.selfTarget : ticket.view ? "human:" + ticket.view.viewer.who.id : ticket.selfTarget;
};
/** 想看的视角 (`role=` 解析后, 没给就是票据自带的那个) 没被采用 = pickRole 退回了别人。常见于名册还没追上的新成员
 *  (svr 的名册靠 daemon 推送): 回包标出来, 前端开页时据此稍后重取, 不把退回的视角当真。 */
const roleUnresolved = (dir: ReturnType<typeof makeDirectory>, ticket: Ticket, url: URL, picked: string): boolean => {
  const ref = url.searchParams.get("role") ?? "";
  const wanted = ref ? (ref.startsWith("uid:") ? ref : dir.resolve(ref) ?? ref) : ticket.selfTarget;
  return !!wanted && wanted !== picked;
};

// Infinity 过不了 JSON。runs 是服务端的时间窗, 前端只认 start/end/turns。
const wireSpan = (s: SessionSpan) => { const { runs: _runs, ...rest } = s; return { ...rest, key: spanKey(s), end: Number.isFinite(s.end) ? s.end : 0 }; };

// ── room 的名字 / 消息补轮次 ──────────────────────────────────────────
const namesOf = (f: WorldFacts): RenderNames => {
  const byUid = new Map(f.wizards.filter((w) => w.uid).map((w) => [w.uid!, w.name] as const));
  const roomOf = new Map((f.rooms ?? []).map((r) => [r.id, r] as const));
  const titleOf = new Map((f.rooms ?? []).map((r) => [r.id, webShownTitle(r.id, r.title)] as const));
  const labelOf = new Map((f.rooms ?? []).map((r) => [r.id, memberLabel(r.members.map((m) => m.name))] as const));
  return {
    nameOf: (w) => w.kind === "wizard" ? byUid.get(w.id) ?? f.names?.[w.id] ?? unnamedWizard(w.id)
      : w.kind === "human" ? f.humanNames?.["human:" + w.id] ?? f.names?.[w.id] ?? w.id
      : SYSTEM_AUTHOR,
    // host 起的名字 (title) 是显式别名; 单聊没起名用首条消息缩略 (firstAsk); 再回落聊天名 / 成员名 —— 只影响显示, 寻址仍只认 id。
    roomLabel: (room) => titleOf.get(room) || (() => {
      const r = roomOf.get(room);
      return r && isSingleChatRoom(r.id, r.kind) && r.firstAsk ? r.firstAsk : "";
    })() || f.chatNames[room] || labelOf.get(room) || room,
  };
};

/** 账本里 daemon 写的系统行正文带着成员的注册名 (`.me-feishu-ou_…`): 读侧按 facts.nameAliases 换成显示名 (注册名长的先换, 免得被它的前缀截胡)。 */
export const aliasScrub = (f: WorldFacts) => {
  const scrub = scrubNames(f.nameAliases);
  return <M extends { text: string }>(m: M): M => (m.text ? { ...m, text: scrub(m.text) } : m);
};

/** 提示行里的去处: 起过名 / 单聊首条消息 / 有聊天名就用名字; 没名字的 adhoc 用成员名 (与前端 roomTitle 同口径), 其余一个短代号。 */
const roomShortOf = (f: WorldFacts) => {
  const roomOf = new Map((f.rooms ?? []).map((r) => [r.id, r] as const));
  const titleOf = new Map((f.rooms ?? []).map((r) => [r.id, webShownTitle(r.id, r.title)] as const));
  return (room: string): string => {
    const fct = roomOf.get(room);
    const title = titleOf.get(room);
    if (title) return title;
    if (fct && isSingleChatRoom(fct.id, fct.kind) && fct.firstAsk) return fct.firstAsk;
    if (f.chatNames[room]) return f.chatNames[room];
    if (room.startsWith("adhoc:")) {
      const label = memberLabel((fct?.members ?? []).map((m) => m.name));
      if (label) return label;
    }
    const tail = room.replace(/^[a-z-]+:/, "").slice(-6);
    const c = classifyRoom(room);
    return kindShortOf(c.kind, c.transport) + (tail ? " …" + tail : "");
  };
};

const TURN_SLACK_MS = 30 * 60_000;
const TURN_AHEAD_MS = 2 * 60_000;
/** 一条 room 消息对应哪一轮 turn —— 只为了「点开看过程框」, 不参与任何语义判定:
 *  作者是 wizard, 取它在这一刻之前 (容许一点时钟偏差) 最近开的那一轮。 */
const turnLinker = (records: readonly DetailRecord[], f: WorldFacts) => {
  const byTarget = new Map<string, TurnDetailRecord[]>();
  for (const r of records.filter(isTurn)) {
    if (!r.target || r.agent) continue;
    byTarget.set(r.target, [...(byTarget.get(r.target) ?? []), r]);
  }
  for (const rs of byTarget.values()) rs.sort((a, b) => a.createdAt - b.createdAt);
  const uidTarget = new Map(f.wizards.filter((w) => w.uid).map((w) => [w.uid!, w.target] as const));
  // 注册表里已经没有的成员 (切换前 migrate 进来的那批) 只剩显示名 —— 按 target 的 tag 兜底,
  // 不然这些成员的「过程」框永远点不开。
  const byTag = new Map<string, string>();
  for (const r of records.filter(isTurn)) {
    const tag = r.target && !r.agent ? r.target.split("#")[1] : "";
    if (tag) byTag.set(tag, r.target!);
  }
  const targetOf = (uid: string): string => {
    const hit = uidTarget.get(uid);
    if (hit) return hit;
    const name = f.names?.[uid] ?? "";
    return name ? byTag.get(name) ?? "" : "";
  };
  // 先认回包: 写账本的工具 (chat_reply / chat_say / chat_ask …) 回包里带着新行的 id —— 哪一轮的
  // tool_result 第一次出现这个 id, 这一行就是那一轮写的。按时刻猜会被紧接着开的下一轮抢走。
  const byRow = new Map<string, TurnDetailRecord>();
  for (const rs of byTarget.values()) for (const r of rs) for (const it of r.items) {
    if (it.t !== "tool_result") continue;
    for (const id of rowIdsIn(it.body)) if (!byRow.has(id)) byRow.set(id, r);
  }
  const lastAtOrBefore = (rs: readonly TurnDetailRecord[], at: number): TurnDetailRecord | undefined => {
    let lo = 0, hi = rs.length - 1, hit: TurnDetailRecord | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rs[mid]!.createdAt <= at) { hit = rs[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    return hit;
  };
  return (m: RoomMsg): string | undefined => {
    if (m.author.kind !== "wizard") return undefined;
    const target = targetOf(m.author.id);
    const exact = byRow.get(m.id);
    if (exact && exact.target === target) return exact.id;
    const rs = byTarget.get(target);
    if (!rs?.length) return undefined;
    // 回包里认不出 (老记录 / 迁移行): 退回时刻 —— 先找这一刻之前开的那一轮, 没有才容许一点时钟偏差。
    const hit = lastAtOrBefore(rs, m.at) ?? lastAtOrBefore(rs, m.at + TURN_AHEAD_MS);
    return hit && m.at - hit.createdAt <= TURN_SLACK_MS ? hit.id : undefined;
  };
};


/** 账本的读侧索引: 按 id 找行、找 re 它的行, 以及切换时刻 (第一条非迁移行; 此后终句零语义)。 */
interface Ledger { lookup: (id: string) => MsgRow | undefined; repliesOf: (id: string) => MsgRow[]; roomFrom: number }
const ledgerIndex = (states: readonly RoomState[]): Ledger => {
  const replies = new Map<string, MsgRow[]>();
  let roomFrom = Infinity;
  for (const s of states) for (const m of s.msgs) {
    if (m.origin !== "migrate") roomFrom = Math.min(roomFrom, m.at);
    for (const id of m.re ?? []) replies.set(id, [...(replies.get(id) ?? []), m]);
  }
  return {
    lookup: (id) => states.reduce<MsgRow | undefined>((hit, s) => hit ?? s.byId.get(id), undefined),
    repliesOf: (id) => replies.get(id) ?? [],
    roomFrom,
  };
};

export const createChatRoutes = (rawStore: DetailStore, facts?: WorldFactsProvider, _seen?: SeenLog, rooms?: RoomReader, channelResolver?: ChannelOf, stats?: StatsReader, transcripts?: TranscriptReader, access?: ViewAccess, meReader?: MeReader, commits?: CommitReader): ChatRoutes => {
  // 出门唯一入口: 此后 store.get / list 读到的 turn 记录, 工具 input / result 都已脱敏 (副本, 原记录不动) ——
  // /api/steps · 过程摘要 · 实时「正在」· 客户端渲染都从这里读, 不会有一路漏过。
  const store = redactedStore(rawStore);
  // room 账本在手边 (daemon / 同机 svr) 就以账本为准重建 rooms —— 推送快照只补认表,
  // 不然 daemon 没重启时这里会一直是旧的一份 (比如人节点缺失)。
  const liveRooms = (t: Ticket): RoomReader | undefined =>
    (rooms && (!rooms.ready || rooms.ready()) && (!rooms.serves || rooms.serves(t.src)) ? rooms : undefined);
  // 没有 channel-posts 的进程 (独立 svr) 用快照里已有的指针 —— 端口/帖子的归属不会因重建而丢。
  const chFrom = (f: WorldFacts): ChannelOf => channelResolver ?? ((room) => {
    const r = (f.rooms ?? []).find((x) => x.id === room);
    if (!r) return undefined;
    if (r.channel) return { channel: r.channel.id, post: r.rootPost ?? "", ...(r.channel.host ? { host: r.channel.host } : {}) };
    // 频道 room 在快照里没有 channel 指针 (它本身就是频道): kind 直接说明它是频道 ——
    // 独立 svr 没有 channel-posts, 只看账本会把频道当成企微群 (图标/类型全错)。
    return r.kind === "channel" ? { channel: room.replace(/^chat:/, ""), post: "" } : undefined;
  });
  // 过程摘要: 一轮的 items 只追加, 以 (id, updatedAt) 为键缓存 —— 房 / 看板的轮询不为没变的轮重算。
  const dgCache = new Map<string, string>();
  const DG_CACHE_MAX = 4000;
  const digestOf = (turnId: string): string => {
    const r = store.get(turnId);
    if (!r || !isTurn(r)) return "";
    const key = `${r.id}:${r.updatedAt}`;
    const hit = dgCache.get(key);
    if (hit !== undefined) return hit;
    const line = activityLine(digestTurn(r.items));
    if (dgCache.size >= DG_CACHE_MAX) dgCache.clear();
    dgCache.set(key, line);
    return line;
  };
  // 一轮按消息切开的过程段 (chat detail 的独立过程块, 与消息解耦、按时刻插进消息流): 以 (id, updatedAt) 为键缓存。
  const winCache = new Map<string, ProcWindow[]>();
  const procWindows = (r: TurnDetailRecord): ProcWindow[] => {
    const key = `${r.id}:${r.updatedAt}`;
    const hit = winCache.get(key);
    if (hit) return hit;
    const ws = procWindowsOf(r.items);
    if (winCache.size >= DG_CACHE_MAX) winCache.clear();
    winCache.set(key, ws);
    return ws;
  };
  /** 看板 / 名片读 turn 的口子: 谁写的这一行、一轮的摘要、某 wizard 此刻在做什么 (它最近一轮的最后一次调用)。 */
  const turnReader = (records: readonly DetailRecord[], f: WorldFacts): TurnReader => {
    const link = turnLinker(records, f);
    const latest = currentTurnByTarget(records);
    const targetOf = new Map(f.wizards.filter((w) => w.uid).map((w) => [w.uid!, w.target] as const));
    return {
      turnOf: link, digestOf,
      liveOf: (uid) => {
        const r = latest.get(targetOf.get(uid) ?? "");
        // 只有这一轮还开着才算「正在」: 轮已收口 = 这条记录是旧账, 不能拿它的最后一次调用 / createdAt 当此刻在做的事 (曾显示「chat_reply · 已 56m」)。
        const line = r && activeLine(r.items, r.closed);
        return r && line ? { line, dg: digestOf(r.id), since: r.createdAt, turn: r.id } : undefined;
      },
    };
  };
  /** 账本原样的 room 状态 (未裁剪): 只给建视图用, 路由一律走 statesNow。 */
  const ledgerStates = (t: Ticket): RoomState[] => {
    const rs = liveRooms(t);
    return rs ? rs.ids().flatMap((id) => { try { const s = rs.get(id); return s ? [s] : []; } catch { return []; } }) : [];
  };
  const roomsNow = (f: WorldFacts, t: Ticket, states: readonly RoomState[]): WorldFacts => {
    const rs = liveRooms(t);
    if (!rs) return f;
    const live = new Set(states.map((s) => s.id));
    // 冷归档的 room 读不到行, 也就算不出可见范围: 裁剪过的视角不带它们。
    const archived = t.view && !t.view.all ? [] : (rs.archived?.() ?? []).filter((s) => !live.has(s.id));
    // 账本里存的 title / 预览带着成员的注册名 (web · z ↔ .me-feishu-ou_…): 与消息正文同一张别名表换成显示名。
    const scrub = scrubNames(f.nameAliases);
    const shown = (r: RoomFact): RoomFact => ({ ...r, title: webShownTitle(r.id, scrub(r.title)), ...(r.last ? { last: { ...r.last, preview: scrub(r.last.preview) } } : {}) });
    // 旧编码遗留的 me-room (有现役兄弟) 只在列表层折掉: 账本不动, 直接点名仍可读。
    const hidden = legacyMeRooms([...states, ...archived].map((s) => s.id));
    const visible = (s: RoomState): boolean => !hidden.has(s.id);
    return states.length ? { ...f, rooms: buildRoomFacts(states.filter(visible), namesOf(f), chFrom(f), archived.filter(visible)).map(shown) } : f;
  };
  /** provider 给的原始快照 (daemon: 带 TTL 的采集; svr: 推来的那份); 取不到 = 占位。 */
  const rawFacts = (t: Ticket): Promise<WorldFacts> => Promise.resolve(facts ? facts(t.src) : EMPTY_FACTS).catch(() => EMPTY_FACTS);
  /** 原始快照 → 这张票据看到的快照 (账本现读的 rooms 盖上去、按记录裁掉久未活动的); 不含登录人的裁剪。 */
  const deriveNow = (f: WorldFacts, t: Ticket, records: readonly DetailRecord[], states: readonly RoomState[]): WorldFacts =>
    withData(recentFacts(roomsNow(withChatNameFallback(f), t, states), records, Date.now()), records, Date.now());
  // derive 是 (快照, 记录, 账本状态, 来源, 带不带冷归档) 的纯函数, 外加 6h / 3 天这类慢时间窗: buildView 一次、每条路由的
  // deriveFacts 又各一次, 前端一拍并发好几条请求, 以前每条都把全部 room 的 RoomFact 重建一遍 (空闲 profile 里 web 请求最大的一块)。
  // 键 = worldSig (快照摘要 + 记录 + 各 room rev) —— 输入没变结果就不变; 再加 DERIVE_MEMO_AGE_MS 时龄上限兜住时间窗。
  // 结果是只读共享的 (同一份 raw 快照本来就跨请求共享, 下游不就地改)。
  const DERIVE_MEMO_AGE_MS = 10_000;
  const DERIVE_MEMO_MAX = 16;
  const deriveMemo = new Map<string, { at: number; f: WorldFacts }>();
  const derive = (f: WorldFacts, t: Ticket, records: readonly DetailRecord[], states: readonly RoomState[]): WorldFacts => {
    // roomsNow 的口径: 裁剪过的视角不带冷归档, 其余 (含建视图时尚无 view) 带。
    const withArchived = !(t.view && !t.view.all);
    const archived = withArchived ? liveRooms(t)?.archived?.().length ?? 0 : 0;
    const key = [t.src ?? "", withArchived ? "a" : "s", worldSig(f, records, states, archived)].join("\u0000");
    const now = Date.now();
    const hit = deriveMemo.get(key);
    if (hit && now - hit.at < DERIVE_MEMO_AGE_MS) return hit.f;
    const out = deriveNow(f, t, records, states);
    deriveMemo.delete(key);
    deriveMemo.set(key, { at: now, f: out });
    while (deriveMemo.size > DERIVE_MEMO_MAX) deriveMemo.delete(deriveMemo.keys().next().value!);
    return out;
  };
  /** 路由看到的快照 = derive(经裁剪的 room / 记录) 再按登录人裁名册。 */
  const deriveFacts = (f: WorldFacts, t: Ticket, records: readonly DetailRecord[] = listRecent(t)): WorldFacts =>
    t.view ? t.view.facts(derive(f, t, records, t.view.states)) : EMPTY_FACTS;
  const getFacts = (t: Ticket): Promise<WorldFacts> =>
    rawFacts(t).then((f) => deriveFacts(f, t)).catch(() => EMPTY_FACTS);
  const listRecent = (t: Ticket): DetailRecord[] => ticketRecords(recentRecords(store.list(), Date.now() - HORIZON_MS), t);
  const statesNow = (t: Ticket): RoomState[] => t.view?.states ?? [];

  // ── 登录人的可见范围 ─────────────────────────────────────────────────
  // 路由边界的唯一裁剪点: 账本状态 / 过程记录 / 名册快照三份输入在这里各裁一次, 下游路由只见得到裁过的 (它们的代码不分「谁在看」)。
  // 按 (登录人, 来源) 缓存, 输入签名 (快照 / 记录 / 各 room 的 op 数) 变了才重算。
  const viewMemo = new Map<string, { sig: string; view: View }>();
  const VIEW_MEMO_MAX = 32;
  // 可见范围只由账本决定 (viewScope 是 states × 登录人的纯函数): 快照每 5s 一变就让视图整个重建, 但 room 没动时范围不变 ——
  // 按 (登录人, 各 room 的 id+rev) 单独记住, 只在账本动过才重算 (它是 buildView 里最贵的一步, 要沿 re / for 走全部行)。
  const visibleMemo = new Map<string, { sig: string; scope: ViewScope }>();
  const scopeOf = (key: string, states: readonly RoomState[], who: Who): ViewScope => {
    const sig = roomsSig(states);
    const hit = visibleMemo.get(key);
    if (hit && hit.sig === sig) return hit.scope;
    const scope = viewScope(states, who);
    if (visibleMemo.size >= VIEW_MEMO_MAX) visibleMemo.delete(visibleMemo.keys().next().value!);
    visibleMemo.delete(key);
    visibleMemo.set(key, { sig, scope });
    return scope;
  };
  const buildView = async (t: Ticket, viewer: Viewer): Promise<View | undefined> => {
    const key = [viewer.who.kind, viewer.who.id, t.src ?? ""].join("\u0000");
    if (viewer.all) {
      const states = ledgerStates(t);
      const byId = new Map(states.map((s) => [s.id, s] as const));
      return { viewer, all: true, states, recordOk: () => true, facts: (f) => f, roleOk: () => true, stateOf: (id) => liveRooms(t)?.get(id) ?? byId.get(id), key };
    }
    // 没有账本 (svr 读不到 daemon 的 rooms 目录) 就算不出可见范围: 宁可什么都不给。
    if (!liveRooms(t)) return undefined;
    const states = ledgerStates(t);
    const records = ticketRecords(recentRecords(store.list(), Date.now() - HORIZON_MS), t);
    const raw = await rawFacts(t);
    const sig = worldSig(raw, records, states, 0);
    const hit = viewMemo.get(key);
    if (hit && hit.sig === sig) return hit.view;
    const f = derive(raw, t, records, states);
    const scope: ViewScope = scopeOf(key, states, viewer.who);
    const scoped = scopeStates(states, scope);
    const n = namesOf(f), link = turnLinker(records, f);
    const links = states.flatMap((s) => s.msgs.filter((m) => m.author.kind === "wizard").flatMap((m) => {
      const id = link(toRoomMsg(m, n));
      return id ? [[id, scope.rooms.has(s.id)] as const] : [];
    }));
    const turns = visibleTurnIds(links);
    const linkedTurns = new Set(links.map(([id]) => id));
    const turnTargets = new Set(records.filter(isTurn).filter((r) => turns.has(r.id) && r.target).map((r) => r.target!));
    const rooms = new Set(scoped.map((s) => s.id));
    const scopedF = scopeFacts(f, { scope, rooms, turnTargets });
    const targets = new Set(scopedF.wizards.map((w) => w.target));
    const byId = new Map(scoped.map((s) => [s.id, s] as const));
    // 轮次只认写进可见 room 的; 执行中的轮还没写出任何账本行时 (第一条 chat_reply / chat_say 之前) 不在 links 里 ——
    // 对可见的 wizard 放行它开着的记录: 成员视图的「正在」/ 实时过程块 / /api/steps?uid= 都靠当前轮才能看到正在跑什么。
    // 其余记录只留不带内容的票据与可见成员自己的 (宪章 / 断点 / 出身), 工具 / 审批 / 贴出一律不给。
    const recordOk = (r: DetailRecord): boolean =>
      isTurn(r) ? turns.has(r.id) || (!r.closed && !!r.target && targets.has(r.target) && !linkedTurns.has(r.id))
        : r.kind === "chat" || (["charter", "mark", "clone", "spawn"].includes(r.kind) && targets.has((r as { target?: string }).target ?? ""));
    const view: View = {
      viewer, all: false, states: scoped, recordOk, key,
      facts: (x) => scopeFacts(x, { scope, rooms, turnTargets }),
      roleOk: (role) => role.startsWith("human:") ? scope.who.has(whoKey({ kind: "human", id: role.slice(6) }))
        : role.startsWith("uid:") ? scope.who.has(whoKey({ kind: "wizard", id: role.slice(4) })) : targets.has(role),
      stateOf: (id) => byId.get(id),
    };
    if (viewMemo.size >= VIEW_MEMO_MAX) viewMemo.delete(viewMemo.keys().next().value!);
    viewMemo.delete(key);
    viewMemo.set(key, { sig, view });
    return view;
  };

  /** 「逾期」判决 (只认服务端, 口径 = daemon 催办 / 看板超时列): 对全体已载入的 room 建一次血缘索引, 按 room 取判决函数。
   *  阈值取 facts.overdueMin (svr 靠它与 daemon 对齐, 老快照缺省 60 / 120 —— 不带该字段的是老 daemon, 它的缺省仍是 60, 见 world.ts overdueMin); 处理人此刻在跑一轮 (busy 且没停在审批卡上) 不算逾期。 */
  const lateFor = (f: WorldFacts, now: number, states: readonly RoomState[]) => {
    const uids = new Set(f.wizards.flatMap((w) => (w.uid ? [w.uid] : [])));
    const live = new Map(f.wizards.flatMap((w) => (w.uid ? [[w.uid, !!w.busy && !w.parked] as const] : [])));
    // session log 的活动 (transcript 最新记录) 并入逾期计时: 还在跑的不算「没动静」。
    const active = new Map(f.wizards.flatMap((w) => (w.uid ? [[w.uid, w.lastActivity ?? 0] as const] : [])));
    return lateOracle(states, {
      now, thresholds: { remindMs: (f.overdueMin?.remind ?? 60) * 60_000, groupMs: (f.overdueMin?.group ?? 120) * 60_000 },
      known: (uid) => uids.has(uid) || !!f.names?.[uid], working: (uid) => live.get(uid) ?? false,
      sessionActivity: (uid) => active.get(uid) ?? 0,
    });
  };

  const page: SimpleHandler = (_req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    if (wantsBr(res)) warmAssets();
    res.end(renderChatPage());
  };

  // 前端资源版本清单: css/js 的 ETag (跟着文件 mtime / 内容哈希走)。页面每 2s 轮询它,
  // 变了就热替换 app.css 或整页 reload —— 改样式 / 脚本后开着的老页面不用手动刷新。
  const assets: SimpleHandler = (_req, res) => {
    json(res, 200, { ok: true, css: chatStyles().etag, js: chatScript().etag });
  };

  /** 每个资源版本 (etag) 一份打包: 原文 Buffer + gzip + br。gzip 第一次请求时同步压 (老行为); br 在线程池里后台压, 没压好之前先回 gzip, 压好后下一个请求起走 br。 */
  interface Packed { raw: Buffer; gz?: Buffer; br?: Buffer; brBusy?: boolean }
  const packedCache = new Map<string, Packed>();
  const packedOf = (a: Asset): Packed => {
    const hit = packedCache.get(a.etag);
    if (hit) return hit;
    if (packedCache.size > 16) packedCache.clear();
    const p: Packed = { raw: Buffer.from(a.body) };
    packedCache.set(a.etag, p);
    return p;
  };
  const warmBr = (p: Packed): void => {
    if (p.br || p.brBusy || p.raw.length < GZIP_MIN) return;
    p.brBusy = true;
    brotli(p.raw, BR_STATIC_Q, (err, out) => { p.brBusy = false; if (!err) p.br = out; });
  };
  /** 各份静态资源的 br 提前备好: 路由建好后 (进程起来 / svr 热载) 排一次, 之后壳 (/role) 每被请求一次再补 (改了文件版本就变)。
   *  不预备的话, 部署后第一个冷启动的浏览器资源请求会赶在 q11 压完之前, 回的是 gzip。 */
  const warmAssets = (): void => [chatStyles, chatScript, chatVendor, diffScriptAsset, diffStylesAsset].forEach((make) => warmBr(packedOf(make())));
  setTimeout(warmAssets, 0).unref();

  // 前端资源: ETag 跟着文件 mtime 走 —— 改一次 web/chat.js 浏览器就重新取一次。
  // 壳里的链接带 ?v=<版本>: v 与当前版本一致 = 这个 URL 的内容永远是这一份, 回 immutable 一年, 浏览器连条件请求都不发;
  // 没带 v (老页面) 或 v 已过期 (热换 / 壳比文件旧) = 照旧 no-cache + ETag/304, 过期的 v 绝不被 immutable 钉死 (否则旧 URL 会永远拿到旧内容)。
  const asset = (make: () => Asset): SimpleHandler => (req, res, url) => {
    const a = make();
    const v = url.searchParams.get("v");
    const pinned = v !== null && (v === assetVersion(a) || v === a.etag);
    res.setHeader("cache-control", pinned ? "public, max-age=31536000, immutable" : "no-cache");
    res.setHeader("etag", a.etag);
    res.setHeader("vary", "accept-encoding");
    if (req.headers["if-none-match"] === a.etag) { res.statusCode = 304; res.end(); return; }
    res.statusCode = 200;
    res.setHeader("content-type", a.type);
    const p = packedOf(a);
    if (p.raw.length >= GZIP_MIN && wantsBr(res) && p.br) { res.setHeader("content-encoding", "br"); res.end(p.br); return; }
    if (p.raw.length >= GZIP_MIN && wantsBr(res)) warmBr(p);
    if (p.raw.length >= GZIP_MIN && wantsGzip(res)) { p.gz ??= gzipSync(p.raw); res.setHeader("content-encoding", "gzip"); res.end(p.gz); return; }
    res.end(p.raw);
  };

  /** 数据路由的闸: 先验登录 (没有 = 401, 一律拒绝; 没配 access 的部署同样拒绝), 再验票据 (定位用 — 缺或失效时落地到登录人自己的页面:
   *  票据只定位不授权, 可见范围由登录人的 view-scope 裁), 再建这位登录人的可见范围, 最后才把票据交给路由。 */
  const withTicket = (handler: (t: Ticket, url: URL, res: ServerResponse) => void): SimpleHandler => (req, res, url) => {
    void (async () => {
      const viewer = access ? await Promise.resolve(access.authn(req)).catch(() => undefined) : undefined;
      if (!viewer) { json(res, 401, { ok: false, error: NEED_LOGIN, login: true }); return; }
      const ticket = resolveTicket(store, url) ?? { selfTarget: "" };
      await store.ready();   // 冷启动时脱敏分片算完再建视图 (之后各路由的同步 list 只剩命中记忆), 不在这条请求里同步跑满
      const view = await buildView(ticket, viewer);
      if (!view) { json(res, 503, { ok: false, error: "这个部署读不到 room 账本, 算不出你可见的范围 (只在 daemon 同机可读)" }); return; }
      handler({ ...ticket, view }, url, res);
    })().catch((e: unknown) => { if (!res.headersSent) json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) }); });
  };

  const roomOf = (url: URL): string => url.searchParams.get("room") ?? url.searchParams.get("id") ?? "";

  /** web 卡片内联展开的详情: 复用该卡在 detail store 里的 approval record (脱敏后的 toolInput), 只挂在 wire 上。
   *  审批记录本身不能走 /detail (canView 只放行 turn), 所以在卡片自己身上展开。 */
  const cardDetailClip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}\n…（共 ${s.length} 字，已截断）` : s);
  const cardDetailInput = (toolName: string, toolInput: unknown): string => {
    try {
      if (toolInput != null && typeof toolInput === "object" && !Array.isArray(toolInput)) {
        const o = toolInput as Record<string, unknown>;
        const rest = Object.fromEntries(Object.entries(o).filter(([k]) => k !== "command" && k !== "code"));
        const restText = Object.keys(rest).length ? JSON.stringify(rest, null, 2) : "";
        if (typeof o.command === "string") return restText ? `${o.command}\n\n参数:\n${restText}` : o.command;
        if (o.code !== undefined || toolName === "REPL") {
          const code = typeof o.code === "string" ? o.code : JSON.stringify(o.code, null, 2);
          return restText ? `${code}\n\n参数:\n${restText}` : code;
        }
      }
      return typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput, null, 2);
    } catch { return String(toolInput); }
  };
  const cardDetailOf = (id: string): CardDetailWire | undefined => {
    let rec: DetailRecord | undefined;
    try { rec = store.get(id); } catch { rec = undefined; }
    if (!rec || rec.kind !== "approval") return undefined;
    const input = cardDetailInput(rec.toolName, rec.toolInput);
    return {
      ...(rec.toolName ? { toolName: rec.toolName } : {}),
      ...(input ? { inputText: cardDetailClip(input, 8000) } : {}),
      ...(rec.cwd ? { cwd: rec.cwd } : {}),
      ...(rec.decision ? { decision: rec.decision } : {}),
      ...(rec.decidedBy ? { decidedBy: rec.decidedBy } : {}),
      ...(rec.decidedAt ? { decidedAt: rec.decidedAt } : {}),
      ...(rec.transcriptTail ? { transcriptTail: cardDetailClip(rec.transcriptTail, 4000) } : {}),
    };
  };

  /** 一个 room 的快照 + 历史分页。没有账本读者 (独立 svr) 时明确说没有, 不装作空。 */
  const room: SimpleHandler = withTicket((ticket, url, res) => {
    const id = roomOf(url);
    if (!id) { json(res, 400, { ok: false, error: "room required" }); return; }
    const ledger = liveRooms(ticket);
    if (!ledger) { json(res, 503, { ok: false, error: "这个部署没有 room 账本 (只在 daemon 侧可读)" }); return; }
    let s: RoomState | undefined;
    try { s = ticket.view!.stateOf(id); } catch (e) { json(res, 409, { ok: false, error: String(e) }); return; }
    if (!s) { json(res, 404, { ok: false, error: "没有这个 room: " + id }); return; }
    void getFacts(ticket).then((f) => {
      const now = Date.now();
      const n = namesOf(f);
      const raw = url.searchParams.get("limit");
      const limit = raw && Number.isFinite(Number(raw)) ? Number(raw) : DEFAULT_LIMIT;
      const parts = url.searchParams.get("parts");
      const fromRef = url.searchParams.get("from");
      const from = fromRef ? whoRef([s], fromRef, n) : undefined;
      // 一个对话一个 item: 并进这个两人对话的 web 1:1 (web-pair.ts) 的账本也读进来, 两边的行按时间合成一条线 (每行仍带自己的 room 与 id)。
      const webIds = Object.entries(foldWebPairs(f.rooms ?? []).into).filter(([, m]) => m === s.id).map(([w]) => w);
      const webs = webIds.flatMap((w) => { try { const x = ticket.view!.stateOf(w); return x ? [x] : []; } catch { return []; } });
      const all = [s, ...webs];
      const late = lateFor(f, now, statesNow(ticket));
      // 右栏 room 模式的依赖树: 与成员名片同一个 dutyGraphOf, 只是种子换成本 room (含并进来的 web 1:1) 的全部 duty, for / after 沿线补室外上下文。
      const graphPart = () => dutyGraphOf(statesNow(ticket), "", n, now, late, all.map((x) => x.id));
      // monitor 判断 detail (只读): 每轮输入 (人话 / 触发) 与判决 (判给谁 / 判不回应 / 未判) —— 账本事实 + monitor turn 的实际注入原文/额外读取。
      // wakeInput = monitor 这一轮 turn 的 userQuery 原文 (唤醒泵的完整未读窗口: 同批更早的消息 / 触发 / 更早提示),
      // extraInputs = 这一轮通过 room_read / read_channel / wizard_roster 读到的实际回包 (它看到但不在唤醒原文里的上下文)。
      // 本 room 没有自己的 monitor (频道共享 monitor 懒建时个别 topic room 可能未 join) 时, 回该频道共享 monitor 的记录 (带 roomLabel 出处)。
      const monitorPart = (): { monitorRounds: unknown[]; monitorShared?: true } => {
        const chOf = chFrom(f);
        const chRef = chOf(s.id);
        let rounds: MonitorRoundFact[] = monitorRounds(s, n);
        let monitorShared = false;
        let monStates: RoomState[] = hasMonitor(s) ? [s] : [];
        if (!rounds.length && !hasMonitor(s) && chRef) {
          monStates = statesNow(ticket).filter((x) => x.id !== s.id && chOf(x.id)?.channel === chRef.channel && hasMonitor(x));
          const seen = new Set<string>();
          const agg: MonitorRoundFact[] = [];
          for (const x of monStates) for (const rr of monitorRounds(x, n)) if (!seen.has(rr.id)) { seen.add(rr.id); agg.push(rr); }
          if (agg.length) { rounds = agg.sort((a, b) => a.at - b.at); monitorShared = true; }
        }
        if (!rounds.length) return { monitorRounds: rounds, ...(monitorShared ? { monitorShared: true } : {}) };
        type Extra = { tool: string; args?: string; text: string };
        type Rec = { wakeInput: string; extraInputs: Extra[]; turnId: string; oneshot?: OneShotFact; room?: string };
        const byRe = new Map<string, Rec>();
        const norm = (x: string): string => String(x || "").trim().replace(/^#/, "");
        const shortTool = (x: unknown): string => String(x || "").replace(/^.*__/, "");
        const readTools = new Set(["room_read", "read_channel", "wizard_roster"]);
        // monitor turn: target 是 #monitor (频道共享 / room perceptron) 的轮次; re 是全机唯一的账本消息 id, 按它精确配对。
        // 注意不能用 listRecent(ticket): 它对非全权查看者按 view.recordOk 裁掉了没写账本行的 monitor 轮 (它不在 turnTargets 里)。
        {
          for (const rec of recentRecords(store.list(), Date.now() - HORIZON_MS)) {
            if (!sameSrc(ticket.src)(rec)) continue;
            // 一次性判决 (oneshot) 没有 pane turn: 输入 = 喂给模型的 prompt, 输出 = 模型原文 (perceive 记录, 一句人话一条)。
            if (rec.kind === "perceive") {
              const re = norm(rec.re);
              if (re && !byRe.has(re)) byRe.set(re, {
                wakeInput: rec.input, extraInputs: [], turnId: rec.id, room: rec.room,
                oneshot: { outcome: rec.outcome, ms: rec.ms, ...(rec.output !== undefined ? { output: rec.output } : {}), ...(rec.why ? { why: rec.why } : {}), ...(rec.model ? { model: rec.model } : {}) },
              });
              continue;
            }
            if (!isTurn(rec) || !rec.target || !/#monitor(?:-\d+)?$/.test(rec.target)) continue;
            const results = new Map<string, string>();
            for (const it of rec.items ?? []) if (it.t === "tool_result") results.set(it.toolUseId, it.body);
            const activates: string[] = [];
            const extraInputs: Extra[] = [];
            for (const it of rec.items ?? []) {
              if (it.t !== "tool_use") continue;
              const tool = shortTool(it.toolName);
              if (tool === "room_activate") {
                const inp = it.toolInput as { re?: unknown } | null;
                const re = inp && typeof inp === "object" && typeof inp.re === "string" ? norm(inp.re) : "";
                if (re) activates.push(re);
              } else if (readTools.has(tool)) {
                const body = results.get(it.toolUseId);
                if (body === undefined) continue;
                let args = "";
                try { args = it.toolInput === undefined ? "" : JSON.stringify(it.toolInput); } catch { args = String(it.toolInput); }
                extraInputs.push({ tool, ...(args ? { args } : {}), text: body });
              }
            }
            if (!activates.length || !rec.userQuery) continue;
            const fact: Rec = { wakeInput: rec.userQuery, extraInputs, turnId: rec.id };
            for (const re of activates) if (!byRe.has(re)) byRe.set(re, fact);
          }
        }
        // 非全权查看者: 输入原文是 monitor 一轮的完整输入 (可含别的 room 的行), 只给落在其可见 room 里的部分; 判决本身 (rounds) 已按 view 裁过。
        const visible = ticket.view && !ticket.view.all ? new Set(ticket.view.states.map((x) => x.id)) : undefined;
        const enriched = rounds.map((rr) => {
          const rec = byRe.get(norm(rr.re || rr.id)) || byRe.get(norm(rr.id));
          if (!rec) return rr;
          // oneshot 的 prompt 只含它那一个 room 的内容: 那个 room 可见就整份给, 否则一个字都不给。
          if (rec.oneshot) return visible && !visible.has(rec.room ?? "") ? rr : { ...rr, wakeInput: rec.wakeInput, oneshot: rec.oneshot, turnId: rec.turnId };
          const wake = visible ? scopeWakeInput(rec.wakeInput, visible) : rec.wakeInput;
          const extras = visible ? scopeExtraInputs(rec.extraInputs, visible) : rec.extraInputs;
          return { ...rr, ...(wake ? { wakeInput: wake } : {}), ...(extras.length ? { extraInputs: extras } : {}), turnId: rec.turnId };
        });
        // 同一 room 里被后续判决轮的唤醒窗口顺带读过、但从没单独判决的早期人话行不是独立「轮」: 它已经如实出现在后续轮的 wakeInput 里, 不单列成永远 pending 的卡。
        const laterJudged = new Set<string>();
        const keep = new Array<boolean>(enriched.length).fill(true);
        for (let i = enriched.length - 1; i >= 0; i--) {
          const rr = enriched[i]!; const key = rr.room || s.id;
          if (rr.verdict) laterJudged.add(key);
          else if (laterJudged.has(key)) keep[i] = false;
        }
        const finalRounds = enriched.filter((_, i) => keep[i]);
        return { monitorRounds: finalRounds, ...(monitorShared ? { monitorShared: true } : {}) };
      };
      // parts=side: 只回右栏依赖图 + monitor 判决轮次 (两样最贵、气泡用不着); parts=main 反过来只回气泡那一份 —— 新前端先取 main 画气泡, 再补 side。
      // 不带 parts (已开着的旧页面) = 照旧一整包。
      if (parts === "side") { json(res, 200, { ok: true, at: now, parts: "side", graph: graphPart(), ...monitorPart() }); return; }
      const hist = mergedHistory(all, { ...(url.searchParams.get("before") ? { before: url.searchParams.get("before")! } : {}), limit, ...(from ? { from } : {}) }, n);
      const records = listRecent(ticket);
      const link = turnLinker(records, f);
      const deco = msgDecorator(all, n, late, statesNow(ticket))(digestOf);
      const fact0 = buildRoomFact(s, n, chFrom(f)), nameScrub = scrubNames(f.nameAliases);
      const fact = { ...fact0, title: webShownTitle(fact0.id, nameScrub(fact0.title)), ...(webs.length ? { merged: webs.map((x) => x.id) } : {}) };
      const said = lastSaidAt(s);
      const cutOfMsg = new Map<string, SessionCutWire>();
      {
        const uidOfTarget = new Map(f.wizards.filter((w) => w.uid).map((w) => [w.target, w.uid!] as const));
        const targetOfUid = new Map(f.wizards.filter((w) => w.uid).map((w) => [w.uid!, w.target] as const));
        const memberTargets = new Set<string>();
        for (const x of all) for (const m of x.members.values()) if (m.who.kind === "wizard") {
          const t = targetOfUid.get(m.who.id);
          if (t) memberTargets.add(t);
        }
        const marks = records.filter(isMark).filter((mk): mk is MarkDetailRecord => !!mk.target && memberTargets.has(mk.target)).slice().sort((a, b) => a.createdAt - b.createdAt);
        if (marks.length) {
          const rows = hist.msgs.filter((m) => m.kind === "system" && m.author.kind === "daemon" && m.text.startsWith("🌱 新会话已就绪")).slice().sort((a, b) => a.at - b.at);
          const used = new Set<string>();
          for (const row of rows) {
            let best: MarkDetailRecord | undefined, bestGap = Infinity;
            for (const mk of marks) {
              if (used.has(mk.id)) continue;
              const gap = row.at - mk.createdAt;
              // /new 先 markCut 再落回执: 允许极小的时钟/顺序偏差, 窗口内取最近的一条。
              if (gap < -2_000 || gap > 60_000) continue;
              const abs = Math.abs(gap);
              if (abs < bestGap) { bestGap = abs; best = mk; }
            }
            if (!best) continue;
            used.add(best.id);
            const target = best.target!;
            const brief = best.sessionId ? charterBrief(records, target, best.sessionId) : undefined;
            const uid = uidOfTarget.get(target);
            cutOfMsg.set(row.id, {
              id: best.id, target, ...(uid ? { uid } : {}),
              ...(best.sessionId ? { sessionId: best.sessionId } : {}), cut: best.cut, at: best.createdAt,
              ...(brief ? { charter: brief } : {}),
            });
          }
        }
      }
      const roomMsgs = hist.msgs.map(wireMsg(ledgerIndex(all).lookup, n.nameOf)).map(aliasScrub(f)).map((m) => deco({ ...m, ...(link(m) ? { turn: link(m)! } : {}) }))
        .map((m) => { const cut = cutOfMsg.get(m.id); return cut ? { ...m, sessionCut: cut } : m; });
      const procsOf = (ms: readonly (RoomMsg & { turn?: string })[]) => {
        const byTurn = new Map<string, string>();
        for (const m of ms) if (m.turn && m.author.kind === "wizard" && !byTurn.has(m.turn)) byTurn.set(m.turn, m.author.id);
        return [...byTurn].flatMap(([turn, who]) => {
          const r = store.get(turn);
          if (!r || !isTurn(r) || !sees(ticket)(r)) return [];
          const ws = procWindows(r);
          return ws.map((w, k) => ({ turn, who, at: w.from, ...(w.to !== undefined ? { to: w.to } : {}), line: w.line, ...(!r.closed && k === ws.length - 1 && w.to === undefined ? { live: true } : {}) }));
        });
      };
      json(res, 200, {
        ok: true, at: now,
        room: withRoomClass(fact),
        label: n.roomLabel(s.id),
        createdAt: roomCreatedAt(s),
        members: roomMembers(fact, f.wizards, f.classes ?? []).map((m) => {
          const at = said.get((m.kind === "wizard" ? "wizard:" : "human:") + m.id);
          return at ? { ...m, lastAt: at } : m;
        }),
        duties: all.flatMap((x) => dutyFacts(x, n, late(x))),
        // 线程底部「正在」指示 (IM 的「正在输入」): 本 room 里此刻有轮次在跑的 wizard 成员 + 它最近一次调用 + 这一轮开始于何时。
        live: ((rd) => roomMembers(fact, f.wizards, f.classes ?? []).flatMap((m) => {
          // 判据与成员栏的「工作中」同一个: 成员 busy。busy 但没有开着的轮 (轮刚开还没落记录 / 记录已收口) = 只说「正在处理」, 不带工具与时长, 不拿旧账凑数。
          const d = m.kind === "wizard" && m.busy ? (rd.liveOf(m.id) ?? { line: { tool: "", target: "", at: 0 }, since: 0, turn: undefined }) : undefined;
          return d ? [{ who: m.id, name: m.name, tool: d.line.tool, target: d.line.target, at: d.line.at, since: d.since, ...(d.turn ? { turn: d.turn } : {}) }] : [];
        }))(turnReader(listRecent(ticket), f)),
        // 感知判决 (perceive op): 非空判决全量给, 前端按 msg id 挂在人话行上 (成员读侧 room_read 不出)。
        verdicts: all.flatMap((x) => verdictFacts(x, n)),
        ...(parts === "main" ? { parts: "main" } : { graph: graphPart(), ...monitorPart() }),
        // /new 的账本回执行 (「🌱 新会话已就绪 · …」) 与 wizard 的 cut mark 对齐: mark 在 newSession 里写
        // (createdAt 略早于回执), 回执行本身不带 target/sessionId; 只取本 room wizard 成员 (含并进来的
        // web 1:1) 的 mark, 按时刻就近、一对一配给回执行; 前端在那一行下面画分界线 + 新会话宪章条。
        msgs: roomMsgs,
        // 这一页消息链上的轮的过程段 (who = 成员 uid): 前端只画当前 member 的, 按 at 插进消息流, 不挂在任何一颗气泡上。
        procs: procsOf(roomMsgs),
        // web 接入点的卡片 (账本 card op fold 出来; 同一对并进来的 web room 的卡也带上)。前端把它们按 at 插进消息流;
        // room = 卡自己的 room id (点击 / 改卡用它, 不是当前选中的主 room); detail = detail store 里的审批详情 (wire 上现查, 内联展开用)。
        cards: all.flatMap((x) => [...x.cards.values()].map((c) => {
          const detail = cardDetailOf(c.card.id);
          return { ...c.card, room: x.id, at: c.at, updatedAt: c.updatedAt, ...(detail ? { detail } : {}) };
        }))
          .sort((a, b) => a.at - b.at || (a.room < b.room ? -1 : a.room > b.room ? 1 : 0)),
        total: hist.total,
        ...(hist.earlier ? { earlier: hist.earlier } : {}),
      });
    });
  });

  /** 一个 wizard 的名片 + W-1 / W-2 消息 (跨 room 按时间合并)。 */
  const wizard: SimpleHandler = withTicket((ticket, url, res) => {
    void getFacts(ticket).then((f) => {
      const now = Date.now();
      const records = listRecent(ticket);
      const dir = makeDirectory(records, f);
      const role = pickRole(dir, ticket, url);
      if (!role) { json(res, 404, { ok: false, error: "不认识这个 role" }); return; }
      const n = namesOf(f);
      const fact = f.wizards.find((w) => w.target === role);
      const uid = fact?.uid ?? (role.startsWith("uid:") ? role.slice(4) : "");
      const spans = sessionsOf(records, role, now);
      const sid = url.searchParams.get("session");
      const span = !sid || sid === "all" ? undefined : spans.find((s) => spanKey(s) === sid);
      const raw = url.searchParams.get("limit");
      const limit = raw && Number.isFinite(Number(raw)) ? Number(raw) : DEFAULT_LIMIT;
      const states = statesNow(ticket);
      const late = lateFor(f, now, states);
      // 票据的落点 room (detail link 进来「选中该 role + 该群聊」): turn 票据 = 这一轮说话的那个聊天, 其余 = 票据 wizard 的 home 群。
      // 只在它是现存 room 时给; 该 role 是不是它的成员留给前端判 (换 role 时不一定是)。
      const landing = ticket.turn ? channelOf(ticket.turn) : baseOfKey(ticket.selfTarget);
      const landingRoom = landing && (states.some((s) => s.id === landing) || (f.rooms ?? []).some((r) => r.id === landing)) ? landing : "";
      const schedules = f.schedules.filter((x) => (x.owner || x.createdBy || x.target) === role);
      const card = {
        ok: true, at: now,
        role: roleInfo(role, dir, f, roleStats(records, role, now, span), now),
        uid: uid || "",
        ledger: !!liveRooms(ticket),
        sessions: spans.map(wireSpan),
        session: span ? spanKey(span) : "all",
        plans: [],
        // 日程栏与 main 同形: gate 去向 / 出错理由 / 执行目标 / 任务文件都要, 前端按老卡片渲染。
        schedules,
        stats: roleStats(records, role, now, span),
        charter: charterBrief(ticketRecords(store.list(), ticket), role),
        // 按会话归档的宪章摘要 (sessionId → 大小/时刻): 时间轴上每个 /new 分界线下的宪章栏按它出。
        charters: (() => {
          const all = ticketRecords(store.list(), ticket);
          const latestSid = spans.length ? spans[spans.length - 1]!.sessionId : "";
          return charterBriefs(all, role, latestSid);
        })(),
        ...(uid && states.length ? { debts: debtsOf(states, uid, n, late), graph: dutyGraphOf(states, uid, n, now, late) } : {}),
        // 此刻在做什么: 只给在跑的 (busy) —— 空闲的 wizard 没有「正在」。
        ...(uid && fact?.busy ? ((): { doing?: unknown } => { const d = turnReader(records, f).liveOf(uid); return d ? { doing: { ...d.line, dg: d.dg, since: d.since, ...(d.turn ? { turn: d.turn } : {}) } } : {}; })() : {}),
        ...(landingRoom ? { landingRoom } : {}),
        ...(roleUnresolved(dir, ticket, url, role) ? { unresolved: true } : {}),
      };
      // card=1: 只要名片 (room 视角下左上角仍是 role, 不必为它再算一遍消息与时间轴)。
      if (url.searchParams.get("card") === "1") { json(res, 200, card); return; }
      const lx = ledgerIndex(states);
      const scrub = aliasScrub(f), wireOne = wireMsg(lx.lookup, n.nameOf);
      const wire = <M extends RoomMsg>(m: M) => scrub(wireOne(m));
      const hist = uid && states.length
        ? wizardMessages(states, uid, { limit, ...(url.searchParams.get("before") ? { before: url.searchParams.get("before")! } : {}) }, n)
        : { msgs: [] as (RoomMsg & { roomLabel: string })[], total: 0 };
      const link = turnLinker(records, f);
      const deco = msgDecorator(states, n, late, states)(digestOf);
      const linked = <M extends RoomMsg>(m: M) => deco({ ...m, ...(link(m) ? { turn: link(m)! } : {}) });
      // 时间轴要的是视野 (HORIZON) 内的全部账本行, 不是分页那 60 条 —— 一轮的气泡就是它写进账本的行。
      const since = now - HORIZON_MS;
      const streamMsgs = uid && states.length
        ? wizardMessages(states, uid, { limit: 0 }, n).msgs.filter((m) => m.at >= since).map(wire).map(linked)
        : [];
      // 时间轴只回最近一页 (见 stream-page.ts); sbefore = 往前翻的游标, 带它时只回那一页的行, 名片 / 消息 / 名册一概不重复。
      // 注入头只有 #hash8 (上一条消息的房头): 时间轴要把块里的房间认回来, 按当前账本现建反查表;
      // 撞车的不进表 (认不出时退回块头里的显示名, 不猜)。
      const roomByHash = ((): ((h: string) => string | undefined) => {
        const byHash = new Map<string, string>();
        const dup = new Set<string>();
        for (const s of states) {
          const h = roomHash(s.id), prev = byHash.get(h);
          if (prev && prev !== s.id) dup.add(h); else byHash.set(h, s.id);
        }
        for (const h of dup) byHash.delete(h);
        return (h) => byHash.get(h);
      })();
      const sb = url.searchParams.get("sbefore"), sl = url.searchParams.get("slimit");
      const streamBase = withNotes(wizardStream(records, role, dir, now, {
        span,
        msgs: streamMsgs,
        // 唤醒它的那几行也要过 wire + deco: 否则时间轴里的「领到 duty 的消息」(人的派活/提问行)
        // 缺 duties/closed 标, 既没有状态徽章也没有跳到交付行的可点入口 (room 视图有, wizard 视图没有)。
        woke: uid ? wokeRows(states, uid, since, n).map(wire).map(linked) : [],
        roomLabel: n.roomLabel,
        roomByHash,
        chatLabel: roomShortOf(f),
        repliesOf: lx.repliesOf,
        lookup: lx.lookup,
        roomFrom: lx.roomFrom,
      }), uid ? states.flatMap((s) => memberNotes(s, n, uid).map((m) => noteRow(m, n.roomLabel(s.id)))) : []);
      // 该成员所在各 room 的 web 卡片 (card op) 也进时间线: 成员组合视图 / 成员视图靠 stream 渲染, 不再只有 room 视图可见。
      const cardRows = uid
        ? states.flatMap((s) =>
            [...s.members.values()].some((m) => m.who.kind === "wizard" && m.who.id === uid)
              ? [...s.cards.values()].map((c) => {
                  const detail = cardDetailOf(c.card.id);
                  return cardRow({ ...c.card, room: s.id, at: c.at, updatedAt: c.updatedAt, ...(detail ? { detail } : {}) }, n.roomLabel(s.id));
                })
              : [])
        : [];
      const streamAll = cardRows.length ? [...streamBase, ...cardRows].sort((a, b) => a.ts - b.ts) : streamBase;
      const page = streamPage(
        streamAll,
        { ...(sb !== null && Number.isFinite(Number(sb)) ? { before: Number(sb) } : {}), ...(sl !== null && Number.isFinite(Number(sl)) ? { limit: Number(sl) } : {}) },
      );
      if (sb !== null) { json(res, 200, { ok: true, at: now, stream: page.rows, ...(page.earlier !== undefined ? { streamEarlier: page.earlier } : {}) }); return; }
      json(res, 200, {
        ...card,
        // msgs=0: 前端 wizard 视图只画 stream, 这 60 条分页消息 (~80KB) 是白传; 缺省仍给, 老调用方 / 无 stream 的降级路径要用。
        ...(url.searchParams.get("msgs") === "0" ? {} : { msgs: hist.msgs.map(wire).map(linked) }),
        // 时间轴: 轮次为主线 (入 / 出 + 过程框), 账本行挂上去; 前端 wizard 视图按它画。
        stream: page.rows,
        ...(page.earlier !== undefined ? { streamEarlier: page.earlier } : {}),
        total: hist.total,
        ...(hist.earlier ? { earlier: hist.earlier } : {}),
        // rooms / names 不再随名片重复一份: 前端的名册与 room 表只认 /api/world (每次切视角省 ~75KB 原文)。
      });
    });
  });

  // ── /api/world 整包缓存 + 分段省略 ───────────────────────────────────
  // 载荷 ~1.4MB, 构建 + 序列化 + 压缩约 0.2s 主线程, 前端每 6s 轮询一次, 而绝大多数拍里变的只是几个节点的 lastTs / ctx。
  // 所以三层: ① 输入签名没变 (快照内容 / 记录 / 各 room 的 op 数) 就整包复用 (含压好的字节);
  // ② 前端带 `since=<上次的 etag>` 且内容没变, 只回 {unchanged:true};
  // ③ 内容变了, 前端再带 `have=rooms:<tag>,…` (手里各大块的标签), 没变的大块 (rooms / plans / names …) 不再重传,
  //    回包 `same:[…]` 点名「这几块沿用你手里的」。老前端不带 since / have → 照旧全量; 老服务端不认它们 → 前端收到的仍是全量。
  // etag / tag = 内容摘要 (不含 at), 与签名无关, 所以时间过期后重建出同样的内容照样判「没变」。
  /** 可省略的大块 (合起来占载荷九成以上); 其余字段小, 每次都带。 */
  const WORLD_BIG = ["rooms", "nodes", "plans", "uidTargets", "names"] as const;
  interface WorldMemo { sig: string; builtAt: number; etag: string; at: number; tags: Record<string, string>; parts: Record<string, string>; small: string; gz: Map<string, Buffer> }
  const worldMemo = new Map<string, WorldMemo>();
  /** (来源 × 视角) 条数上限: 每条 ~1.7MB (原文 + gzip), 看的人不会多。 */
  const WORLD_MEMO_MAX = 8;
  /** 世界里有随时间自己变的字段 (runningUntil / 「相关」6h 窗 / 3 天视界): 签名没变也最多复用这么久。 */
  const WORLD_MEMO_AGE_MS = 20_000;
  const digest8 = (parts: readonly string[]): string => parts.reduce((h, x) => h.update(x), createHash("md5")).digest("base64url").slice(0, 16);
  /** 各 room 的 (id, 已折 op 数) 摘要: 账本动过 (含不占 seq 的 seen / join / 改名 / 公告) 才变。 */
  const roomsSig = (states: readonly RoomState[]): string =>
    states.reduce((h, s) => h.update(s.id).update(String(s.rev ?? s.seq)).update(","), createHash("md5")).digest("base64url");
  /** 输入签名: 快照内容摘要 + 可见记录 (条数与更新时刻) + 每个 room 的 (id, 已折 op 数) + 归档数。
   *  room 用 rev 而不是 seq: seen / join / 改名 / 公告都不占 seq, 却会改 unread 与成员。 */
  const worldSig = (raw: WorldFacts, records: readonly DetailRecord[], states: readonly RoomState[], archived: number): string => {
    const recs = records.reduce((h, r) => Math.imul(h ^ (lastTsOf(r) % 0x7fffffff), 16777619) | 0, records.length);
    return [factsDigest(raw), recs, states.length, archived, roomsSig(states)].join(":");
  };
  /** 裁过的快照 + 名录, 按 (来源 × 登录人视角) 缓存: memo 键要先解析出 self, 不能为此每次重算 deriveFacts。
   *  失效口径与 worldMemo 相同 (签名 + 时龄)。 */
  interface ScopeMemo { sig: string; builtAt: number; f: WorldFacts; dir: ReturnType<typeof makeDirectory> }
  const scopeMemo = new Map<string, ScopeMemo>();
  const viewFactsOf = (scope: string, raw: WorldFacts, ticket: Ticket, records: readonly DetailRecord[], sig: string, now: number): ScopeMemo => {
    const hit = scopeMemo.get(scope);
    if (hit && hit.sig === sig && now - hit.builtAt < WORLD_MEMO_AGE_MS) return hit;
    const f = ((): WorldFacts => { try { return deriveFacts(raw, ticket, records); } catch { return EMPTY_FACTS; } })();
    const fresh = { sig, builtAt: now, f, dir: makeDirectory(records, f) };
    scopeMemo.delete(scope);
    scopeMemo.set(scope, fresh);
    for (const k of [...scopeMemo.keys()].slice(0, Math.max(0, scopeMemo.size - WORLD_MEMO_MAX))) scopeMemo.delete(k);
    return fresh;
  };
  /** 构建响应, 按块序列化 (大块各一段 JSON, 其余合成 small), 并给每块一个内容标签。 */
  const buildWorldMemo = (f: WorldFacts, self: string, records: readonly DetailRecord[], states: readonly RoomState[], sig: string, now: number): WorldMemo => {
    const { at, ...w } = buildWorld(records, f, { base: baseOfKey(self), self }, Date.now());
    // 未读 = 当前查看的 role 在每个 room 里游标之后别人说的行数 (room 账本的 member.seen); 只有 wizard 有游标。
    const uid = f.wizards.find((x) => x.target === self)?.uid ?? (self.startsWith("uid:") ? self.slice(4) : "");
    const byRoom = new Map(states.map((s) => [s.id, s] as const));
    // 一个对话一个 item: 同一对 (人, 成员) 的 web 1:1 并进它们已有的两人对话 (读侧, 账本不动); 未读 = 两边相加。
    const pair = foldWebPairs(w.rooms);
    const unreadIn = (id: string): number => { const s = uid ? byRoom.get(id) : undefined; return s ? unreadCount(s, { kind: "wizard", id: uid }) : 0; };
    // 每个 wizard 成员各自在这个 room 的未读数 (同一口径): 聊天列表每一行按自己的成员/领主取, 不必先点开 (切视角) 才看得到。
    const unreadByIn = (id: string): Record<string, number> => {
      const s = byRoom.get(id);
      if (!s) return {};
      const out: Record<string, number> = {};
      for (const m of s.members.values()) {
        if (m.who.kind !== "wizard") continue;
        const n = unreadCount(s, m.who);
        if (n > 0) out[m.who.id] = n;
      }
      return out;
    };
    const unreadByOf = (r: RoomFact): Record<string, number> => [r.id, ...(r.merged ?? [])].reduce((acc, id) => {
      const m = unreadByIn(id);
      for (const k of Object.keys(m)) acc[k] = (acc[k] ?? 0) + m[k]!;
      return acc;
    }, {} as Record<string, number>);
    const withUnread = (r: RoomFact) => ({ ...withRoomClass(r), access: accessPointsOf(r), unread: [r.id, ...(r.merged ?? [])].reduce((n, id) => n + unreadIn(id), 0), unreadBy: unreadByOf(r) });
    const body: Record<string, unknown> = {
      ...w, rooms: pair.rooms.map(withUnread), webMerged: pair.into, plans: [],
      // 频道 (不是 room): 一组 topic room + host 身份, 前端图上画框用。种子 = daemon 推来的已知频道。
      channels: buildChannelFacts(pair.rooms, f.channels ?? []),
      // 名字表: room 成员只有 id (uid / userid), 图上与消息里的显示名都从这里取。
      chatNames: f.chatNames, names: f.names ?? {}, humanNames: f.humanNames ?? {},
    };
    const big = new Set<string>(WORLD_BIG);
    const parts = Object.fromEntries(WORLD_BIG.map((k) => [k, JSON.stringify(body[k])]));
    const small = JSON.stringify(Object.fromEntries(Object.entries(body).filter(([k]) => !big.has(k))));
    const tags = Object.fromEntries(WORLD_BIG.map((k) => [k, digest8([parts[k]!])]));
    return { sig, builtAt: now, at, tags, parts, small, etag: digest8([small, ...WORLD_BIG.map((k) => parts[k]!)]), gz: new Map() };
  };
  /** 前端手里各大块的标签 (`have=rooms:ab,plans:cd`); 认不得的键丢掉。 */
  const haveOf = (url: URL): Map<string, string> =>
    new Map((url.searchParams.get("have") ?? "").split(",").map((x) => x.split(":") as [string, string | undefined])
      .filter((kv): kv is [string, string] => (WORLD_BIG as readonly string[]).includes(kv[0]) && !!kv[1]));
  /** 组装回包: 标签对得上的大块省掉, 点名在 same 里。返回 (字节, 变体键 —— 缓存压缩结果用)。 */
  const assembleWorld = (m: WorldMemo, have: ReadonlyMap<string, string>): { raw: Buffer; variant: string } => {
    const same = WORLD_BIG.filter((k) => have.get(k) === m.tags[k]);
    const inner = m.small.slice(1, -1);
    const text = `{"ok":true,"at":${m.at},"etag":"${m.etag}","tags":${JSON.stringify(m.tags)}${same.length ? `,"same":${JSON.stringify(same)}` : ""}${inner ? "," + inner : ""}`
      + WORLD_BIG.filter((k) => !same.includes(k)).map((k) => `,"${k}":${m.parts[k]}`).join("") + "}";
    return { raw: Buffer.from(text), variant: same.join(",") };
  };
  const sendWorld = (res: ServerResponse, m: WorldMemo, have: ReadonlyMap<string, string>): void => {
    const { raw, variant } = assembleWorld(m, have);
    res.statusCode = 200;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    if (raw.length < GZIP_MIN || !(wantsGzip(res) || wantsBr(res))) { res.end(raw); return; }
    res.setHeader("vary", "accept-encoding");
    // 收 br 的走 br (质量 5: 7ms 级, 比 gzip 小 ~20%), 缓存另档 (`br:` 前缀)。
    if (wantsBr(res)) {
      res.setHeader("content-encoding", "br");
      const hit = m.gz.get("br:" + variant);
      if (hit) { res.end(hit); return; }
      brotli(raw, BR_DYNAMIC_Q, (err, z) => {
        if (err) { res.removeHeader("content-encoding"); res.end(raw); return; }
        m.gz.set("br:" + variant, z);
        res.end(z);
      });
      return;
    }
    res.setHeader("content-encoding", "gzip");
    const cached = m.gz.get(variant);
    if (cached) { res.end(cached); return; }
    // 压 1.4MB 约 35ms: 丢给线程池, 不占主线程; 压好的存回缓存 (按省略了哪几块分档), 之后每个浏览器直接发。
    gzip(raw, (err, z) => {
      if (err) { res.removeHeader("content-encoding"); res.end(raw); return; }
      m.gz.set(variant, z);
      res.end(z);
    });
  };

  /** /api/world: rolepage 的 room / 成员 / 名册快照。 */
  const world: SimpleHandler = withTicket((ticket, url, res) => {
    void rawFacts(ticket).then((raw) => {
      const records = listRecent(ticket);
      const states = statesNow(ticket);
      // 来源也进键: 多 daemon 共 svr 时两个来源的同名视角不能互用。
      const scope = [ticket.src ?? "", ticket.view!.key].join("\u0000");
      const sig = worldSig(raw, records, states, ticket.view!.all ? liveRooms(ticket)?.archived?.().length ?? 0 : 0);
      const now = Date.now();
      const sf = viewFactsOf(scope, raw, ticket, records, sig, now);
      // 键用解析后的视角 (pickRole), 不用原始 role 串: `role=z` 与 `role=human:admin` 落到同一视角时共用一份。
      const self = pickRole(sf.dir, ticket, url);
      const key = [scope, self].join("\u0000");
      const hit = worldMemo.get(key);
      const m = hit && hit.sig === sig && now - hit.builtAt < WORLD_MEMO_AGE_MS ? hit : (() => {
        const fresh = buildWorldMemo(sf.f, self, records, states, sig, now);
        worldMemo.delete(key);
        worldMemo.set(key, fresh);
        for (const k of [...worldMemo.keys()].slice(0, Math.max(0, worldMemo.size - WORLD_MEMO_MAX))) worldMemo.delete(k);
        return fresh;
      })();
      if (url.searchParams.get("since") === m.etag) { json(res, 200, { ok: true, unchanged: true, etag: m.etag }); return; }
      sendWorld(res, m, haveOf(url));
    }).catch((e: unknown) => { if (!res.headersSent) json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) }); });
  });

  // 展开正文: 纯数据 data (前端自己渲染) + 过渡期 html 兜底 (老前端缓存没刷新时仍能用; 新前端优先 data)。
  const tool: SimpleHandler = withTicket((ticket, url, res) => {
    const r = store.get(url.searchParams.get("turn") ?? "");
    const use = url.searchParams.get("use") ?? "";
    if (!r || !isTurn(r) || !sees(ticket)(r)) { json(res, 404, { ok: false, error: "未找到该工具调用" }); return; }
    const data = toolBodyData(r, use);
    if (!data) { json(res, 404, { ok: false, error: "未找到该工具调用" }); return; }
    json(res, 200, { ok: true, data, html: renderToolBody(r, use) });
  });

  /** 一轮的步骤时间线 (右栏「过程」模式): 结构化数据, 不是 HTML —— 每步一行由前端画, 正文点开才去 /api/tool 取。
   *  `live` = 这一轮还没收口 (前端据此继续轮询)。 */
  const stepsJson = (r: TurnDetailRecord, win?: { from: number; to?: number }, row?: string) => {
    // row = 只取写下这一行 (气泡) 的那次调用 (旧前端气泡右下角的工具标记; 新前端不再发, 留给还开着的旧页面); from / to = 只取这一段 (chat detail 的独立过程块, 窗口见 procWindowsOf); 都不给 = 整轮。
    if (row) { const items = rowItems(r.items, row); return { ok: true, turn: r.id, steps: stepsOf(items, !r.closed), line: segmentLine(items), live: !r.closed, row }; }
    const items = win ? windowItems(r.items, win.from, win.to) : r.items;
    return { ok: true, turn: r.id, steps: stepsOf(items, !r.closed), line: win ? segmentLine(items) : activityLine(digestTurn(r.items)), live: !r.closed, ...(win ? { seg: true } : {}) };
  };
  const winOf = (url: URL): { from: number; to?: number } | undefined => {
    const from = Number(url.searchParams.get("from") ?? ""), to = Number(url.searchParams.get("to") ?? "");
    return url.searchParams.get("from") && Number.isFinite(from) ? { from, ...(url.searchParams.get("to") && Number.isFinite(to) ? { to } : {}) } : undefined;
  };
  /** `uid=` 按成员取它此刻开着的那一轮 (「正在」入口用): turn 标识由服务端现判, 不依赖前端手里 4s 前的 live 快照;
   *  取不到时 `why` 说清原因 (idle = 成员没在跑 / noturn = 在忙但这一轮还没落记录 / unknown = 不认识这个成员)。 */
  const steps: SimpleHandler = withTicket((ticket, url, res) => {
    const uid = url.searchParams.get("uid") ?? "";
    if (uid) {
      void getFacts(ticket).then((f) => {
        const w = f.wizards.find((x) => x.uid === uid);
        if (!w) { json(res, 404, { ok: false, why: "unknown", error: "不认识这个成员" }); return; }
        const r = currentTurnByTarget(listRecent(ticket)).get(w.target);
        if (r && !r.closed) { json(res, 200, stepsJson(r)); return; }
        json(res, 404, w.busy
          ? { ok: false, why: "noturn", error: "它正在跑, 但这一轮还没写进过程记录 (刚被唤醒, 或记录尚未建出); 稍后自动刷新。" }
          : { ok: false, why: "idle", error: "它此刻没有在跑的一轮 (已收口); 最近一轮的过程在对应消息上点开。" });
      });
      return;
    }
    const r = store.get(url.searchParams.get("turn") ?? "");
    if (!r || !isTurn(r) || !sees(ticket)(r)) { json(res, 404, { ok: false, error: "未找到这一轮" }); return; }
    json(res, 200, stepsJson(r, winOf(url), url.searchParams.get("row") || undefined));
  });

  /** 一轮提交的 diff: 轮要对这张票据可见 (同 /api/steps, 否则 404); 哪些 sha 能看、在哪个仓库跑 git 见 answerDiff。
   *  git 读口没注入 (测试 / 别的部署) = available:false, 前端写「此处不可用」。 */
  const diff: SimpleHandler = withTicket((ticket, url, res) => {
    const r = store.get(url.searchParams.get("turn") ?? "");
    if (!r || !isTurn(r) || !sees(ticket)(r)) { json(res, 404, { ok: false, error: "未找到这一轮" }); return; }
    if (!commits) { json(res, 200, { ok: true, available: false }); return; }
    void answerDiff(commits, r, (url.searchParams.get("sha") ?? "").trim().toLowerCase(), homedir())
      .then((a) => json(res, a.status, a.body))
      .catch((e: unknown) => { if (!res.headersSent) json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) }); });
  });

  /** 完整上下文历史: role 的某个会话 transcript 的连续时间线。
   *  无 at: 取一页 (before= 游标, 缺省 = 最新; limit=); 有 at+i: 取那一项的全文 (列表里被截断的点开)。
   *  sid 只能在这个 wizard 的轨迹里选 (resolveSid); 读口缺 / 不归这张票据的来源 = available:false。 */
  const transcript: SimpleHandler = withTicket((ticket, url, res) => {
    // 完整 transcript 是 wizard 一整个会话的流水, 跨所有 room: 裁剪过的登录人读不到 (available:false, 前端写「此处不可用」)。
    const reader = ticket.view!.all && transcripts && (!transcripts.ready || transcripts.ready()) && (!transcripts.serves || transcripts.serves(ticket.src)) ? transcripts : undefined;
    if (!reader) { json(res, 200, { ok: true, available: false }); return; }
    void getFacts(ticket).then((f) => {
      const role = pickRole(makeDirectory(listRecent(ticket), f), ticket, url);
      // uid: 节点 (注册表里已没有的成员) 没有 target 键, 轨迹查不到。
      const picks = role && !role.startsWith("uid:") ? reader.sessions(role) : [];
      if (!picks.length) { json(res, 200, { ok: true, available: true, role, sessions: [], items: [], prev: 0, size: 0 }); return; }
      const pick = resolveSid(picks, url.searchParams.get("sid") ?? "");
      if (!pick) { json(res, 404, { ok: false, error: "这个成员没有这个会话" }); return; }
      const src = reader.open(pick.sid);
      if (!src) { json(res, 200, { ok: true, available: true, role, sessions: picks, sid: pick.sid, gone: true, items: [], prev: 0, size: 0 }); return; }
      const num = (k: string): number | undefined => { const v = url.searchParams.get(k); return v !== null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined; };
      try {
        const at = num("at");
        if (at !== undefined) {
          const item = itemAt(src, at, num("i") ?? 0);
          if (!item) { json(res, 404, { ok: false, error: "这一项已读不到" }); return; }
          json(res, 200, { ok: true, item: redactTl(item) });
          return;
        }
        const page = pageBefore(src, num("before"), Math.min(Math.max(num("limit") ?? 60, 1), 200));
        json(res, 200, { ok: true, available: true, role, sessions: picks, sid: pick.sid, ...page, items: page.items.map(redactTl) });
      } catch (e) { json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) }); }
    }).catch((e: unknown) => { if (!res.headersSent) json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) }); });
  });

  const charter: SimpleHandler = withTicket((ticket, url, res) => {
    void getFacts(ticket).then((f) => {
      const records = ticketRecords(store.list(), ticket);
      const r = pickRole(makeDirectory(listRecent(ticket), f), ticket, url);
      const sess = (url.searchParams.get("session") ?? "").trim();
      let v;
      if (sess) {
        // 按 session 取这一段的宪章 (session 可以是 spanKey 也可以是 sessionId 本身)。
        const spans = sessionsOf(records, r ?? "", Date.now());
        const latestSid = spans.length ? spans[spans.length - 1]!.sessionId : "";
        const span = spans.find((s) => spanKey(s) === sess);
        const sid = span ? span.sessionId : sess;
        v = r ? charterViewOf(records, sid ? chartersForSessions(records, r, latestSid).get(sid) : undefined) : undefined;
      } else {
        v = r ? charterView(records, r) : undefined;
      }
      json(res, 200, v ? { ok: true, role: r, ...v } : { ok: true, role: r, none: true });
    });
  });

  /** ⌘K: room 名 / 成员 / 消息正文。范围 = 这张票据看得到的 room (与 /api/world 同一份)。 */
  const search: SimpleHandler = withTicket((ticket, url, res) => {
    const q = url.searchParams.get("q") ?? "";
    void getFacts(ticket).then((f) => {
      const facts = f.rooms ?? [];
      const ids = new Set(facts.map((r) => r.id));
      const r = searchRooms(statesNow(ticket).filter((s) => ids.has(s.id)), facts, namesOf(f), roomShortOf(f), q);
      // 命中里的 kind 同 /api/world: 语义 kind + transport + kindLabel (旧值落 legacyKind)。
      json(res, 200, {
        ok: true, q, ...r,
        rooms: r.rooms.map(withRoomClass),
        msgs: r.msgs.map((m) => ({ ...m, roomKind: classifyRoom(m.room, m.roomKind).kind })),
      });
    });
  });

  /** 看板: 房账本里的 duty 分四列 (超时 / 开着 / 完成 / 取消·passed), 按时间范围与当事人 / room / 频道收。
   *  只读已载入的 room: 先用快照的轻状态预筛 (loadCut), 冷归档 room 不在 ids() 里、也不会被 get 恢复。 */
  const duties: SimpleHandler = withTicket((ticket, url, res) => {
    const ledger = liveRooms(ticket);
    if (!ledger) { json(res, 503, { ok: false, error: "这个部署没有 room 账本 (只在 daemon 侧可读)" }); return; }
    const num = (k: string): number | undefined => { const v = url.searchParams.get(k); return v !== null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined; };
    void getFacts(ticket).then((f) => {
      const now = Date.now();
      const since = num("since") ?? 0, until = num("until");
      const thresholds = { remindMs: (f.overdueMin?.remind ?? 60) * 60_000, groupMs: (f.overdueMin?.group ?? 120) * 60_000 };
      const cut = loadCut(since, now, thresholds.groupMs);
      const snap = new Map((f.rooms ?? []).map((r) => [r.id, r] as const));
      // 快照里没有的 room (快照比账本旧) 照载: 宁可多读一个, 不漏一条账。
      const states = statesNow(ticket).filter((s) => { const r = snap.get(s.id); return !r || roomWorthLoading(r, cut); });
      const n = namesOf(f);
      const ch = chFrom(f);
      const uids = new Set(f.wizards.flatMap((w) => (w.uid ? [w.uid] : [])));
      // 还在账本 room 成员里的 wizard 也认: 新铸 uid 可能还没进推送来的名册快照 (daemon 5s 缓存 / svr 30s 推送),
      // 但人已在 room 里当 host / 成员 —— 不能因快照滞后判成「名册上查无此人」而把新会话归陈年。
      const memberUids = new Set(states.flatMap((s) => [...s.members.values()].flatMap((m) => (m.who.kind === "wizard" ? [m.who.id] : []))));
      const who = whoOfRef(url.searchParams.get("who") ?? "");
      const live = new Map(f.wizards.flatMap((w) => (w.uid ? [[w.uid, { alive: w.alive, busy: w.busy, parked: w.parked, waiting: w.waiting, ...(w.starting ? { starting: true } : {}) }] as const] : [])));
      // 无血缘的 dm / adhoc duty 归到哪间对话: 全房 wizard 成员的 target 同属一间 room (且可见) = 那间对话里派出来的,
      // 链顶按那间算 —— 投递不确定 / 一轮多条 duty 没挂上 for 时不至于另起一个顶层 item (只影响列表归并, 不改账本语义)。
      const uidTarget = new Map(f.wizards.flatMap((w) => (w.uid ? [[w.uid, w.target] as const] : [])));
      const visibleRooms = new Set(states.map((s) => s.id));
      const dmAnchorOf = (s: RoomState): string | undefined => {
        if (!s.id.startsWith("dm:") && !s.id.startsWith("adhoc:")) return undefined;
        const bases = new Set([...s.everMembers.values()].flatMap((m) => {
          const t = m.kind === "wizard" ? uidTarget.get(m.id) : undefined;
          return t ? [baseOfKey(t)] : [];
        }));
        if (bases.size !== 1) return undefined;
        const r = [...bases][0]!;
        return r !== s.id && visibleRooms.has(r) ? r : undefined;
      };
      const treeOn = url.searchParams.get("tree") === "1";
      const keys = (url.searchParams.get("keys") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const treeLimitParam = num("treeLimit"), treeOffsetParam = num("treeOffset");
      // treeRooms=a,b: 列表上露出来、根却排在已加载页之外的对话, 按 room 补它们的树 (见 buildDutyTree 的 rooms)。
      const treeRooms = (url.searchParams.get("treeRooms") ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 80);
      const board = buildDutyBoard(states, {
        since, ...(until !== undefined ? { until } : {}), ...(who ? { who } : {}),
        ...(url.searchParams.get("room") ? { room: url.searchParams.get("room")! } : {}),
        ...(url.searchParams.get("channel") ? { channel: url.searchParams.get("channel")! } : {}),
        ...(num("limit") !== undefined ? { limit: num("limit")! } : {}),
        // keys= 只回 details 不回树: 在整片森林里找目标卡 (不受 200 一页的上界, 翻过很多页之后点的卡才找得到)。
        ...(keys.length ? { treeLimit: Number.MAX_SAFE_INTEGER, treeUncapped: true } : treeLimitParam !== undefined ? { treeLimit: treeLimitParam } : {}),
        ...(treeOffsetParam !== undefined ? { treeOffset: treeOffsetParam } : {}),
        ...(treeRooms.length ? { treeRooms } : {}),
        ...(treeOn ? { tree: true } : {}),
      }, { names: n, now, thresholds, known: (uid) => uids.has(uid) || !!f.names?.[uid] || memberUids.has(uid), channelOf: ch, channelName: (id) => n.roomLabel(channelBaseOf(id)),
        holderState: (uid) => live.get(uid), staleMs: STALE_MS, dmAnchorOf });
      // 「做」一段: 已关的账挂关账那一轮的摘要, 在跑的挂「正在: …」。
      // 默认只补列表最靠前的 30 张 (tree=1; enrich=N 改数量, enrich=all 全补 —— 老前端不带 enrich 也是 30, 行为不坏);
      // keys=a,b,c 时只补这几张、只回 details 精简地图 (前端点开 / 展开时按需拉, 不再整棵树每次重补)。
      const rd = turnReader(listRecent(ticket), f);
      const enrichRaw = url.searchParams.get("enrich");
      if (keys.length) {
        const want = new Set(keys);
        const hit = boardCardsOf(board).filter((c) => want.has(c.key));
        enrichCards(hit, states, n, rd);
        const details: Record<string, { dg?: string; live?: unknown }> = {};
        for (const c of hit) details[c.key] = { ...(c.dg !== undefined ? { dg: c.dg } : {}), ...(c.live !== undefined ? { live: c.live } : {}) };
        json(res, 200, { ok: true, at: now, details });
        return;
      }
      let enrichLimit: number | undefined = treeOn ? 30 : undefined;
      if (enrichRaw === "all") enrichLimit = undefined;
      else if (enrichRaw !== null && enrichRaw !== "") { const v = Number(enrichRaw); if (Number.isFinite(v)) enrichLimit = Math.max(0, Math.floor(v)); }
      const allCards = boardCardsOf(board);
      enrichBoard(board, states, n, rd, enrichLimit !== undefined ? { limit: enrichLimit } : {});
      const enriched = enrichLimit !== undefined ? Math.min(allCards.length, enrichLimit) : allCards.length;
      json(res, 200, { ok: true, at: now, ...board, enriched, loaded: states.length, archived: ticket.view!.all ? (ledger.archived?.() ?? []).length : 0 });
    });
  });

  /** 「我」面板的数据。画像是每用户私有的 (设计 global-me-proposal §3.3: 不进他人宪章、不上 svr), 所以:
   *  不走 withTicket (票据只负责定位, 与「谁的画像」无关); 取的目录永远是登录人自己的, 没有「看别人」的参数,
   *  `Viewer.all` (测试口) 也不放开; 登录人必须是人; 没有读口 (独立 svr) = available:false。 */
  const meRoute: SimpleHandler = (req, res) => {
    void (async () => {
      const viewer = access ? await Promise.resolve(access.authn(req)).catch(() => undefined) : undefined;
      if (!viewer) { json(res, 401, { ok: false, error: NEED_LOGIN, login: true }); return; }
      if (viewer.who.kind !== "human") { json(res, 403, { ok: false, error: "只有人有自己的 me 画像" }); return; }
      if (!meReader) { json(res, 200, { ok: true, available: false }); return; }
      json(res, 200, { ok: true, available: true, at: Date.now(), ...meReader.read(viewer.who.id) });
    })().catch((e: unknown) => { if (!res.headersSent) json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) }); });
  };

  /** 统计视图。读口缺 / 不归这张票据的来源 (多 daemon 共 svr) = available:false, 前端说一句「读不到」, 不报错。 */
  const statsRoute: SimpleHandler = withTicket((ticket, url, res) => {
    const reader = stats && (!stats.ready || stats.ready()) && (!stats.serves || stats.serves(ticket.src)) ? stats : undefined;
    if (!reader) { json(res, 200, { ok: true, available: false }); return; }
    const w = url.searchParams.get("win") ?? "24h";
    const win: WinName = isWin(w) ? w : "24h";
    const u = Number(url.searchParams.get("until"));
    const until = Number.isFinite(u) && u > 0 ? u : undefined;
    // 泳道只在 6h / 24h 窗口给, 且要显式 lanes=1 (数字表 / 三张图不为它多读原始行)。
    // 泳道逐个 wizard 列出全机的活动, 不分 room: 裁剪过的登录人不给 (只给不点名的汇总数字)。
    const lanes = url.searchParams.get("lanes") === "1" && ticket.view!.all ? reader.lanes?.(win, until) : undefined;
    // 并行图的桶宽: 不合窗口跨度的组合 (或读不了) 就不给, 前端退回窗口自带的步长。
    const pb = url.searchParams.get("bucket") ?? "";
    const parallel = isParBucket(pb) && parBucketOk(pb, win) ? reader.parallel?.(win, pb, until) : undefined;
    const send = (deps?: LaneDep[]): void => {
      try { json(res, 200, { ...reader.read(win, until), ...(lanes ? { lanes } : {}), ...(deps ? { deps } : {}), ...(parallel ? { parallel } : {}), available: true, at: Date.now() }); }
      catch (e) { json(res, 500, { ok: false, error: String(e) }); }
    };
    const ledger = lanes ? liveRooms(ticket) : undefined;
    if (!lanes || !ledger) { send(); return; }
    // 依赖连线读账本 (duty 的 for 血缘); 账本读不到 (独立 svr 没有 room 读口) 就只是没有连线。
    void Promise.resolve(facts ? facts(ticket.src) : EMPTY_FACTS).catch(() => EMPTY_FACTS).then((f) => {
      const now = Date.now();
      const snap = new Map((f.rooms ?? []).map((r) => [r.id, r] as const));
      const cut = loadCut(lanes.from, now, 0);
      const states = ledger.ids().filter((id) => { const r = snap.get(id); return !r || roomWorthLoading(r, cut); })
        .flatMap((id) => { try { const s = ledger.get(id); return s ? [s] : []; } catch { return []; } });
      const uidTarget = new Map(f.wizards.flatMap((w) => (w.uid ? [[w.uid, w.target] as const] : [])));
      const lane = new Set(lanes.lanes.map((l) => l.w));
      send(laneDeps(states, (uid) => uidTarget.get(uid), lanes.from, lanes.to).filter((e) => lane.has(e.a) && lane.has(e.b)));
    });
  });

  const canView: ChatRoutes["canView"] = async (req, url) => {
    const viewer = access ? await Promise.resolve(access.authn(req)).catch(() => undefined) : undefined;
    if (!viewer) return { ok: false, status: 401, error: NEED_LOGIN };
    const ticket = resolveTicket(store, url);
    if (!ticket) return { ok: false, status: 404, error: NOT_FOUND };
    await store.ready();
    const view = await buildView(ticket, viewer);
    if (!view) return { ok: false, status: 503, error: "算不出你可见的范围" };
    const rec = store.get(url.searchParams.get("id") ?? "");
    return rec && isTurn(rec) && view.recordOk(rec) ? { ok: true } : { ok: false, status: 403, error: "这条记录不在你的可见范围内" };
  };

  return { page, styles: asset(chatStyles), script: asset(chatScript), vendor: asset(chatVendor), diffScript: asset(diffScriptAsset), diffStyles: asset(diffStylesAsset), assets, world, room, wizard, steps, diff, tool, transcript, charter, search, duties, stats: statsRoute, me: meRoute, canView };
};

/** Path → handler map; the daemon registers each, svr dispatches through it. */
export const chatRouteTable = (routes: ChatRoutes): Record<string, SimpleHandler> => ({
  "GET /role": routes.page,
  "GET /chat/app.css": routes.styles,
  "GET /chat/app.js": routes.script,
  "GET /chat/vendor.js": routes.vendor,
  "GET /chat/diff.js": routes.diffScript,
  "GET /chat/diff.css": routes.diffStyles,
  "GET /chat/assets": routes.assets,
  "GET /api/world": routes.world,
  "GET /api/room": routes.room,
  "GET /api/wizard": routes.wizard,
  "GET /api/steps": routes.steps,
  "GET /api/diff": routes.diff,
  "GET /api/tool": routes.tool,
  "GET /api/transcript": routes.transcript,
  "GET /api/charter": routes.charter,
  "GET /api/search": routes.search,
  "GET /api/duties": routes.duties,
  "GET /api/stats": routes.stats,
  "GET /api/me": routes.me,
});

/** Route keys, single-sourced so the daemon's registration can't drift. */
export const CHAT_ROUTE_KEYS = [
  "GET /role", "GET /chat/app.css", "GET /chat/app.js", "GET /chat/vendor.js", "GET /chat/diff.js", "GET /chat/diff.css", "GET /chat/assets",
  "GET /api/world", "GET /api/room", "GET /api/wizard", "GET /api/steps", "GET /api/diff", "GET /api/tool", "GET /api/transcript", "GET /api/charter", "GET /api/search", "GET /api/duties", "GET /api/stats", "GET /api/me",
] as const;
