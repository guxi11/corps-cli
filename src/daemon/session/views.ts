// MirrorBridge 的窄视图 (设计 docs/design/architecture-target.md §2.4 / 步骤 7)。
//
// `MirrorBridge` 是 67 个成员的一个接口, 消费方却各只用其中几项。这里按角色把成员分成 7 块, 每个成员**恰好**归一块:
// 消费方声明「我要 SessionDirectory 的这三项」(`Pick<SessionDirectory, …>`), 而不是「我要整个 MirrorBridge」——
// 之后拆 index.ts / approval.ts (Quinn 的 P3) 时, 谁依赖会话层的哪一角, 看签名就知道。
//
// 只是类型层 + 一张键表: 运行时的 bridge 对象不变 (成员名一个没改), 视图是 `Pick`, 所以 `MirrorBridge` 本身天然满足每个视图。
// 守卫: 下面的 `_complete` 让「MirrorBridge 新增一个成员却没归任何视图」直接编译失败; 「一个成员归了两块 / 归了不存在的块」由
// tests/bridge-views.test.ts 对着真 startMirror 返回的对象查 (类型层查不出重复)。
import type { MirrorBridge } from "./types.js";

/** 每个视图的成员名。新增 / 搬动成员只改这张表。 */
export const VIEW_KEYS = {
  /** 「谁是谁」: 会话 / pane / 聊天的互查与目录。几乎所有路由都用。 */
  directory: ["targetForSession", "targetForPane", "sessionInfo", "inputSessionInfo", "hasAttach", "hasMirrorTarget", "chatTargets", "chatRoster", "resolvePeerTag", "transcripts", "getCwd", "knownCwd", "currentChannel", "currentAsker"],
  /** 「让它做事」: 注入 / 开关会话 / 打断 / 改模型。 */
  control: ["dispatch", "injectText", "newSession", "cloneSession", "killPane", "sleepPane", "takeover", "interruptPane", "setPendingCwd", "setModel", "setEffort", "armCharter"],
  /** 「它现在怎样」: 忙闲 / 在线 / 同伴 / 最近一轮说了什么 (只读)。 */
  status: ["isBusy", "idleNow", "idleVerdict", "parkedNow", "parkedOnPrompt", "inFlight", "refused", "untilIdle", "paneAliveFor", "paneState", "paneLive", "peers", "foreignPeers", "worldPeers", "peekTurns", "lastRecordAt", "stallOf", "lastActivity", "lastText", "lastReply", "replyToPeer"],
  /** 「直接动 pane」: 键入 / 开关窗口 / 原生 /clear / 原生弹窗。 */
  pane: ["submitPane", "revealPane", "retitlePane", "answerNativeModal", "hasLivePane", "humanAtTerminal", "clearContext", "verifyClearContext", "nativeClearSupport", "processIdentity", "usageOnPane"],
  /** 「回收」: index.ts 定时器按水位清闲置 / 超额 / 未出生的 pane。 */
  reaper: ["reapIdle", "reapOverflow", "reapUnborn"],
  /** 「装配与生命周期」: 绑定 / 状态快照 / 关停 / 构造后注入的几个回调。 */
  lifecycle: ["attach", "status", "shutdown", "restored", "setCharterProvider", "onSpawn", "onContextCut", "onRespawn"],
  /** 「卡片与气泡的钩子」: 审批 / 提问卡落地前后的 mirror 侧动作。 */
  cardHooks: ["onCardAction", "flushBeforeCard", "isOpenBubbleQuote", "terminateLiveStream"],
} as const;

export type ViewName = keyof typeof VIEW_KEYS;
type ViewOf<K extends ViewName> = Pick<MirrorBridge, (typeof VIEW_KEYS)[K][number]>;

export type SessionDirectory = ViewOf<"directory">;
export type SessionControl = ViewOf<"control">;
export type SessionStatus = ViewOf<"status">;
export type PaneOps = ViewOf<"pane">;
export type Reaper = ViewOf<"reaper">;
export type SessionLifecycle = ViewOf<"lifecycle">;
export type CardHooks = ViewOf<"cardHooks">;

/** 完整性守卫: MirrorBridge 的每个成员都在某个视图里 (漏一个 → `Uncovered` 非 never → 这行不过编译)。 */
type Covered = (typeof VIEW_KEYS)[ViewName][number];
type Uncovered = Exclude<keyof MirrorBridge, Covered>;
type Unknown = Exclude<Covered, keyof MirrorBridge>;
export const _complete: [Uncovered, Unknown] extends [never, never] ? true : { uncovered: Uncovered; unknown: Unknown } = true;
