// room 的读模型 —— 账本状态 (shared/room.ts 的 fold 结果) → rolepage / room_read 要的形状。
//
// 纯函数, 无 IO: 名字一律由调用方注入 (svr 侧没有 wizard 注册表, 名字随快照带过来;
// daemon 侧从 wizards 表现查)。这一层只做三件事:
//   ① 快照: 每个 room 的成员 / host / 最后一句 / 未决 duty 数 (WorldFacts.rooms);
//   ② 历史: 一个 room 的消息分页 (rolepage 的 room 视图);
//   ③ 视图: 一个 wizard 的「与我相关」(它说的 + 点名它的 + 回它那几条的), 跨 room 按时间合并;
//   以及给 room_read 的纯文本渲染。
//
// 消息的「出处 / 完成 / 发言权」都在账本行上 (author / status / speak), 这里不再推断任何
// 一样 —— 名字只是把 uid 换成给人看的写法。
import { sameHuman } from "./display-names.js";
import {
  dutiesHeldBy, holderOf, openDuties, roomHost, monitorsOf, sameWho, whoKey,
  renderMsgLine, roomHash, rowText, POST_NAME_SYS, ROOM_NAME_SYS, type Duty, type FileRef, type MemberEvent, type JoinVia, type MsgKind, type MsgOrigin, type MsgRow,
  type ReplyStatus, type RenderNames, type RoomKind, type RoomState, type SpeakBasis, type Who,
  isBoundRoom,
} from "./room.js";
import { stripNs } from "./account-ns.js";
import { isSystemAuthor } from "./brand-ids.js";
import { classifyRoom } from "./room-class.js";
import { isSingleChatRoom } from "./room-label.js";
import { kindOfId, transportOfRoomId, type RoomKindV2 } from "./room-kind.js";
import { stripSigil } from "./session-label.js";
import { channelBaseOf } from "./topic-room.js";
import { clipLine, pad2, stripMdMarks } from "./std.js";
import { briefOfRow, headOfRow, lineOfRow, titleOfRow } from "./row-derived.js";

// ── 快照 ───────────────────────────────────────────────────────────────

export interface RoomMemberFact {
  who: Who;
  name: string;
  via: JoinVia;
  since: number;
  ord: number;
  /** 此刻是 host (wizard 成员里加入序最小的那位); 人永不 true。 */
  host: boolean;
}

export interface RoomLastFact { seq: number; at: number; author: Who; authorName: string; preview: string }

/** 一个 room 的一句话快照 —— 关系图节点 / room 头部。 */
export interface RoomFact {
  id: string;
  kind: RoomKind;
  /** host 起的显示别名 (room_open 的 title 或 room_name 改的); 空 = 没起名, 显示名回落到聊天名 / 成员。 */
  title: string;
  /** 频道帖领主总结的自动短名 (alias op fold); 显式 title 优先, 缺省 = 没有。 */
  alias?: string;
  /** 群公告; 空 = 没有。 */
  notice: string;
  /** 绑定了传输 (企微群 / 单聊 / topic 帖 / 微信), 镜像进群。 */
  bound: boolean;
  /** undefined = 没有 wizard 成员 (人兜底 / 待人话触发 onboarding)。 */
  host?: Who;
  /** 成员 = 参与对话的人与 wizard (不含 perceptron)。 */
  members: RoomMemberFact[];
  /** 本 room 的感知器 (perceptron): 不发言、不当 host、不持有 duty, 只写感知判决 —— 不列进 members。 */
  monitor?: { who: Who; name: string };
  last?: RoomLastFact;
  /** 开房时刻 (只在还没有任何消息行、即没有 last 时给): 列表排序 / 行时间回落到它 —— 刚建的空 chat 排在最前, 不沉底。 */
  openedAt?: number;
  /** 未决 duty 数 (读时 fold, 不落盘)。 */
  openDuties: number;
  /** 球在谁手里 (读时 fold; 没有 = 缺省): whoKey → 他手上未决 duty 的件数。前端拿「查看者」的 key 来查 → 「等我」组 / 「等你」状态位 / 「等我 N 件」。
   *  只有本 room 内能判的近似 —— 处理人是 wizard 且最近一句是 need (反问了别人, 球已在对方) 的不算; 跨 room 的 ballElsewhere 要 closedDone 上下文, 这里不带。 */
  ball?: Record<string, number>;
  /** 所属频道 (读时算, 不落账本): topic room (topic:<T>/<P>) / 旧帖子 room / 存档频道 room 都给。
   *  host = 频道绑的那个身份 (wrc.channel.steward); 没绑 = 缺省。 */
  channel?: { id: string; name: string; host?: ChannelHost };
  /** 帖子 room 的根帖 id (send_reply 用); 存档频道 room 没有。 */
  rootPost?: string;
  /** 帖子 room 的第一条人话 / 单聊的第一条发出的消息的缩略 (读时算; 没有 = 缺省):
   *  帖子没有显式 title / 自动短名、单聊没有设置的 room 名时, rolepage 拿它当名字。 */
  firstAsk?: string;
  /** 绑进本 room 的副源 (multi-source-binding; fold 出 bindings, unbind 即消失)。 */
  sources: RoomSourceFact[];
  /** 并进这个两人对话的 web 1:1 room id (同一对 (人, 成员) 一个 item, 见 web-pair.ts); 缺省 = 没有。 */
  merged?: string[];
  /** LLM 生成的一句话摘要 (daemon 侧缓存, 异步刷新; 没有 = 缺省): chat 对话列表标题的「话题」部分, 缺省时前端回落到 title。 */
  summary?: string;
  /** 已归档 (契约 §1a): 这条快照来自归档索引, 没有载入账本; 点开 (/api/room) 时 daemon 先恢复。 */
  archived?: true;
  /** 还在初始化: 帖子 room 的起短名 trigger 已落下, 但还没有名字 (title / alias), 也没有 wizard 在账本里开过口
   *  (名字仍回落到「帖子 xxxx」; chats 列表不展示)。 */
  initializing?: true;
}

/** 一条绑定源的显示形状: 群 / 频道帖; 有名用名, 无名用 id 简写。 */
export interface RoomSourceFact {
  id: string;
  name: string;
  kind: "group" | "post";
  at: number;
}

/** 源 id 的简写 (去掉 chat: 前缀, 过长截断) —— 没名字时的回落。 */
const shortSourceId = (id: string): string => {
  const bare = stripNs(id).startsWith("chat:") ? stripNs(id).slice("chat:".length) : id;
  return bare.length > 10 ? bare.slice(0, 8) + "…" : bare;
};

/** 频道的 host 身份 (频道 → 领主的绑定, 不是某个 room 的分身): identity = 领主 id (解析不到领主就是绑定里的名字),
 *  name = 领主名。 */
export interface ChannelHost { identity: string; name: string }

/** channel-posts 映射的读侧形状 (由调用方注入; shared 不 import daemon)。
 *  存档频道 room → { channel: 裸 topic_id, post: "" }; 帖子 room → { channel, post: 根帖 id };
 *  host = 该频道绑的 host 身份 (有就带)。 */
export type ChannelRef = { channel: string; post: string; host?: ChannelHost };
export type ChannelOf = (room: string) => ChannelRef | undefined;

/** 语义 kind (room-kind 的表) → 账本里落盘的旧 RoomKind 值: rolepage / 幽灵房 / 帖子配对认的还是这套字面量。
 *  me: 不在旧值里 (它的 open 行写的是 dm, 没有 open 行时一直落在 wecom-group), 沿用 wecom-group;
 *  kindOf(id, 这个值) 必须还原成 kindOf(id) (tests/transport-contract.test.ts 钉住)。 */
const LEGACY_OF: Readonly<Record<RoomKindV2, RoomKind>> = {
  group: "wecom-group", direct: "wecom-dm", thread: "topic-post", container: "channel", me: "wecom-group", dm: "dm", adhoc: "adhoc",
};
/** 没有 open 行 (或 open 行没写 kind) 时的回落: 读 room-kind 的 kind 推断, 不再在这里解析 id 前缀; 微信按传输认 (`chat:wx_…` → wx)。 */
const KIND_BY_PREFIX = (id: string): RoomKind =>
  transportOfRoomId(id) === "weixin" ? "wx" : LEGACY_OF[kindOfId(id)];

export const roomKindOf = (s: RoomState): RoomKind => s.kind ?? KIND_BY_PREFIX(s.id);


/** 第一条人话 (author 是人、有正文) 的缩略: 去 corps 尾巴 / markdown, 折空白, 超长截断加 …。
 *  60 字: 它是帖子 room 的名字, detail 头要完整显示 (最多两行); 列表里一行放不下由 CSS 的 ellipsis 去裁 —— 不在服务端裁短 (原 20 字让头部「…」截在半句)。 */
export const FIRST_ASK_CHARS = 60;
const clipAsk = (t: string): string => {
  const cs = Array.from(t);
  return cs.length > FIRST_ASK_CHARS ? cs.slice(0, FIRST_ASK_CHARS).join("") + "…" : t;
};
export const firstAskOf = (s: RoomState): string => {
  const row = s.msgs.find((m) => m.author.kind === "human" && headOfRow(m));
  return clipAsk(row ? headOfRow(row) : "");
};
/** 单聊 (dm / direct) 的名字回落: 第一条发出的消息 (谁发都行, 跳过 daemon/触发/无正文行) 的缩略。 */
export const firstSayOf = (s: RoomState): string => {
  const row = s.msgs.find((m) => m.author.kind !== "daemon" && m.kind !== "trigger" && !isNamingMarker(m) && headOfRow(m));
  return clipAsk(row ? headOfRow(row) : "");
};

/** 球在谁手里: whoKey → 他手上未决 duty 的件数。处理人是 wizard 且最近一句写的是 need (在等别人补信息) 的不算它的球。 */
export const ballHolders = (s: RoomState): Record<string, number> => openDuties(s).reduce<Record<string, number>>((acc, d) => {
  const h = holderOf(s, d);
  if (!h || (h.kind === "wizard" && d.last?.status === "need")) return acc;
  const k = whoKey(h);
  return { ...acc, [k]: (acc[k] ?? 0) + 1 };
}, {});

/** 帖子起短名的去重标记行: 机器记账用, 人在 rolepage / chat 页不该看到它 (账本里照留, 判重靠它)。 */
export const isPostNameMarker = (m: MsgRow): boolean => m.kind === "trigger" && m.sys === POST_NAME_SYS;
/** 普通 room 起名提示的去重标记行 (同样只给账本判重用, 对人隐藏)。 */
export const isRoomNameMarker = (m: MsgRow): boolean => m.kind === "trigger" && m.sys === ROOM_NAME_SYS;
/** 两类起名提示的标记行都对人隐藏 (isInitializing 是帖子专用, 不在此列)。 */
const isNamingMarker = (m: MsgRow): boolean => isPostNameMarker(m) || isRoomNameMarker(m);

/** 帖子 room 还在初始化: 起短名的 trigger 已落, 但还没有显式名 / 自动短名, 也还没有 wizard 在账本里开过口。 */
const isInitializing = (s: RoomState): boolean =>
  !s.title && !s.alias
  && s.msgs.some(isPostNameMarker)
  && !s.msgs.some((m) => m.author.kind === "wizard");

export const buildRoomFact = (s: RoomState, n: RenderNames, channelOf?: ChannelOf): RoomFact => {
  const host = roomHost(s);
  const monitor = monitorsOf(s)[0];
  // 频道 / 帖子的 kind 读时算 (channel-posts 是唯一判据), 不落账本。
  const chRef = channelOf?.(s.id);
  const kind: RoomKind = chRef ? (chRef.post ? "topic-post" : "channel") : roomKindOf(s);
  // 单聊默认名 = 第一条发出的消息缩略; 帖子 room 继续用第一条人话缩略。
  const firstAsk = chRef?.post ? firstAskOf(s) : isSingleChatRoom(s.id, kind) ? firstSayOf(s) : "";
  const lastRow = [...s.msgs].reverse().find((m) => !isNamingMarker(m));
  const preview = lastRow && (lastRow.files?.length && !rowText(lastRow).trim()
    ? stripMdMarks("📎 " + lastRow.files.map((f) => f.name).join(", ")).slice(0, 80)
    : headOfRow(lastRow).slice(0, 80));
  return {
    id: s.id,
    kind,
    title: s.title ?? "",
    ...(s.alias ? { alias: s.alias } : {}),
    ...(firstAsk ? { firstAsk } : {}),
    ...(chRef ? {
      ...(chRef.post ? { rootPost: chRef.post } : {}),
      channel: { id: chRef.channel, name: n.roomLabel(channelBaseOf(chRef.channel)), ...(chRef.host ? { host: chRef.host } : {}) },
    } : {}),
    notice: s.notice ?? "",
    bound: isBoundRoom(s.id),
    ...(host ? { host } : {}),
    ...(monitor ? { monitor: { who: monitor, name: n.nameOf(monitor) } } : {}),
    members: (() => {
      const list = [...s.members.values()].filter((m) => m.role !== "monitor").sort((a, b) => a.ord - b.ord)
        .map((m) => ({ who: m.who, name: n.nameOf(m.who), via: m.via, since: m.since, ord: m.ord, host: !!host && sameWho(host, m.who) }));
      // 人从来不走 join (没有 join 行): 只在消息里出现。补成参与者, 否则图上没有 user 节点。
      const seen = new Set(list.map((m) => m.who.kind + ":" + m.who.id));
      let ord = list.reduce((mx, m) => Math.max(mx, m.ord), 0);
      const said = new Map<string, { who: Who; at: number }>();
      for (const row of s.msgs) {
        if (row.author.kind !== "human") continue;
        const key = "human:" + row.author.id;
        if (seen.has(key)) continue;
        // 旧版 me-room 的人成员是有损写法的 id (feishu-ou_…), 与他说话行里的真 id 是同一个人: 不补第二个参与者。
        if (list.some((m) => m.who.kind === "human" && sameHuman(m.who.id, row.author.id))) continue;
        const hit = said.get(key);
        if (!hit || row.at < hit.at) said.set(key, { who: row.author, at: row.at });
      }
      [...said.values()].sort((a, b) => a.at - b.at).forEach((x) => {
        list.push({ who: x.who, name: n.nameOf(x.who), via: "inbound", since: x.at, ord: ++ord, host: false });
      });
      return list;
    })(),
    sources: [...s.bindings.entries()].sort((a, b) => a[1].at - b[1].at).map(([id, b]) => {
      const label = n.roomLabel(id);
      return { id, name: label && label !== id ? label : shortSourceId(id), kind: channelOf?.(id)?.post ? "post" as const : "group" as const, at: b.at };
    }),
    ...(lastRow && preview ? { last: { seq: lastRow.seq, at: lastRow.at, author: lastRow.author, authorName: n.nameOf(lastRow.author), preview } } : s.openedAt ? { openedAt: s.openedAt } : {}),
    openDuties: openDuties(s).length,
    ...(Object.keys(ballHolders(s)).length ? { ball: ballHolders(s) } : {}),
    ...(isInitializing(s) ? { initializing: true as const } : {}),
  };
};

/** 全部 room 的快照, 最近有动静的在前。 */
/** archived = 归档索引给的轻状态 (只有成员 + 最后一行): 照常成快照, 只多一个 archived 标记。 */
export const buildRoomFacts = (states: readonly RoomState[], n: RenderNames, channelOf?: ChannelOf, archived: readonly RoomState[] = []): RoomFact[] => {
  const built = [...states.map((s) => buildRoomFact(s, n, channelOf)), ...archived.map((s) => ({ ...buildRoomFact(s, n, channelOf), archived: true as const }))];
  // 频道共享 monitor (chat:<topic_id>#monitor, 入座该频道各 topic room): 懒建机制下个别 room 可能还没 join,
  // 但频道已有 perceptron 时读模型按频道共享口径给每个 topic room 都带上 monitor (rolepage 才能统一显示入口)。
  const byChannel = new Map<string, { who: Who; name: string }>();
  for (const f of built) if (f.channel && f.monitor) byChannel.set(f.channel.id, f.monitor);
  return built.map((f) => (!f.monitor && f.channel && byChannel.has(f.channel.id) ? { ...f, monitor: byChannel.get(f.channel.id)! } : f))
    .sort((a, b) => (b.last?.at ?? 0) - (a.last?.at ?? 0) || (a.id < b.id ? -1 : 1));
};

// ── 历史 ───────────────────────────────────────────────────────────────

/** 一条 room 消息的线上形状 (rolepage / wizard 视图共用)。 */
export interface RoomMsg {
  id: string;
  seq: number;
  at: number;
  room: string;
  author: Who;
  authorName: string;
  /** 作者此刻的加入序 (人 / daemon = 0)。 */
  ord: number;
  speak: SpeakBasis;
  kind: MsgKind;
  text: string;
  /** 这一行被 amend 原位改过的时刻 (text / after / to 已是改后的)。 */
  amendedAt?: number;
  /** 自派行 (plan 的一步 = 开给自己的 duty): 只记账, 不进企微。 */
  self?: true;
  to?: Who[];
  re?: string[];
  status?: ReplyStatus;
  files?: FileRef[];
  origin: MsgOrigin;
  sys?: string;
  /** done 交代里核不到的证据 (见 MsgRow.unverified), rolepage 在行上标出来。 */
  unverified?: string[];
  /** 引用转发的消息 id (见 MsgRow.forward); 引用块的内容由 msgDecorator 补成 quoted。 */
  forward?: string[];
  /** 人话行上的占位气泡 (第一条 re 它的 reply 覆盖它)。 */
  bubble?: boolean;
  /** 产出这条消息的那一轮 (调用方按 author + 时刻补; 没有 = 点不开过程框)。 */
  turn?: string;
  /** .me 的人话行 (只给 me-room 里的人话) 说这句话的发生地 room id (账本行 `src`); 读侧据它画「发生地」小标, 名字由前端按自己看得到的 room 取。 */
  src?: string;
  /** 发生地的种类 (只有种类, 没有名字: 看不到那个 room 的人也据此画「群 …abc123」式短代号, 不泄露 room 名)。 */
  srcClass?: { kind: string; kindShort: string };
}

/** me-room 的人话行才有「发生地」: 账本行本来就带 src, 这里只是把它放进读侧输出, 不动账本格式。 */
export const originOf = (m: MsgRow): Pick<RoomMsg, "src" | "srcClass"> => {
  if (!m.src || m.author.kind !== "human" || !m.room.startsWith("me:")) return {};
  const c = classifyRoom(m.src);
  return { src: m.src, srcClass: { kind: c.kind, kindShort: c.kindShort } };
};

export const toRoomMsg = (m: MsgRow, n: RenderNames): RoomMsg => ({
  id: m.id, seq: m.seq, at: m.at, room: m.room, author: m.author, authorName: n.nameOf(m.author), ord: m.ord, speak: m.speak,
  kind: m.kind, text: rowText(m), ...(m.amendedAt ? { amendedAt: m.amendedAt } : {}), ...(m.self ? { self: true as const } : {}), ...(m.to?.length ? { to: m.to } : {}), ...(m.re?.length ? { re: m.re } : {}),
  ...(m.status ? { status: m.status } : {}), ...(m.files?.length ? { files: m.files } : {}), origin: m.origin,
  ...(m.sys ? { sys: m.sys } : {}), ...(m.unverified?.length ? { unverified: m.unverified } : {}), ...(m.bubble ? { bubble: true } : {}), ...originOf(m),
  ...(m.forward?.length ? { forward: m.forward } : {}),
});

export interface HistoryQuery {
  /** 游标: 只取它之前的 (消息 id 或 seq); 缺省 = 最新的那一页。 */
  before?: string | number;
  limit?: number;
  /** 只看这个人说的。 */
  from?: Who;
  since?: number;
  until?: number;
}

const LIMIT_MAX = 500;

const pickBefore = (msgs: readonly MsgRow[], before: string | number | undefined): MsgRow[] =>
  before === undefined ? [...msgs]
  : typeof before === "number" ? msgs.filter((m) => m.seq < before)
  : (() => { const i = msgs.findIndex((m) => m.id === before); return i < 0 ? msgs.filter((m) => String(m.seq).length && m.id < before) : msgs.slice(0, i); })();

/** 一个 room 的历史分页。earlier = 再往前一页的游标 (没有更早的了就不给)。 */
export const roomHistory = (s: RoomState, q: HistoryQuery, n: RenderNames): { msgs: RoomMsg[]; total: number; earlier?: string } => {
  const limit = Math.max(0, Math.min(q.limit ?? 60, LIMIT_MAX));
  const pool = pickBefore(s.msgs, q.before)
    .filter((m) => !isNamingMarker(m))
    .filter((m) => (!q.from || sameWho(m.author, q.from)) && (q.since === undefined || m.at >= q.since) && (q.until === undefined || m.at < q.until));
  const page = limit === 0 ? pool : pool.slice(-limit);
  return {
    msgs: page.map((m) => toRoomMsg(m, n)),
    total: pool.length,
    ...(page.length && pool.length > page.length ? { earlier: page[0]!.id } : {}),
  };
};

// ── 成员变动 (系统通知) ───────────────────────────────────────────────

/** 一条成员变动通知的线上形状: 同类连续变动已折成一条 (whos 是全部当事人)。 */
export interface MemberNote {
  id: string;
  room: string;
  at: number;
  kind: "join" | "leave" | "remove";
  text: string;
  whos: Who[];
  /** wizard 视图才有: 属于哪个 room。 */
  roomLabel?: string;
}

/** 不是一次「入群」的入座: 创建者本人 / 迁移批量入座 —— 不报。 (inbound 另判: 人说话时的隐式入座不报, wizard 首次进群要报。) */
const SILENT_VIA: ReadonlySet<JoinVia> = new Set<JoinVia>(["founder", "migrate"]);
/** 折叠: 同一动作的两条变动相隔超过它就各成一条 (期间有人说话也断开)。 */
export const NOTE_GAP_MS = 5 * 60_000;
const NAMES_SHOWN = 3;

/** 名单: 三个以内逐个列, 更多 =「B、C、D 等 N 人」。 */
export const listNames = (names: readonly string[]): string =>
  names.length <= NAMES_SHOWN ? names.join("、") : names.slice(0, NAMES_SHOWN).join("、") + " 等 " + names.length + " 人";

/** 一组同类变动的文案 (纯函数, 测试直接断言): 拿不到操作者 (daemon / 自己) 就省略「A」。 */
export const noteText = (
  a: { op: "join" | "leave"; via?: JoinVia; self: boolean; by: string; why?: string }, names: readonly string[],
): string => {
  const who = listNames(names);
  const why = a.why ? " (" + a.why + ")" : "";
  if (a.op === "leave") return a.self ? who + " 退出了群" + why : a.by ? who + " 被 " + a.by + " 移出群" + why : who + " 被移出群" + why;
  if (a.self || !a.by) return who + " 加入了群";
  switch (a.via) {
    case "approve": return a.by + " 批准了 " + who + " 入群";
    case "spawn": return a.by + " 拉起了 " + who + " 进群";
    case "mention": return a.by + " @ 了 " + who + ", 已加入群";
    case "transfer": return a.by + " 把任务转交给了 " + who + ", 已加入群";
    default: return a.by + " 邀请了 " + who + " 进群";
  }
};

/** 要不要报这条: 静默的入座不报 (人从来不走 join 行, 偶有的 inbound 入座是隐式的); dm 是两个人的对话, 开房那一拍的入座 (与 open 同一刻) 是结构而不是事件。 */
const noteworthy = (s: RoomState, e: MemberEvent): boolean =>
  e.op === "leave" || (!SILENT_VIA.has(e.via ?? "founder") && !(e.via === "inbound" && e.who.kind === "human") && !(s.kind === "dm" && s.openedAt === e.at));

/** 一个 room 的成员变动通知 (按时间序)。involving = 只要这个 uid 当事 (当事人或操作者)。
 *  折叠: 相邻、同动作 (进 / 退 / 被移)、同操作者、同来路、间隔 ≤ NOTE_GAP_MS 且其间没人说过话的合成一条。 */
export const memberNotes = (s: RoomState, n: RenderNames, involving?: string): MemberNote[] => {
  const events = s.memberLog.filter((e) => noteworthy(s, e) && (!involving || e.who.id === involving || e.by.id === involving));
  const key = (e: MemberEvent): string => [e.op, e.via ?? "", sameWho(e.who, e.by) ? "self" : whoKey(e.by), e.why ?? ""].join("|");
  const spoke = (from: number, to: number): boolean => s.msgs.some((m) => m.at > from && m.at < to);
  const groups = events.reduce<MemberEvent[][]>((acc, e) => {
    const g = acc[acc.length - 1];
    const last = g?.[g.length - 1];
    if (g && last && key(last) === key(e) && e.at - last.at <= NOTE_GAP_MS && !spoke(last.at, e.at)) g.push(e);
    else acc.push([e]);
    return acc;
  }, []);
  return groups.map((g) => {
    const e = g[0]!;
    const self = sameWho(e.who, e.by);
    const by = e.by.kind === "daemon" ? "" : n.nameOf(e.by);
    const kind = e.op === "join" ? "join" : self ? "leave" : "remove";
    return {
      id: "mn:" + roomHash(s.id) + ":" + e.at + ":" + whoKey(e.who), room: s.id, at: e.at, kind,
      text: noteText({ op: e.op, ...(e.via ? { via: e.via } : {}), self, by, ...(e.why ? { why: e.why } : {}) }, g.map((x) => n.nameOf(x.who))),
      whos: g.map((x) => x.who),
    };
  });
};

// ── wizard 视图: 与我相关 ──────────────────────────────

export interface WizardMsg extends RoomMsg { roomLabel: string }

/** 这条消息「指向」uid: 作者是它, 被点名, 或 re 了它说的某条。 */
export const addressesWho = (s: RoomState, m: MsgRow, uid: string): boolean =>
  (m.author.kind === "wizard" && m.author.id === uid) ||
  !!m.to?.some((t) => t.kind === "wizard" && t.id === uid) ||
  !!m.re?.some((id) => { const r = s.byId.get(id); return !!r && r.author.kind === "wizard" && r.author.id === uid; });

/** corps 系统通知行 (会话已结束 / room 改名 …): daemon 写的 system 行, 没有 to / re, 不「指向」任何人。 */
export const isSystemNotice = (m: MsgRow): boolean => m.kind === "system" && m.author.kind === "daemon" && isSystemAuthor(m.author.id);

/** 这条系统通知属于 uid 的视野: 它是 / 曾是该 room 的成员 (系统行没有收话人, 只能按房判)。 */
const noticeOf = (s: RoomState, m: MsgRow, uid: string): boolean =>
  isSystemNotice(m) && [...s.everMembers.values()].some((w) => w.kind === "wizard" && w.id === uid);

export interface WizardQuery {
  limit?: number;
  /** 游标: 只取它之前的 (跨 room 合并后的位置, 用 orderKey 的形式)。 */
  before?: string;
}

const orderKey = (m: MsgRow): string => m.at + "|" + m.room + "|" + String(m.seq).padStart(9, "0");

/** 唤醒过 uid 的那些行 (账本行上的 wake) —— 它们就是 uid 某一轮读到的输入, 不论是否点名它
 *  (群里人话没有 to / re, W-1 收不进来; rolepage 要把它们画在那一轮的入口上)。 */
export const wokeRows = (states: readonly RoomState[], uid: string, since: number, n: RenderNames): WizardMsg[] =>
  states.flatMap((s) => s.msgs.filter((m) => m.at >= since && m.wake.includes(uid) && !isNamingMarker(m)))
    .sort((a, b) => a.at - b.at || (a.room < b.room ? -1 : a.room > b.room ? 1 : 0) || a.seq - b.seq)
    .map((m) => ({ ...toRoomMsg(m, n), roomLabel: n.roomLabel(m.room) }));

/** 跨 room 按时间合并, 每条标出属于哪个 room。 */
export const wizardMessages = (states: readonly RoomState[], uid: string, q: WizardQuery, n: RenderNames): { msgs: WizardMsg[]; total: number; earlier?: string } => {
  const limit = Math.max(0, Math.min(q.limit ?? 60, LIMIT_MAX));
  const rows = states
    .flatMap((s) => s.msgs.filter((m) => (addressesWho(s, m, uid) || noticeOf(s, m, uid)) && !isNamingMarker(m)))
    .sort((a, b) => a.at - b.at || (a.room < b.room ? -1 : a.room > b.room ? 1 : 0) || a.seq - b.seq);
  const pool = q.before ? rows.filter((m) => orderKey(m) < q.before!) : rows;
  const page = limit === 0 ? pool : pool.slice(-limit);
  return {
    msgs: page.map((m) => ({ ...toRoomMsg(m, n), roomLabel: n.roomLabel(m.room) })),
    total: pool.length,
    ...(page.length && pool.length > page.length ? { earlier: orderKey(page[0]!) } : {}),
  };
};

// ── room_read 的纯文本 ─────────────────────────────────────────────────

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
/** 人怎么说时间就怎么收: 2h / 30m / 3d (多久以前)、14:30 (今天)、
 *  09-30 14:30[:05[.123]] (今年)、或任何 Date 认得的写法。认不出 = undefined。 */
export const parseWhen = (raw: string, now: number): number | undefined => {
  const s = raw.trim();
  const ago = s.match(/^(\d+)\s*([mhd])$/i);
  if (ago) return now - Number(ago[1]) * UNIT_MS[ago[2]!.toLowerCase() as keyof typeof UNIT_MS];
  const hm = s.match(/^(?:(\d{1,2})-(\d{1,2})\s+)?(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/);
  if (hm) {
    const d = new Date(now);
    if (hm[1]) d.setMonth(Number(hm[1]) - 1, Number(hm[2]));
    d.setHours(Number(hm[3]), Number(hm[4]), Number(hm[5] ?? 0), Number((hm[6] ?? "0").padEnd(3, "0")));
    return d.getTime();
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
};
const whenOf = (v: number | string | undefined, now: number): number | undefined =>
  typeof v === "number" ? v : typeof v === "string" && v.trim() ? parseWhen(v, now) : undefined;

const day = (d: Date): string => pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
const clock = (d: Date): string => pad2(d.getHours()) + ":" + pad2(d.getMinutes());
export const stamp = (ts: number, now: number): string => {
  const d = new Date(ts);
  return d.toDateString() === new Date(now).toDateString() ? clock(d) : day(d) + " " + clock(d);
};

export interface RoomReadQuery {
  /** 只读这个 room (调用方给的 states 就是候选集); 不给 = 跨它的 room 合并。 */
  room?: string;
  /** 只看这个人说的 (名字 / uid / human:<id>)。 */
  from?: string;
  since?: number | string;
  until?: number | string;
  limit?: number;
  /** 全部消息: 全部 room 的全部消息 (默认只看与我相关: 它说的 / 点名它的 / 回它那几条的)。 */
  all?: boolean;
  /** 单条正文的字数上限。 */
  per?: number;
}

/** room 参数的反向解析: uid / human:<id> / 名字 (带不带点) 都认。 */
export const whoRef = (states: readonly RoomState[], ref: string, n: RenderNames): Who | undefined => {
  const r = stripSigil((ref ?? "").trim());
  if (!r) return undefined;
  const seen = new Map<string, Who>();
  for (const s of states) for (const w of s.everMembers.values()) seen.set(whoKey(w), w);
  for (const w of seen.values()) if (w.id === r || whoKey(w) === ref.trim() || stripSigil(n.nameOf(w)) === r) return w;
  if (r.startsWith("human:")) return { kind: "human", id: r.slice(6) };
  return undefined;
};

/** room_read 的正文 —— 一行一条, 读的是模型: 没有 json, 每个字段名都是它要付的 token。
 *  viewer = 发问的那个 wizard (W-1 的主语)。只读一个 room 时它就是那个 room 的全部消息。 */
export const renderRoomRead = (
  input: RoomState | readonly RoomState[],
  viewer: Who,
  q: RoomReadQuery,
  n: RenderNames,
  now = Date.now(),
): { text: string; shown: number; total: number; earlier?: string } => {
  // 单 room (最常见的 daemon /room/read) 与多 room (跨 room 合并) 同一个入口。
  const states: readonly RoomState[] = Array.isArray(input) ? input : [input as RoomState];
  const since = whenOf(q.since, now);
  const until = whenOf(q.until, now);
  const limit = q.limit ?? 50;
  const per = q.per ?? 2000;
  const from = q.from ? whoRef(states, q.from, n) : undefined;
  const pool = q.room ? states.filter((s) => s.id === q.room || n.roomLabel(s.id) === q.room) : states;
  if (!pool.length) return { text: "没有这个 room: " + (q.room ?? ""), shown: 0, total: 0 };
  const one = q.room !== undefined && pool.length === 1;
  const rows = pool
    .flatMap((s) => (q.room === undefined && !q.all ? s.msgs.filter((m) => addressesWho(s, m, viewer.id)) : s.msgs))
    .filter((m) => (!from || sameWho(m.author, from)) && (since === undefined || m.at >= since) && (until === undefined || m.at < until))
    .sort((a, b) => a.at - b.at || (a.room < b.room ? -1 : a.room > b.room ? 1 : 0) || a.seq - b.seq);
  const page = limit > 0 ? rows.slice(-Math.min(limit, LIMIT_MAX)) : rows;
  const prefix = (m: MsgRow): string => "[" + stamp(m.at, now) + (one ? "" : " · " + n.roomLabel(m.room)) + "] ";
  // 读的是单个 room 且它有群公告: 头部带一行 (不算进 shown / total)。
  const head = one && pool[0]!.notice ? "📌 群公告: " + pool[0]!.notice + "\n" : "";
  return {
    text: head + page.map((m) => prefix(m) + renderMsgLine(m, n, per)).join("\n"),
    shown: page.length,
    total: rows.length,
    ...(page.length && rows.length > page.length ? { earlier: orderKey(page[0]!) } : {}),
  };
};


// ── 账的两端互指 ─────────────────────────────────────────────────────
// 房里的派活行要说「开着 / 已交代」, 回复行要说「交代了哪件事」—— 两头都从同一份 duty 事实读出, 不进账本。

/** 一条开着的账此刻球在谁手里 (不在处理人手里才有): 处理人是人 = 那个人; 处理人反问了 (最近一句是 need) = 提问方。
 *  前端 duty 状态表 (chat.js DU) 用它分「进行中 / 等人 / 等同伴」; 读时现算, 不进账本。 */
export interface DutyBall { who: Who; name: string }
export const dutyBall = (d: Duty, holder: Who | undefined, nameOf: (w: Who) => string): DutyBall | undefined => {
  if (d.closed) return undefined;
  if (holder?.kind === "human") return { who: holder, name: nameOf(holder) };
  return d.last?.status === "need" ? { who: d.asker, name: nameOf(d.asker) } : undefined;
};

/** 派活行上的一枚标: 这条消息开出的一条账 (一条消息可派给几个人 → 几枚)。 */
export interface DutyMark { holder?: Who; holderName: string; open: boolean; status?: ReplyStatus; at: number; closedAt?: number; closeMsg?: string; ball?: DutyBall; late?: true }
/** 回复行上的一枚标: 这一行关掉了哪件事。brief = 它说了什么 (commit / ARTIFACT, 来自回复正文)。 */
export interface CloseMark { ask: string; title: string; askerName: string; holderName: string; at: number; closedAt: number; status: ReplyStatus; commits: string[] }

/** 逾期判决 (读时现算, 不进账本): 口径只在 shared/room-overdue.ts (`overdueStateOf`), 由路由边界 (duty-enrich `lateOracle`) 建好传进来;
 *  不传 = 不给 `late` (前端据此画「进行中」, 不自己猜)。 */
export type LateOf = (d: Duty) => boolean;

/** 关账行索引: duty key → 关掉它的那一行 (MsgRow.closes 是完成的唯一事实)。 */
export const closersOf = (s: RoomState): Map<string, MsgRow> =>
  new Map(s.msgs.flatMap((m) => (m.closes ?? []).map((k) => [k, m] as const)));

export const dutyMarksOf = (s: RoomState, n: RenderNames, late?: LateOf): { asks: Map<string, DutyMark[]>; closes: Map<string, CloseMark[]> } => {
  const closers = closersOf(s);
  const asks = new Map<string, DutyMark[]>();
  const closes = new Map<string, CloseMark[]>();
  const push = <T>(m: Map<string, T[]>, k: string, v: T): void => { m.set(k, [...(m.get(k) ?? []), v]); };
  for (const d of s.duties.values()) {
    if (d.kind === "join-req") continue;
    const holder = holderOf(s, d);
    const holderName = holder ? n.nameOf(holder) : "";
    const closer = d.closed ? closers.get(d.key) : undefined;
    const ball = dutyBall(d, holder, (w) => n.nameOf(w));
    push(asks, d.msg, {
      ...(holder ? { holder } : {}), holderName, open: !d.closed, at: d.at, ...(ball ? { ball } : {}), ...(!d.closed && late?.(d) ? { late: true as const } : {}),
      ...(d.closed ? { status: d.closed.status, closedAt: d.closed.at } : {}),
      ...(closer ? { closeMsg: closer.id } : {}),
    });
    if (d.closed && closer) {
      const asked = s.byId.get(d.msg);
      push(closes, closer.id, {
        ask: d.msg, title: asked ? titleOfRow(asked) : "", askerName: n.nameOf(d.asker), holderName, at: d.at, closedAt: d.closed.at, status: d.closed.status,
        commits: briefOfRow(closer).commits,
      });
    }
  }
  return { asks, closes };
};

/** 开这条 duty 的那一行的一行摘要 (成员栏 / 看板卡片的「题」)。 */
export const dutySummary = (s: RoomState, d: Duty): string => {
  const row = s.byId.get(d.msg);
  const text = row ? lineOfRow(row) : "";
  return clipLine(text || (d.kind === "join-req" ? "申请入群" : row?.files?.length ? "📎 " + row.files.map((f) => f.name).join(", ") : ""), 60);
};

/** chat_reply 省略 `re` 时的缺省: 调用者此刻**唯一**欠着 (手上未关) 的 duty。
 *  join-req 不算 (那是 room_approve 的事)。零条 / 多条都不猜 —— 报错并列出候选 (id + 一句话题), 下次照着指定。
 *  `woken` = 已知本轮唤醒它的那些消息 id: 给了就只在「被这些消息开出来的账」里挑 (消息本身是 duty, 或是 re 着这条 duty 的
 *  trigger 行 —— overdue / after 补唤醒); 这样本轮被一条不开账的话唤醒时, 手上挂着的别处陈旧 duty 不会被顺手关掉。
 *  本轮里没有它的账 / 有好几条 = 报错, 候选列本轮的; 本轮一条都对不上则列它手上全部 (标明不是本轮的)。
 *  **不知道本轮 (`woken` 不给: 定时任务轮 / 人在 CLI 手敲的轮 / 注册表不认得的后端 reload 后正在跑的轮) 一律不自动选**:
 *  跨 room 挑出的唯一一条很可能不是此刻要答的, 静默 done 会误关账并把正文发进别的群 —— 报错列候选, 请显式写 re。 */
export const OWED_LIST_MAX = 8;
export type OwedPick = { ok: true; msg: string; room: string } | { ok: false; reason: string };
export const pickSoleOwed = (states: readonly RoomState[], who: Who, roomLabel: (room: string) => string, woken?: ReadonlySet<string>): OwedPick => {
  const held = states.flatMap((s) => dutiesHeldBy(s, who)
    .filter((d) => d.kind !== "join-req")
    .map((d) => ({ s, d })))
    .filter((x, i, all) => all.findIndex((y) => y.d.msg === x.d.msg) === i);
  const ofThisTurn = ({ s, d }: { s: RoomState; d: Duty }): boolean =>
    !!woken && (woken.has(d.msg) || [...woken].some((id) => { const r = s.byId.get(id); return r?.kind === "trigger" && (r.re ?? []).includes(d.msg); }));
  const turn = woken ? held.filter(ofThisTurn) : [];
  if (woken && turn.length === 1) return { ok: true, msg: turn[0]!.d.msg, room: turn[0]!.s.id };
  const owed = turn.length ? turn : held;
  if (!held.length) return { ok: false, reason: "re required: 你现在没有欠着的 duty, 省略 re 没有可答的 —— 要答哪条就写它的消息 id" };
  const list = owed.slice(0, OWED_LIST_MAX).map(({ s, d }) => "  " + d.msg + " (" + roomLabel(s.id) + ") " + (dutySummary(s, d) || "(无正文)"));
  const why = !woken ? "不知道这一轮是被哪条消息唤醒的 (定时任务 / 手敲 / 重启后), 你手上欠着 " + held.length + " 条 duty, 不替你猜答哪条"
    : turn.length ? "本轮唤醒你的消息开了 " + turn.length + " 条 duty, 不知道答哪一条"
    : "本轮唤醒你的消息没有给你开账; 你手上另有 " + held.length + " 条欠着的 (不是本轮的), 不替你猜答哪条";
  return { ok: false, reason: "re required: " + why + " —— 指定 re (可多条):\n" + list.join("\n") + (owed.length > OWED_LIST_MAX ? "\n  …(+" + (owed.length - OWED_LIST_MAX) + ")" : "") };
};

/** `/new` 之后新会话的第一条注入要带的一句话: 它换过会话了, 此前读过的那些都还在 room 账本里。
 *  N = 它在各 room 里 seen 游标之内的消息条数之和 (游标就是「投进过它输入框」的唯一事实; 入座时跳过旧话也把游标推过去了, 所以是上界);
 *  一条也没有 = undefined (不挂, 免得对一个新人说「此前 0 条」)。点名条数最多的 3 个 room, 方便它直接 room_read。 */
export const NEW_SESSION_ROOMS_MAX = 3;
export const newSessionNote = (states: readonly RoomState[], who: Who, roomLabel: (room: string) => string): string | undefined => {
  const read = states
    .map((s) => ({ room: s.id, n: s.msgs.filter((m) => m.seq <= (s.members.get(whoKey(who))?.seen ?? 0)).length })) // 非成员的游标视为 0
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || (a.room < b.room ? -1 : 1));
  const total = read.reduce((n, x) => n + x.n, 0);
  if (!total) return undefined;
  const top = read.slice(0, NEW_SESSION_ROOMS_MAX).map((x) => roomLabel(x.room) + " " + x.n + " 条").join("、") + (read.length > NEW_SESSION_ROOMS_MAX ? " 等 " + read.length + " 个 room" : "");
  return "你换过会话 (/new): 此前读过的 " + total + " 条消息都在 room 账本里 (" + top + "), 要接上文用 room_read 翻 —— FYI, 不用回复。";
};

/** duty 的归一化形状 (rolepage 的成员栏「待交代」/ room 头部的待办数)。
 *  holderName / summary 只读展示用: 谁手上、开它的那一行的一行摘要 —— 不进账本, 不改任何语义。 */
export const dutyFacts = (s: RoomState, n: RenderNames, late?: LateOf) => openDuties(s).map((d) => {
  const holder = holderOf(s, d);
  const asked = s.byId.get(d.msg), ball = dutyBall(d, holder, (w) => n.nameOf(w));
  return {
    key: d.key, msg: d.msg, seq: d.seq, kind: d.kind, at: d.at,
    asker: d.asker, askerName: n.nameOf(d.asker), holder, holderName: holder ? n.nameOf(holder) : "", slot: d.slot,
    summary: dutySummary(s, d),
    title: (asked ? titleOfRow(asked) : "") || dutySummary(s, d),
    ...(ball ? { ball } : {}),
    ...(late?.(d) ? { late: true as const } : {}),
    ...(d.last ? { last: d.last } : {}),
    // 血缘 + 自派标记: 前端把挂在根 duty 下的自派步骤折叠进根的 ↓依赖 (不单列账卡)。
    ...(d.for ? { for: d.for } : {}),
    ...(holder && sameWho(holder, d.asker) ? { self: true as const } : {}),
  };
});

/** 感知判决 (perceive op fold 出来; 空判决 `to:[]` 只记「判过」不展示): 只给 rolepage —— 前端挂在被判人话行上, 成员读侧 (room_read) 不出。 */
export interface VerdictFact { msg: string; at: number; to: Who[]; toNames: string[]; why?: string }
export const verdictFacts = (s: RoomState, n: RenderNames): VerdictFact[] =>
  [...s.verdicts.values()].filter((v) => v.to.length > 0).map((v) => ({ msg: v.msg, at: v.at, to: v.to, toNames: v.to.map((t) => n.nameOf(t)), ...(v.why ? { why: v.why } : {}) }));

/** monitor 判断日志的一轮: 交给 monitor 判的输入 (人话 / 触发) + 它的判决 (判给谁 / 判不回应 / 还没判)。 */
export interface MonitorVerdictFact {
  at: number;
  to: Who[];
  toNames: string[];
  byName: string;
  /** daemon 代判 (判决兜底转 host) —— 不是 monitor 自己判的。 */
  byDaemon?: true;
  why?: string;
}
export interface MonitorRoundFact {
  id: string;
  at: number;
  /** 这一轮的输入行属于哪个 room / 显示名 (频道共享 monitor 的判断跨 room 时标明出处)。 */
  room?: string;
  roomLabel?: string;
  kind: "say" | "trigger";
  author: Who;
  authorName: string;
  text: string;
  /** trigger 行的机器语义 (如 monitor-recheck)。 */
  sys?: string;
  /** 这一轮判的是哪条人话 (人话自己 = id; 触发 = 它要重判的人话 id)。 */
  re?: string;
  /** 缺省 = 还没判。 */
  verdict?: MonitorVerdictFact;
  /** monitor 这一轮实际收到的唤醒注入原文 (turn.userQuery: 含同批未读窗口里更早的消息 / 触发 / 更早提示)。 */
  wakeInput?: string;
  /** monitor 这一轮额外读到的上下文 (room_read / read_channel / wizard_roster 的实际回包)。 */
  extraInputs?: Array<{ tool: string; args?: string; text: string }>;
  /** 对应的 monitor turn id (取证用; oneshot = perceive 记录 id)。 */
  turnId?: string;
  /** 这一轮是一次性判决 (wrc.channel.monitor.mode = oneshot): wakeInput 是喂给模型的 prompt, 这里是模型原文与结局。 */
  oneshot?: OneShotFact;
}
export interface OneShotFact {
  outcome: "verdict" | "host" | "skipped";
  ms: number;
  output?: string;
  why?: string;
  model?: string;
}
const MONITOR_RECHECK_MSG_RE = /人话 (\S+) 还没有你的判决/;

/** 本 room 的 monitor 每轮判决的完整记录 (只读, 供 rolepage 的 monitor 判断 detail 用): 不编造, 全部来自账本。 */
export const monitorRounds = (s: RoomState, n: RenderNames): MonitorRoundFact[] => {
  const mon = monitorsOf(s)[0];
  if (!mon) return [];
  const cache = new Map<string, MonitorVerdictFact | undefined>();
  const verdictFor = (msgId: string): MonitorVerdictFact | undefined => {
    if (cache.has(msgId)) return cache.get(msgId);
    let out: MonitorVerdictFact | undefined;
    const v = s.verdicts.get(msgId);
    if (v) {
      out = { at: v.at, to: v.to, toNames: v.to.map((t) => n.nameOf(t)), byName: n.nameOf(v.by), ...(v.by.kind === "daemon" ? { byDaemon: true as const } : {}), ...(v.why ? { why: v.why } : {}) };
    } else {
      // 旧账本: 判决是 monitor 写的一条 trigger (sys:"activate") 行, re = 被判的人话。
      const a = [...s.msgs].reverse().find((m) => m.kind === "trigger" && m.sys === "activate" && (m.re ?? []).includes(msgId));
      if (a) {
        const to = (a.to ?? []).filter((t) => t.kind === "wizard");
        const why = a.text.trim();
        out = { at: a.at, to, toNames: to.map((t) => n.nameOf(t)), byName: n.nameOf(a.author), ...(a.author.kind === "daemon" ? { byDaemon: true as const } : {}), ...(why ? { why } : {}) };
      }
    }
    cache.set(msgId, out);
    return out;
  };
  const rounds: MonitorRoundFact[] = [];
  const seen = new Set<string>();
  const push = (m: MsgRow, re: string | undefined): void => {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    const v = re ? verdictFor(re) : undefined;
    rounds.push({ id: m.id, at: m.at, room: s.id, roomLabel: n.roomLabel(s.id), kind: m.kind as "say" | "trigger", author: m.author, authorName: n.nameOf(m.author), text: rowText(m), ...(m.sys ? { sys: m.sys } : {}), ...(re ? { re } : {}), ...(v ? { verdict: v } : {}) });
  };
  for (const m of s.msgs) {
    if (m.kind === "trigger" && m.sys === "activate") continue;
    if (m.kind !== "say" && m.kind !== "trigger") continue;
    if (m.kind === "say" && m.author.kind !== "human") continue;
    const woke = (m.wake ?? []).includes(mon.id) || m.monitor === true;
    if (!woke) continue;
    const re = m.kind === "trigger" ? ((m.re ?? [])[0] ?? m.text.match(MONITOR_RECHECK_MSG_RE)?.[1]) : m.id;
    push(m, re);
  }
  // 兜底: 账本里有判决 / 旧 activate 行但那条人话行的 monitor 标记缺失 (旧账本 / 迁移): 补一轮, 不丢判决。
  const legacyIds = s.msgs.filter((m) => m.kind === "trigger" && m.sys === "activate").flatMap((m) => m.re ?? []);
  for (const id of [...s.verdicts.keys(), ...legacyIds]) {
    if (seen.has(id)) continue;
    const m = s.byId.get(id);
    if (!m || m.kind !== "say" || m.author.kind !== "human") continue;
    push(m, id);
  }
  return rounds.sort((a, b) => a.at - b.at);
};

/** 每个人 / wizard 在这个 room 里最近一条 msg 的时刻 (key = whoKey); daemon 系统行 (author=system) 也算它自己的。 */
export const lastSaidAt = (s: RoomState): Map<string, number> =>
  s.msgs.reduce((m, r) => m.set(whoKey(r.author), Math.max(m.get(whoKey(r.author)) ?? 0, r.at)), new Map<string, number>());

/** room 的创建时刻: open 行的时刻, 老账本没有就取第一行 msg。 */
export const roomCreatedAt = (s: RoomState): number => s.openedAt ?? s.msgs[0]?.at ?? 0;

// ── 频道 (不是 room): 一组 topic room + 它们共同的 host 身份, 给图上画框 ─────────────

/** /api/world 的一个频道: 它名下的 room (topic room / 旧帖子 room / 存档频道 room) 与 host 身份。 */
export interface ChannelFact {
  id: string;
  name: string;
  host?: ChannelHost;
  /** 这个频道名下的 room id (读模型里 channel.id 等于它的那些)。 */
  rooms: string[];
}

/** 从 room 快照归并出频道表; seeds = daemon 推来的「已知频道」(没有任何 room 的绑定频道也要有一个框)。
 *  纯函数, 独立 svr 与 daemon 共用: 有 room 的频道取 room 上带的 channel 描述, 没有就用 seed。 */
export const buildChannelFacts = (rooms: readonly RoomFact[], seeds: readonly Omit<ChannelFact, "rooms">[] = []): ChannelFact[] => {
  const byId = new Map<string, ChannelFact>(seeds.map((c) => [c.id, { ...c, rooms: [] }] as const));
  for (const r of rooms) {
    if (!r.channel) continue;
    const cur = byId.get(r.channel.id);
    byId.set(r.channel.id, {
      id: r.channel.id,
      name: cur?.name || r.channel.name,
      ...((cur?.host ?? r.channel.host) ? { host: (cur?.host ?? r.channel.host)! } : {}),
      rooms: [...(cur?.rooms ?? []), r.id],
    });
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
};
