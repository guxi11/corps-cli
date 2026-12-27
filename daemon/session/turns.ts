import type { Config } from "../../shared/config.js";
import { backendForPath, type CliBackendName } from "../../shared/cli-backends.js";
import { baseOfKey, stripSigil } from "../../shared/session-label.js";
import { recordTurnStart, recordTurnQuery, recordTurnInject, lastChannelOf, openTurnsOf, type TurnFrom } from "../detail.js";
import { lastUserTurn } from "../peers.js";
import { turnOpening } from "../turn-opening.js";
import { stripPrincipalPrefix, cleanUserText, type RenderItem } from "./transcript.js";
import type { IdentityView, QueuedTurn, Seal, AttachState } from "./types.js";
import type { SessionObserver } from "./events.js";

/** 轮归属 (设计 §2.3 `turns`, 步骤 4b): 「这一轮是谁开口、在哪个频道说的、答给谁、问话是什么」。
 *  印章 / 频道 / 出处 / event id / query 轮次 —— 这些字段原先摊在 `AttachState` 上, 任何函数都能改;
 *  现在只有本模块持有 (按 `AttachState` 对象键的私有 WeakMap, 与旧字段同生同灭: 绑定被换掉 / 丢弃, 它的轮归属随之而去; 同一个绑定
 *  原地换 sid (`/clear` 迁移) 状态不丢 —— 与旧字段一致), 别的模块只经下面的方法问 / 写。
 *
 *  与 presenter 的分工: 本模块不认识气泡 / CoT / 软收口 / 子 agent。它要对 presenter 做的几件事 (收掉在跑的一轮、开一个预建的轮、
 *  收掉被并走的气泡、问「现在有没有活跃 turn / 它是否已定稿」) 经 `TurnHost` 口子**同步直调** —— 次序与旧 `bindLine` / `activateDispatch`
 *  逐行一致 (例如 `closeTurn` 必须先于 `activeEventId` 改写: 收口时的重复终稿判据读的是旧 event id)。 */

/** 轮归属状态 (旧 `AttachState` 的 15 个字段, 语义与注释原样搬来)。 */
export interface TurnState {
  /** 本轮注入的 event id (信封里带的); 收口判重 / 出站去重 / 打断的核验都以它为准。 */
  activeEventId?: string;
  /** tail 起点 (attach 时的文件大小): reload 后「开头那句」在它身后, 靠它定位; 第一条 user 行露面就作废。 */
  openingOffset?: number;
  /** Waits for the injected line to appear before attributing the turn to a peer. */
  pendingFrom?: { from: TurnFrom; at: number };
  /** 待记账的频道 (行露面时由 bindLine 从它的印章落下, 下一轮开 turn 时消费, 同一套一次性语义)。 */
  pendingChannel?: { channel: string; speaker?: string; at: number };
  /** 注入了、还没在 transcript 里露面的那些行, 各带各的印章 (见 Seal)。 */
  seals?: Seal[];
  /** 本轮 (或最近一轮) 的频道 —— 回复推到哪个群。undefined = home (target 的 base);
   *  "" = 私聊, 本轮一个字都不进群。与 turnFromChat 一样收口不清零: 收口后补写的
   *  零星 item 属于同一场对话。 */
  channel?: string;
  speaker?: string;
  /** 本轮是同伴公开派来的 (bound room 的 chat_ask) —— 那个同伴的 target。回复进群时头
   *  写成 `👮 me： 👮 它`, 否则群里看不出这段话是答给谁的。与 channel 同生同灭。 */
  replyTo?: string;
  /** 这场对话的出处 —— 与 channel 同生同灭。续写轮 (没有新的印章) 沿用它: 私聊里的
   *  续写没有 from, rolepage 就认不出对面是谁, 整段往来掉出那段私聊。 */
  convFrom?: TurnFrom;
  /** 本进程里 channel 是否已经定过 —— 没定过的续写轮从 turn store 接回上一轮的频道。 */
  channelSeeded?: boolean;
  /** query 轮次 —— 每条真实用户输入 (CLI 侧 user 行 / WeCom 侧新一轮) +1。平台注入的
   *  完成通知不计。重复终稿抑制以它为界: 同一轮次内的第二份近似终稿是重复投递。 */
  queryEpoch?: number;
  /** CLI 侧最近一条用户输入, 用作下一个"无气泡 turn"(ensureBriefTurn) 的 userQuery。
   *  WeCom 发起的 turn 直接从 dispatch 拿到原文, 用不到它。 */
  pendingBriefQuery?: string;
  /** 那一句在 transcript 里落盘的时刻 = 它那一轮的起点 (排队的话要等前一轮跑完才落盘)。 */
  pendingBriefAt?: number;
  /** 刚到达一条真人 CLI 输入行, 还没被任何 turn 认领。ensureBriefTurn 消费它来判
   *  出处 —— 我们自己的注入在 tail 侧就被 isOwnInject 吃掉了, 所以能走到这里的
   *  user 行必然来自键盘 (或平台回灌)。 */
  pendingFromCli?: boolean;
  /** 本轮 (或最近一轮) 的出处: true = WeCom 发起, false = CLI 手敲。CLI 轮只写
   *  chat 详情页, 不占聊天消息 (出处门)。收口不清零 —— 收口后补写进来的
   *  零星 item 属于同一场对话, 沿用上一轮的出处。 */
  turnFromChat?: boolean;
}

/** presenter 交给本模块的口子 —— 全部同步、按调用点原位直调。 */
export interface TurnHost {
  /** 活跃 turn 的 id (presenter 拥有 turn 的开 / 关); 没有 = undefined。 */
  turnId: (a: AttachState) => string | undefined;
  /** 活跃 turn 的结论是否已落地。 */
  concluded: (a: AttachState) => boolean;
  /** 收掉活跃 turn (`closeBriefTurn`)。 */
  closeTurn: (a: AttachState) => void;
  /** 让一个已建好记录的 turn 成为活跃 turn (`openBriefTurn`)。 */
  openTurn: (a: AttachState, q: QueuedTurn) => void;
  /** 人那句被并进了一轮私聊: 它预建的气泡与轮次收口成一个链接。 */
  mergedAway: (a: AttachState, q: QueuedTurn) => void;
}

export interface TurnsDeps {
  cfg: Config;
  identity: IdentityView;
  roomOfHash?: (hash: string) => string | undefined;
  host: TurnHost;
}

/** 详情页要按后端的名字称呼它 ("Claude 正在思考" / "CodeBuddy 正在思考") —— 后端
 *  由 transcript 落盘路径唯一确定, 所以每次开 turn 时现算, 不必额外记在 AttachState 上。 */
export const cliOf = (a: AttachState): CliBackendName | undefined =>
  a.jsonlPath ? backendForPath(a.jsonlPath).name : undefined;

// ── 印章 (见 Seal) ──────────────────────────────────────────────
// 盖在行上而不是格子里: 注入时记下, 行在 transcript 里露面时认领。比回显去重的 60s 活得久 ——
// 排在长轮后面的那一行露面时早过了 60s, 认不出就会被当成人在 CLI 里敲的。
const SEAL_TTL_MS = 2 * 3600_000;
const PENDING_FROM_TTL_MS = 5 * 60_000;

export const sealKeys = (text: string): string[] => {
  const t = cleanUserText(text);
  if (!t.startsWith("/")) return t ? [t] : [];
  const head = t.split(/\s+/, 1)[0] ?? t;
  const args = t.slice(head.length).trim();
  return [t, `\`${head}${args ? ` ${args}` : ""}\``];
};

/** 公开派活的那个同伴 —— 回复的头要标给它 (见 TurnState.replyTo)。 */
const publicPeer = (from: TurnFrom | undefined): string | undefined =>
  from?.kind === "peer" && from.public ? from.from : undefined;

export const createTurns = (deps: TurnsDeps) => {
  const { cfg, identity, host } = deps;
  const states = new WeakMap<AttachState, TurnState>();
  const st = (a: AttachState): TurnState => {
    let s = states.get(a);
    if (!s) { s = {}; states.set(a, s); }
    return s;
  };
  const briefMode = (_a: AttachState): boolean => cfg.wrc.mirror.brief;
  /** 本模块「认领过」的条目 (user_text 被印章认走 = presenter 不再处理): 条目对象一次性, WeakSet 随它回收。 */
  const claimedItems = new WeakSet<object>();

  // ── 绑定的出生 / 查询 ────────────────────────────────────────────
  /** attach 时记下 reload 后接回的起点: 本轮开头那句的 event id 与 tail 起点 (tail 从 EOF 起, 开头那句已在身后)。 */
  const init = (a: AttachState, activeEventId: string | undefined, openingOffset: number): void => {
    const s = st(a);
    s.activeEventId = activeEventId;
    s.openingOffset = openingOffset;
  };
  const activeEventId = (a: AttachState): string | undefined => st(a).activeEventId;
  const setActiveEventId = (a: AttachState, eventId: string | undefined): void => { st(a).activeEventId = eventId; };
  const queryEpoch = (a: AttachState): number => st(a).queryEpoch ?? 0;
  const channel = (a: AttachState): string | undefined => st(a).channel;
  const replyTo = (a: AttachState): string | undefined => st(a).replyTo;
  const convFrom = (a: AttachState): TurnFrom | undefined => st(a).convFrom;
  const speaker = (a: AttachState): string | undefined => st(a).speaker;
  /** 私聊轮: 回复只落 turn 记录。 */
  const isPrivate = (a: AttachState): boolean => st(a).channel === "";
  /** 本轮回复该推去的 chatId。 */
  const replyChatId = (a: AttachState): string => stripPrincipalPrefix(st(a).channel || a.target);
  /** 本轮落 turn 记录的频道字段。 */
  const channelFields = (a: AttachState): { channel: string; speaker?: string; eventId?: string } =>
    ({ channel: st(a).channel ?? baseOfKey(a.target), speaker: st(a).speaker, eventId: st(a).activeEventId });
  /** 本轮是谁在问 (没有 = undefined): 同伴出处优先, 其次人的发话人 + 频道。 */
  const currentAsker = (a: AttachState | undefined, target: string) => {
    if (a && st(a).convFrom) return st(a).convFrom!.asker;
    return a && st(a).speaker ? { who: st(a).speaker!, chat: st(a).channel ?? baseOfKey(target) } : undefined;
  };
  const currentChannel = (a: AttachState | undefined, target: string): string =>
    (a ? st(a).channel : undefined) ?? baseOfKey(target);

  // ── 印章 ─────────────────────────────────────────────────────────
  const pushSeal = (a: AttachState, s: Seal): void => {
    const now = Date.now();
    st(a).seals = [...(st(a).seals ?? []).filter((x) => now - x.at <= SEAL_TTL_MS), s];
  };
  /** 露面的这一行认领它的印章, 先注入的先认。CLI 把排队的几句并成一行时, 包含在里面的都算
   *  露过面, 出处取第一枚。认不出 = undefined。 */
  const takeSeal = (a: AttachState, said: string, pick: (x: Seal) => boolean = () => true, eventId?: string): Seal | undefined => {
    const t = said.trim();
    const hit = (x: Seal): boolean => pick(x) && (eventId ? x.eventId === eventId : !x.eventId && x.keys.some((k) => k === t || (k.length >= 8 && t.includes(k))));
    const seals = st(a).seals ?? [];
    const hits = seals.filter(hit);
    // CLI 把排队的几句并成一行, 这一轮只能有一个去向: 里面有私聊的那句就是私聊 —— 它的答复不能
    // 跟着人的话进群; 没有才轮到人从聊天说的那句 (它的轮次与气泡早已建好)。
    const first = hits.find((x) => x.channel === "") ?? hits.find((x) => !!x.turn) ?? hits[0];
    if (!first) return undefined;
    st(a).seals = seals.filter((x) => !hit(x));
    hits.filter((x) => x !== first && x.turn && !x.activated).forEach((x) => host.mergedAway(a, x.turn!));
    return first;
  };

  // ── 出处 / 频道 ──────────────────────────────────────────────────
  /** 同上, 出处那一枚印章。 */
  const consumeFrom = (a: AttachState): TurnFrom | undefined => {
    const p = st(a).pendingFrom;
    st(a).pendingFrom = undefined;
    return p && Date.now() - p.at <= PENDING_FROM_TTL_MS ? p.from : undefined;
  };

  /** reload 后 tail 从 EOF 接上: 正在跑的这一轮的开头那句已在身后, 它的印章随旧进程没了。
   *  那句话自己带着出处 —— 信封 (定时任务 / 老转录), 或 room 唤醒头 + 触发行 (见 turn-opening.ts); 都读不出 = undefined。 */
  const openingOf = (a: AttachState): { channel: string; speaker?: string; from?: TurnFrom; query: string } | undefined => {
    const t = a.jsonlPath ? lastUserTurn(a.jsonlPath, st(a).openingOffset) : undefined;
    st(a).activeEventId = t?.env?.eventId;
    return turnOpening(t, baseOfKey(a.target), (name) => identity.targetOfName(stripSigil(name)), deps.roomOfHash);
  };

  /** 频道印章: 有新印章就换频道; 没有则 `reset` (CLI 手敲 / 人从聊天发起) 回到
   *  home, 其余续写 (收口后的补写) 沿用上一轮。`from` = 本轮的出处, 答给谁跟着频道走。
   *  返回 reload 后从 transcript 读回的开头那句 (见 openingOf), 没读到 = undefined。 */
  const consumeChannel = (a: AttachState, reset: boolean, from: TurnFrom | undefined): string | undefined => {
    const t = st(a);
    const p = t.pendingChannel;
    t.pendingChannel = undefined;
    const seeded = t.channelSeeded;
    t.channelSeeded = true;
    if (p && Date.now() - p.at <= PENDING_FROM_TTL_MS) {
      t.channel = p.channel === baseOfKey(a.target) ? undefined : p.channel;
      t.speaker = p.speaker;
      t.replyTo = publicPeer(from);
      t.convFrom = from;
    } else if (reset) {
      t.channel = undefined;
      t.speaker = undefined;
      t.replyTo = undefined;
      t.convFrom = undefined;
    } else if (from) {
      t.convFrom = from;
    } else if (!seeded) {
      // reload 后的第一轮续写: 内存里的频道随进程没了, 缺省 = home 会把一段私聊的
      // 后续记成群里公开说的 (rolepage 上私聊窗口从此不再更新), 私聊的终句还会推进群。
      // 先信这一轮开头那句自带的信封; 没有 (人在 home / CLI 里说的) 才接回最近一轮的印章 ——
      // 刚出生的克隆没有「最近一轮」, 只能靠信封。
      const opening = openingOf(a);
      const last = opening ?? lastChannelOf(a.target);
      if (last) {
        t.channel = last.channel === baseOfKey(a.target) ? undefined : last.channel;
        t.speaker = last.speaker;
        t.replyTo = publicPeer(last.from);
        t.convFrom = last.from;
      }
      return opening?.query;
    }
    // 私聊派来的活 (不是回执) 这一轮必是私聊, 不论印章带没带频道: 进群的只能是人问的事的
    // 交代与显式公开。带 task 的 fork 克隆就只有出处、没有频道印章, 退回 home 就把私聊派的活答进了群。
    if (from?.kind === "peer" && !from.public && !from.receipt && !from.transferred) {
      t.channel = "";
      t.speaker = undefined;
      t.replyTo = undefined;
    }
    return undefined;
  };

  // ── 门面 / 注入侧的写口 ──────────────────────────────────────────
  /** 克隆开场白: 它早在 attach 之前就落进分叉文件了 (tail 从 EOF 起, 读不到那一行) —— 第一轮懒建时才认得出它是谁派的活。 */
  const bootstrap = (a: AttachState, from: TurnFrom, query: string): void => {
    st(a).pendingFrom = { from, at: Date.now() };
    st(a).pendingBriefQuery = query;
  };
  /** 打上频道印章的「待记账格子」(下一轮开 turn 时消费)。 */
  const stampChannel = (a: AttachState, channel: string, speaker?: string): void => {
    st(a).pendingChannel = { channel, speaker, at: Date.now() };
  };
  /** 一条注入马上要贴进 pane (权限已过): 出处确凿是聊天 (不是 CLI 手敲)。 */
  const markInjected = (a: AttachState): void => {
    st(a).pendingFromCli = false;
    st(a).turnFromChat = true;
  };

  // ── 开 turn 时对 pending 格子的消费 (presenter 的 ensureBriefTurn 用) ──
  /** 取走并清掉待记账的问话: 去掉引用前缀的原话 / 落盘时刻 / 是否来自真人 CLI 输入行。 */
  const takePendingQuery = (a: AttachState): { query: string | undefined; at: number | undefined; cliLine: boolean } => {
    const t = st(a);
    const query = t.pendingBriefQuery?.replace(/^> ?/gm, "").trim();
    const at = t.pendingBriefAt;
    t.pendingBriefQuery = undefined;
    t.pendingBriefAt = undefined;
    return { query, at, cliLine: t.pendingFromCli === true };
  };
  /** 本进程里频道定过没有 (没定过的续写轮从 turn store 接回上一轮)。 */
  const seeded = (a: AttachState): boolean => st(a).channelSeeded === true;
  /** reload 后的第一笔产出: 在 turn store 里找「旧进程开的、问话正是 transcript 最后那句」的那一轮。同时记下 event id。 */
  const findOpenRecord = (a: AttachState) => {
    const head = (t: string | undefined): string => (t ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const opening = a.jsonlPath ? lastUserTurn(a.jsonlPath, st(a).openingOffset) : undefined;
    const said = head(opening?.text);
    const eventId = opening?.env?.eventId;
    const r = openTurnsOf(a.target, a.sessionId).find((t) => eventId ? t.eventId === eventId : !!said && head(t.userQuery) === said);
    st(a).activeEventId = eventId;
    return r;
  };
  /** 接回旧进程开的那一轮: 频道与出处取它自己记下的。 */
  const adoptOpenRecord = (a: AttachState, r: { channel?: string; speaker?: string; from?: TurnFrom }): void => {
    const t = st(a);
    t.channelSeeded = true;
    t.pendingFrom = undefined;
    t.pendingChannel = undefined;
    t.channel = r.channel === undefined || r.channel === baseOfKey(a.target) ? undefined : r.channel;
    t.speaker = r.speaker;
    t.convFrom = r.from;
    t.replyTo = publicPeer(r.from);
    t.turnFromChat = t.turnFromChat ?? true;
  };
  /** 懒建一个无气泡 turn 的出处 / 频道结算: 有真人 CLI 输入行开头 → CLI 轮; 否则沿用上一轮。 */
  const settleLazyTurn = (a: AttachState): { fromCli: boolean; opened: string | undefined; from: TurnFrom | undefined } => {
    const t = st(a);
    // 出处继承: 有真人 CLI 输入行开头 → CLI 轮; 否则 (收口后的补写、peer 注入
    // 开出的轮) 沿用上一轮 —— 那些续写属于同一场对话, 不该改变可见性。
    const fromCli = t.pendingFromCli === true;
    t.pendingFromCli = false;
    t.turnFromChat = fromCli ? false : t.turnFromChat ?? true;
    const fresh = consumeFrom(a);
    const opened = consumeChannel(a, fromCli, fresh);
    const from = fresh ?? t.convFrom;
    return { fromCli, opened, from };
  };

  // ── 人那句 / 注入行露面: 认领印章, 接成活跃 turn ─────────────────────
  /** 人在聊天里说的那一句接成活跃 turn: 收掉在跑的那一轮, 频道与发话人取它自己的印章。
   *  `at` = 那一行落盘的时刻: 排队的那句从这一刻才开始被处理, 轮次的起点以它为准; 闲时当场接上就是投递那一刻。 */
  const activateDispatch = (a: AttachState, s: Seal, at = s.at): void => {
    const q = s.turn!;
    const t = st(a);
    // 先收旧轮、后改 event id: 收口的重复终稿判据读的是旧 event id。
    if (host.turnId(a) && host.turnId(a) !== q.turnId) host.closeTurn(a);
    t.activeEventId = s.eventId;
    s.activated = true;
    t.queryEpoch = (t.queryEpoch ?? 0) + 1; // WeCom 侧的新一轮同样是 query 边界
    t.turnFromChat = true;                  // 出处确凿: 这一轮有 frame, 群里就是它的主场
    t.pendingFromCli = false;               // 人改从聊天里说话了, 之前那条 CLI 输入不再是出处
    // 人说的这一轮没有同伴出处: 别的行认领了、还没开出轮的印章被这一句接管, 一并作废。
    t.pendingFrom = undefined;
    t.pendingBriefQuery = undefined;
    t.pendingChannel = { channel: s.channel ?? baseOfKey(a.target), speaker: s.speaker, at: Date.now() };
    consumeChannel(a, true, undefined);
    recordTurnStart({ id: q.turnId, target: a.target, sessionId: a.sessionId, cli: cliOf(a), initialModel: a.model || undefined, initialEffort: a.effort || undefined, cwd: a.runningCwd || undefined, userQuery: s.query.trim() || undefined, createdAt: at, ...channelFields(a), ...(s.rawQuery?.trim() ? { rawQuery: s.rawQuery } : {}) });
    host.openTurn(a, q);
  };
  /** 一句插话记进它插进的那一轮: 出处、频道、发话人都取它自己的印章 (没写频道 = 在 home 里开口)。 */
  const injectInto = (turnId: string, a: AttachState, s: Seal, ts: number): void =>
    recordTurnInject(turnId, { ts, body: s.query.trim(), ...(s.from ? { from: s.from } : {}), channel: s.channel ?? baseOfKey(a.target), ...(s.speaker ? { speaker: s.speaker } : {}) });
  /** `attachment.queued_command` 露面: 那句被正在跑的这一轮中途吃进去了。认领它的印章记成插话。
   *  人从聊天里说的那句 (印章带预建的轮) 不在这里认: 它已有自己的轮次记录。认不出 (人在 CLI 里
   *  忙时敲的) 不记 —— 说不清是谁、在哪个频道说的。 */
  const interject = (a: AttachState, said: string, ts: number, eventId?: string): void => {
    const turnId = host.turnId(a);
    if (!turnId) return;
    const s = takeSeal(a, said, (x) => !x.turn, eventId);
    if (s) injectInto(turnId, a, s, ts);
  };
  /** 一行注入露面了: 把它的印章落成下一轮的出处 / 频道。返回认领到的印章。`ts` = 那一行落盘的时刻。 */
  const bindLine = (a: AttachState, said: string, ts?: number, eventId?: string): Seal | undefined => {
    const s = takeSeal(a, said, undefined, eventId);
    if (!s) return undefined;
    if (s.turn) {
      if (!s.activated) activateDispatch(a, s, ts);
      return s;
    }
    const t = st(a);
    // 忙时贴进去、正在跑的那一轮还没出终句: 它是插进那一轮的话 (priority now), 那一轮的
    // 回复仍归原来那一方, 这句记成那一轮的一条插话。闲时贴进去的、或上一轮已经说完的, 才是新一轮的开头。
    const live = host.turnId(a);
    if (live && !host.concluded(a) && !s.fresh) { injectInto(live, a, s, Date.now()); return s; }
    if (live) host.closeTurn(a);
    t.activeEventId = s.eventId;
    const now = Date.now();
    t.pendingFrom = s.from ? { from: s.from, at: now } : undefined;
    // 没写频道的注入等同在 home 里开口: 印章就是全部出处, 不沿用上一轮的。
    t.pendingChannel = { channel: s.channel ?? baseOfKey(a.target), speaker: s.speaker, at: now };
    t.pendingBriefQuery = s.query;
    t.pendingBriefAt = ts;
    if (!briefMode(a)) {
      consumeChannel(a, false, consumeFrom(a));
      if (a.liveStream && !a.liveStream.closed) a.liveStream.dest = s.channel ?? baseOfKey(a.target);
    }
    return s;
  };

  // ── item 事件: 三种「用户行」的轮归属记账 ────────────────────────────
  /** 条目被本模块认领 (user_text 被印章认走): presenter 对它不再有话说。 */
  const claimed = (item: RenderItem): boolean => claimedItems.has(item);

  const onItem = (a: AttachState, item: RenderItem): void => {
    if (item.kind === "user_text" || item.kind === "user_query" || item.kind === "user_inject") st(a).openingOffset = undefined;
    if (item.kind === "user_text") {
      // 回显去重只认 60s 内的注入: 排在长轮后面的那一行露面时已经过期, 会被当成人在 CLI 里敲的。
      // 印章认得出就仍是那次注入 —— 不回显, 也不算 CLI 轮。
      if (bindLine(a, item.body.replace(/^> ?/gm, ""), item.ts, item.eventId)) { claimedItems.add(item); return; }
      // 对话边界 = 旧 turn 清算: 旧 turn 派发而未返回的前台 Agent/Task 作废 (presenter 在收到同一条 item 时做, 与下面的记账互不依赖)。
      const t = st(a);
      t.queryEpoch = (t.queryEpoch ?? 0) + 1;
      // 这一行是人在 CLI 里敲的 —— 它既是下一轮的 query, 也是下一轮的出处。
      // quiet (includeUser=false, 默认) 同样记: includeUser 只决定气泡渲不渲染,
      // 不决定详情页记不记 —— 聊天不再下发 CLI 轮之后, 详情页是唯一的落点。
      t.pendingBriefQuery = item.body;
      t.pendingBriefAt = item.ts;
      t.pendingFrom = undefined;
      t.pendingChannel = undefined;
      t.activeEventId = item.eventId;
      t.pendingFromCli = true;
      if (!briefMode(a)) consumeChannel(a, true, undefined);
      return;
    }
    if (item.kind === "user_inject") { interject(a, item.said, item.ts, item.eventId); return; }
    // 还有一轮等着懒建 (peer 注入先记了 pendingBriefQuery) 就换掉它; 否则这句话
    // 就是已开好的那一轮 (IM 侧说的, startBriefTurn 在注入前建好)。
    if (item.kind === "user_query") {
      // 同伴 / 定时注入的那一行: 问话就是印章里的原话 (不带信封)。
      const sealed = bindLine(a, item.said, item.ts, item.eventId);
      if (sealed && !sealed.turn) return;
      const turnId = host.turnId(a);
      if (st(a).pendingBriefQuery !== undefined || !turnId) { st(a).pendingBriefQuery = item.body; st(a).pendingBriefAt = item.ts; }
      // 只认同一句话: 轮次中途 CLI 里又粘了一张图, 不能改写正在跑的这一轮的问话。
      else recordTurnQuery(turnId, item.body, (prev) => cleanUserText(prev ?? "") === item.said);
    }
  };

  /** 轮归属的订阅方: 只吃 `item` 事件里的用户行。必须排在 presenter 之前 (presenter 读它记下的 query 轮次 / pending 格子)。 */
  const observer: SessionObserver = {
    name: "turns",
    on: (e) => { if (e.kind === "item") onItem(e.a, e.item); },
  };

  return {
    observer, claimed,
    init, activeEventId, setActiveEventId, queryEpoch, channel, speaker, replyTo, convFrom, isPrivate, replyChatId, channelFields, currentAsker, currentChannel,
    pushSeal, bootstrap, stampChannel, markInjected,
    takePendingQuery, seeded, findOpenRecord, adoptOpenRecord, settleLazyTurn,
    activateDispatch, consumeFrom, consumeChannel,
  };
};

export type Turns = ReturnType<typeof createTurns>;
