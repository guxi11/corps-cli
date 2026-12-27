import type { ClearAttempt } from "../handoff.js";
import type { WSClient, WsFrameHeaders } from "@wecom/aibot-node-sdk";
import type { CardAction, ReplyHandle } from "../../shared/transport.js";
import type { TransportRegistry } from "../transports.js";
import type { Logger } from "pino";
import type { Config } from "../../shared/config.js";
import { type CliBackendName } from "../../shared/cli-backends.js";
import { type MirrorStore } from "../mirror-store.js";
import type { MirrorPorts } from "./ensure-pane.js";
import type { hasMirrorAskq, mootMirrorAskq, runMirrorAskqFlow, hasMirrorPlan, mootMirrorPlan, runMirrorPlanFlow, hasMirrorPicker, mootMirrorPicker, runMirrorPickerFlow } from "../approval.js";
import { type WakeTail } from "../notices.js";
import { type EffortSelectResult, type ModelScope, type ModelSelectResult } from "../model-select.js";
import { type Effort } from "../../shared/effort.js";
import { type IdleResult } from "../wait-idle.js";
import { type SubagentWatchHandle } from "../subagent-tail.js";
import type { Asker } from "../../shared/detail-store.js";
import type { TurnFrom } from "../detail.js";
import { type PeerInfo, type PeerReply } from "../peers.js";
import { type RenderItem, type TailHandle } from "./transcript.js";
import { type DispatchGuard, type InjectResult } from "./pane-io.js";
import type { QuotaReport } from "../quota.js";
import type { NativeModalAnswer } from "../../shared/native-modal.js";

// ── Public bridge API ─────────────────────────────────────────────────
/** 会话层读身份名册的五个问题 (index.ts 用 wizardStore() 实现; 测试用 NO_IDENTITY)。 */
export interface IdentityView {
  /** 这个 target 当前身份的出生令牌 (清理中途换了人就认得出)。 */
  birthTokenOf: (target: string) => string | undefined;
  /** `.name` 在 `base` 那个聊天里的化身 target (没有 → undefined; 名字有但没化身也是 undefined)。 */
  manifestationOf: (name: string, base: string) => string | undefined;
  /** 名册里有这个 target 吗。 */
  has: (target: string) => boolean;
  /** 名册里每个成员的 target。 */
  targets: () => string[];
  /** 名字 → 锚点 target。 */
  targetOfName: (name: string) => string | undefined;
}
export const NO_IDENTITY: IdentityView = { birthTokenOf: () => undefined, manifestationOf: () => undefined, has: () => false, targets: () => [], targetOfName: () => undefined };

export interface MirrorDeps {
  cfg: Config;
  log: Logger;
  /** 企微 client: 只剩一类用法 —— 非 brief 的 typewriter 流 (replyStream 非终态 / replyStreamWithCard, 契约 Placeholder 表达不了)。 */
  client: WSClient;
  /** 传输入口 (registry)。聊天出站一律走 `send` / `sendCard` (chat-gate 中间件: footer / 分页每页头尾 / 空消息 gate / 记账 / 等重连), 不直调传输的 send;
   *  `of(room)` 只用来取占位气泡 / 改卡这些「改一条已发出的东西」的能力。 */
  transports: Pick<TransportRegistry, "of" | "byId" | "send" | "sendCard">;
  store: MirrorStore;
  /** 轮终事件 (非 soft turn_end, 同 target 同轮一次): room 侧据此 hub.onIdle (wiring C)。 */
  onTurnEnd?: (target: string) => void;
  /** 身份级工作区 (新群引导给领主落的 workspace; "" = 没记)。newSession 在这个 target 还没有
   *  任何会话 / 绑定记录时用它, 压过聊天兜底与 cfg.wrc.cwd —— 哪条入口起的首个会话都一样。 */
  identityWorkspace?: (target: string) => string;
  /** 注入头 #hash8 → room 全 id (reload 接回一轮的频道; room 块创建晚于 bridge, 用惰性口)。 */
  roomOfHash?: (hash: string) => string | undefined;
  /** 这个 target 是不是新群引导化身 (一次性的, 丢了会话就放手绑定)。会话层不认识身份层 / 引导流程, 由 index.ts 注入; 缺省 = 都不是。 */
  isGuide?: (target: string) => boolean;
  /** 身份层 (wizard 名册) 的只读口: 会话层只问这五件事, 不 import wizard.ts (index.ts 注入; 测试可传 `NO_IDENTITY` = 名册未绑)。 */
  identity: IdentityView;
  /** approval 的 askq / plan / picker 三条 mirror 流程: 由 index.ts 注入 —— 会话层 (含门面) 不 import approval。 */
  approvalFlows: ApprovalFlows;
  /** 会话层碰外界的口子 (probePane / spawnTmuxClaude / inject) 的替身: 只给测试用, 缺省全是真的。 */
  ports?: Partial<MirrorPorts>;
  sendFrozen?: (channel: string, content: string, stream?: { frame: WsFrameHeaders; id: string }) => Promise<unknown>;
}

export interface MirrorDispatchArgs {
  eventId?: string;
  identity?: string;
  originalAt?: number;
  guard?: DispatchGuard;
  onSubmitted?: (r: InjectResult) => void;
  principal: string;
  text: string;
  /** Absolute paths to image files. Tmux mode pumps each via macOS clipboard +
   *  Ctrl+V (matches Claude Code's documented image paste path → image content
   *  block, NO Read tool turn). Spawn-mode falls back to `@<path>` prepended
   *  to text so the headless `claude --resume -p` reads the file at submit. */
  images?: string[];
  frame: WsFrameHeaders;
  streamId: string;
  /** 入站句柄 (HumanLine.handle): 占位气泡由它 open。 */
  handle: ReplyHandle;
  /** 人是在哪个公开频道 (群 / 单聊 base) 说的这句话。名字全局可达, 它不一定是
   *  target 的 home —— 本轮回复与卡片都回到这里。省略 = target 的 home。 */
  channel?: string;
  /** 发话人 `user:<userid>`。 */
  speaker?: string;
  /** P7-S3c ②: 信封/提醒尾部之前的原文 —— 与账本 human 行同一文本; strict 群的
   *  rolepage 入消息按它渲染 (口径与出气泡同源: 账本)。 */
  rawText?: string;
  /** 人引用了哪段话 (企微的引用只带文字): 剥掉名字头后的净正文; 人话行据它对回账本里被引用的那一行 (re)。 */
  quoted?: string;
  /** 人这句 @ 了机器人 (inbound 的 atBot 判据): 账本行记 mention:"bot" —— @ 了机器人的人话已有
   *  确定的接待者 (host / 被点名者), 不再交给 room 的 monitor 判决。 */
  mentionBot?: boolean;
  /** 人这句是否显式点了名 (`.name` / 引用了某 wizard 的话)。false = 裸消息: room 已有 live host 时投 host, 不把退群的接待人拉回来; 缺省 = 老行为 (自动入群)。 */
  named?: boolean;
  /** 这句从哪个信息源进来 (multi-source-binding §3.3): 落进承载 room 的行上写死; 缺省 = 本 room 主源。 */
  src?: string;
  /** 频道 room 的行所属帖子 id (与 src 正交)。 */
  post?: string;
}

export interface AttachArgs {
  sessionId: string;
  jsonlPath: string;
  target?: string; // optional override; falls back to cfg.wrc.mirror.pushChat || cfg.defaultChat
  /** tmux pane (e.g. `%5`); usually auto-discovered from caller's $TMUX_PANE. Empty → spawn-mode inject. */
  tmuxPane?: string;
  /** tmux session name (e.g. `corps-xxx`). Persisted so a reload can re-derive a fresh paneId for the same session. */
  tmuxSession?: string;
  /** Cwd the live pane is running in. Persisted so /pwd can show truth and
   *  /clear can detect mismatch. Empty → cfg.wrc.cwd. */
  cwd?: string;
  /** `--model` the pane was spawned with. `undefined` = carry over from the
   *  previous binding (a bare re-attach has no way to know it); `""` =
   *  explicitly the CLI's default, which is what a fresh `/new` means. */
  model?: string;
  /** `--effort` the pane was spawned with. Same carry rule as `model`, except
   *  that `/new` carries it too — effort is the wizard's, not the session's. */
  effort?: string;
  /** User-requested next cwd (carry-over on re-attach). */
  pendingCwd?: string;
}

export interface AttachResult {
  ok: boolean;
  reason?: string;
  sessionId?: string;
  jsonlPath?: string;
  target?: string;
}

export interface MirrorBridge {
  dispatch: (args: MirrorDispatchArgs) => Promise<void>;
  shutdown: () => void;
  attach: (args: AttachArgs) => AttachResult;
  status: () => {
    attached: boolean;
    mirrors: Array<{ sessionId: string; jsonlPath: string; target: string }>;
  };
  /** True if `principal` (e.g. "chat:xxx" / "user:xxx") is currently a mirror target — used by inbound gating to implicitly authorize talkback. */
  hasMirrorTarget: (principal: string) => boolean;
  /** Look up the mirror target (e.g. "chat:xxx") bound to a Claude sessionId. Used by approval to route cards to the originating WeCom chat. */
  targetForSession: (sessionId: string) => string | undefined;
  /** Look up the mirror target bound to a tmux pane id (e.g. "%20"). Pane id is
   *  stable across `/clear` (which rotates sessionId), so MCP tools whose env
   *  sessionId went stale after a clear can still resolve their own chat. */
  targetForPane: (tmuxPane: string) => string | undefined;
  /** 卡片点击 (neutral CardAction): 「查看详情」推工具详情 markdown; Codex hook 审查卡的 查看 / 授信 / 跳过。
   *  不认的 key 直接忽略。由 registry 的 sink.action 调。 */
  onCardAction: (a: CardAction) => Promise<void>;
  /** Returns full tool detail markdown for a turnId, or undefined if expired/unknown. */
  resolveToolDetail: (turnId: string) => { target: string; markdown: string[] } | undefined;
  /** Approval-click hook: finalize any open liveStream for this Claude sessionId
   *  so subsequent tool_use / tool_result items fall through to the debounced
   *  standalone path instead of growing the same bubble. No-op when no live
   *  stream exists. */
  terminateLiveStream: (sessionId: string) => void;
  /** Pre-card hook: drain any pending assistant text/tool markdown for this
   *  session and await the per-attachment FIFO so the card race never lets the
   *  vote/approval card overtake the "thinking" bubble. Resolves once all
   *  outbound mirror sends queued so far have hit WeCom. No-op when no
   *  attachment exists for the session. When `expect` is provided, polls
   *  `tail.drain()` until the assistant message containing that tool_use is
   *  observed in the jsonl (closes the race where Claude Code's flush trails
   *  the hook fire by tens-to-hundreds of ms). */
  flushBeforeCard: (
    sessionId: string,
    expect?: { toolName: string; toolInput: unknown },
  ) => Promise<void>;
  /** Inject text into an attached mirror without an originating WeCom frame.
   *  Used by `corps init` to fire a demo prompt right after auto-spawn so
   *  the user sees the full PreToolUse → approval card → assistant mirror
   *  loop end-to-end. Skips the live-stream/replyStream machinery — the tail
   *  pushes assistant output via the standalone path. */
  /** `channel`: 这一轮的回复发去哪个公开频道 (base); "" = 私聊, 回复不进任何群,
   *  只落 turn 记录; 省略 = target 的 home。 */
  injectText: (target: string, text: string, opts?: { from?: TurnFrom; speaker?: string; channel?: string; envelope?: string; eventId?: string; guard?: DispatchGuard; requireIdle?: boolean; noRespawn?: boolean; handoff?: ClearAttempt;
    /** 唤醒时才挂的提醒尾巴 (room-hub 按触发行算): 与名册增量同一道边界, pane 放行之后才渲染 / 记去重。 */
    tail?: WakeTail }) => Promise<InjectResult>;
  /** 原 pane 的原生清空事务; 已暴露的尝试只核验, 不重发。 */
  verifyClearContext: (target: string, clear: ClearAttempt) => Promise<boolean>;
  /** pane + 里面 CLI 进程的身份串 (`%0:<panePid>:<pid>`); 认不出 undefined。handoff 用它在 sid 抖动时确认仍是同一个进程。 */
  processIdentity: (target: string) => Promise<string | undefined>;
  clearContext: (target: string, attempt: ClearAttempt | undefined, submitted: (attempt: ClearAttempt) => void, guard?: () => boolean) => Promise<{ ok: boolean; reason?: string }>;
  /** 原地清空这件事在这个后端做不做得到、核验得了核验不了。做不到就在入口拒绝 (409,
   *  不落交接记录) —— 一次按下去却认不出结果的 /clear 只会留下一条假「restarting」墓碑。 */
  nativeClearSupport: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 这个 wizard 当前这一轮的频道: 人从哪个群叫的它 / 公开 peer 轮的频道;
   *  私聊轮 ""; 还没有过轮次 → home base。 */
  currentChannel: (target: string) => string;
  currentAsker: (target: string) => Asker | undefined;
  /** Send Esc to the live tmux pane bound to `target` — interrupts whatever
   *  Claude is currently doing (active generation / open prompt). No-op for
   *  spawn-mode attachments (no live TTY to interrupt).
   *
   *  `teardown: true` (what `/stop` passes) additionally does the tmux-free part
   *  FIRST: bump injectGen, drop the inject queue, and force-close every hanging
   *  bubble/stream. That path stays useful when tmux is the thing that's wedged,
   *  and reports `torndown` (bubbles closed) plus whether the Esc landed. */
  interruptPane: (
    target: string,
    opts?: { teardown?: boolean; guard?: () => boolean },
  ) => Promise<{ ok: boolean; reason?: string; torndown?: number; escOk?: boolean; escReason?: string }>;
  /** Tear the session down: Esc the pane, kill it, detach, and drop the
   *  persisted binding so nothing resurrects it. The chat auto-spawns a fresh
   *  session on its next message. */
  killPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Put a session to sleep: kill its pane but KEEP the persisted binding, like
   *  the pane cap's reap — the next inbound resurrects it via the dead-pane
   *  `--resume` path with its whole context (reap = asleep, /kill = dead). */
  sleepPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 会话最后一次真活跃的时刻: transcript 最后一条带 timestamp 的记录, 没有 (刚起) 才回落
   *  文件 mtime; 0 = 没有会话 / 读不到。不要直接用 mtime —— 闲置会话的 jsonl 会被外部碰新
   *  (见 peers.ts `lastRecordMs`)。 */
  lastActivity: (target: string) => number;
  /** Transcript 里最后一条真记录 (带 timestamp) 的时刻; 0 = 没有会话 / 还没写过 / 读不到。
   *  这是「这一轮还在前进」的判据 (room-hub 判忙升级); 不要改用 mtime —— 闲置会话的 jsonl
   *  会被外部碰新 (见 peers.ts `lastRecordMs`)。 */
  lastRecordAt: (target: string) => number;
  /** Pane cap: when more than `max` session panes are alive, kill the least
   *  recently active ones (transcript mtime) until the count fits, but KEEP
   *  the persisted binding — the next inbound resurrects it via the dead-pane
   *  `--resume` path (reap = asleep, /kill = dead). One `list-panes` answers
   *  both "alive" and "watched"; under the cap nothing else is touched. `skip`
   *  vetoes a target with a reason (task owners, pending approvals). Busy
   *  panes and windows a human is watching right now are passed over — so the
   *  count can stay above `max` when everything old is exempt. Panes in the
   *  daemon's own tmux session that NO binding points at (`orphans`) are
   *  unreachable leftovers: killed on sight, outside the count. */
  /** Idle reap (`wrc.mirror.idleReapMin`): kill every live session pane whose
   *  last activity — max(inject / tail item / turn end seen by this process,
   *  transcript mtime) — is older than `idleMs`, KEEPING the binding (same
   *  asleep-not-dead contract as `reapOverflow`). Same exemptions: `skip`
   *  vetoes (task owners, pending approvals), a window a human is watching, a
   *  pane mid-spawn or with an injection queued, and a busy pane (spinner
   *  footer). `idleMs <= 0` = off. Orphans are `reapOverflow`'s job. */
  reapIdle: (
    idleMs: number,
    skip?: (target: string, sessionId: string) => string | undefined,
  ) => Promise<{ reaped: string[]; skipped: Record<string, string> }>;
  reapOverflow: (
    max: number,
    skip?: (target: string, sessionId: string) => string | undefined,
  ) => Promise<{ reaped: string[]; orphans: string[]; skipped: Record<string, string> }>;
  /** Kill the panes of windows named after a wizard whose spawn never finished
   *  (a reload landed mid-spawn): in the daemon's own tmux session, window name
   *  `name` / `.name`, NO binding points at the pane, and the pane predates this
   *  process (anything younger is one of our own spawns, possibly reusing the
   *  freed name). No grace period otherwise — unlike `reapOverflow`'s orphans these
   *  are known-dead by name, so callers must only pass names nobody has re-claimed
   *  since. Returns the killed pane ids. */
  reapUnborn: (names: readonly string[]) => Promise<string[]>;
  /** Send a bare Enter to the live tmux pane bound to `target` — confirms a
   *  prompt / press-enter-to-continue, or submits the input box as-is. No-op
   *  for spawn-mode attachments (no live TTY). */
  submitPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 在 `target` 绑定的会话 pane 里直接跑 /usage 并抓面板 (本地面板, 不进模型上下文, transcript 不写行)。
   *  走与注入同一把 pane 输入锁; 没绑定 / 非 claude 后端 / pane 不在 / 忙 / 停在审批卡或弹窗 /
   *  输入框有未提交内容 / 面板没出来 → ok:false + 人话原因, 由调用方回落到专用 session。 */
  usageOnPane: (target: string) => Promise<{ ok: true; report: QuotaReport } | { ok: false; reason: string }>;
  /** Switch the most-recently-active attached tmux client to this session's
   *  pane (session + window + pane all selected) — the WeCom-side "show me
   *  the terminal" escape hatch. Fails with an attach hint when no tmux
   *  client is attached anywhere. */
  revealPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Relabel this session's tmux window to its current name (after a wizard rename),
   *  in the same `displayName` form the spawn/respawn paths label it with. */
  retitlePane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Does this Claude sessionId have a live tmux pane we could answer a native
   *  confirm on? Sync (map lookup only) — the aliveness probe happens in
   *  `answerNativeModal`. Approval uses it to decide whether the `.claude/**`
   *  guard can promise "card → we press the confirm for you". */
  hasLivePane: (sessionId: string) => boolean;
  /** Answer the native (non-hookable) permission confirm Claude Code raises
   *  after the hook returned allow — see shared/modal-pane.ts for why this is
   *  scoped to a just-approved call only. Polls up to `waitMs` for the confirm
   *  to appear, then presses the parsed one-shot "Yes". */
  answerNativeModal: (
    sessionId: string,
    opts: { waitMs: number },
  ) => Promise<NativeModalAnswer>;
  /** Cwd lifecycle for the chat-bound project path. `getCwd` returns
   *  `{ runningCwd, pendingCwd, defaultCwd }` so /pwd can render all three
   *  truthfully. `setPendingCwd` writes the user-requested next cwd into the
   *  store; `clearPendingCwd` is called by the bridge after a /new spawn lands. */
  getCwd: (target: string) => { runningCwd: string; pendingCwd: string; defaultCwd: string };
  /** 同 getCwd 的链路, 但**不回落默认目录**: 无附着 / 无记录 / 聊天级也没有 running → ""。
   *  迁移、盘点这类「推不出就是推不出」的调用方用它 —— 兜底目录被当成事实时, 一堆没附着
   *  过的身份会全被算成同一个 workspace。pendingCwd / defaultCwd 与 getCwd 同义。 */
  knownCwd: (target: string) => { runningCwd: string; pendingCwd: string; defaultCwd: string };
  setPendingCwd: (target: string, cwd: string) => { ok: boolean; reason?: string; runningCwd: string; pendingCwd: string };
  /** Detach + respawn a target's pane in `cfg.wrc.cwd` or its pendingCwd
   *  override. Used by /new to give the user a fresh claude in the bound
   *  project. Returns the new attachment result. */
  newSession: (target: string, windowName?: string, opts?: { model?: string; effort?: Effort; cwd?: string; silent?: boolean; systemPrompt?: string; guard?: () => boolean; preservePrevious?: boolean; sessionId?: string }) => Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; model?: string; modelWarning?: string; effort?: Effort }>;
  /** Spawn `target` as a CLONE of `parent`: a fresh pane launched with
   *  `--resume <parent sid>`, which the CLI forks — the child starts holding
   *  everything the parent had read, the parent is untouched. `inherit: false`
   *  (or a different cwd, which `--resume` cannot honor) degrades to a plain
   *  `newSession`; the reply says which happened via `inherited`. */
  cloneSession: (args: { parent: string; target: string; windowName?: string; cli?: CliBackendName; model?: string; effort?: Effort; cwd?: string; systemPrompt?: string; inherit?: boolean; bootstrap?: string; bootstrapFrom?: { from: TurnFrom; query: string }; guard?: DispatchGuard }) => Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; inherited: boolean; model?: string; modelWarning?: string; effort?: Effort }>;
  /** Install the wizard-identity provider. Every spawn path (`/new`, a dead-pane
   *  respawn, a clone) asks it for the target's charter and presses the result
   *  into the new process's system prompt, so identity is a property of the
   *  session rather than of the one code path that happened to create it. */
  setCharterProvider: (fn: (target: string, ctx?: { cwd?: string; cli?: CliBackendName }) => string) => void;
  /** 把宪章挂到 target 的首条注入上 (见 AttachState.charterPending): index.ts 的
   *  init 自动建会话在 attach 之后调它; /clear 与压缩后的记忆重挂也走它
   *  (现渲染, 带上此后的 roster / 记忆增量)。false = 这个 target 还没有附着。 */
  armCharter: (target: string, charter?: string) => boolean;
  /** Install the hook fired after a new session pane is up and attached
   *  (`newSession` / `cloneSession`). index.ts hangs the pane-cap sweep on it:
   *  the count only grows at a birth, so that is the only moment worth
   *  counting. Fire-and-forget — it never delays or fails the spawn. */
  onSpawn: (fn: () => void) => void;
  /** The session's conversation was cut while its charter (system prompt) stayed
   *  the birth-time one: `clear` = a true `/clear` (injected or typed in the TUI),
   *  `compact` = `/compact` or auto-compaction (a `compact_boundary` line in the
   *  transcript). index.ts hangs the self-memory catch-up on it. Fire-and-forget. */
  onContextCut: (fn: (target: string, cut: "clear" | "compact") => void) => void;
  /** Hard facts about one session — sessionId, transcript, cwd, backend, pane,
   *  and how full its context window is (prompt tokens of the last turn). */
  sessionInfo: (target: string) => { sessionId: string; jsonlPath: string; cwd: string; cli: CliBackendName; model: string; effort: string; tmuxPane: string; contextTokens: number } | undefined;
  /** 此刻是否有活的 attach (本进程正镜像它的 pane)。`sessionInfo().tmuxPane` 无 attach 时会回落到 store 里的旧 pane id
   *  (idle-reap / sleep 不碰 store), 只想知道「pane 还该不该在」的调用方 (room 看门狗) 要先问这个。 */
  hasAttach: (target: string) => boolean;
  /** Identity read from the session actually attached to the current input pane. */
  inputSessionInfo: (target: string) => { sessionId: string; jsonlPath: string } | undefined;
  /** Every target key of `target`'s chat (default + every `#tag`), live or
   *  merely persisted. Sync and cheap — the `peers` probe shells out to tmux,
   *  far too much for answering "is this tag taken". */
  chatTargets: (target: string) => string[];
  /** Sibling sessions of `target`'s chat (default + every `#tag`), each with
   *  liveness / busy / last-activity so an agent can see who else is working. */
  peers: (target: string) => Promise<PeerInfo[]>;
  /** Sessions in OTHER chats addressable by global wizard name or canonical target key. */
  foreignPeers: (target: string) => Promise<PeerInfo[]>;
  /** 每一个 wizard, 不分聊天、不问叫不叫得动 —— peers ∪ foreignPeers 再加上那些
   *  既没起名、tag 又不唯一因而**寻址不到**的会话。关系图要画的是这个世界的全貌,
   *  而"叫不动"是一种关系状态, 不是一条把它从图上抹掉的理由。 */
  worldPeers: (self: string) => Promise<PeerInfo[]>;
  /** Resolve a peer address to a target key. `""` → self's chat default;
   *  otherwise accept a global wizard name or complete canonical target key. */
  resolvePeerTag: (
    self: string,
    ref: string,
  ) => { ok: true; target: string; foreign: boolean } | { ok: false; reason: string; candidates?: string[] };
  /** Every chat the daemon knows — named ones plus any with a live/persisted
   *  session — with the target keys living in each. The cross-chat directory. */
  chatRoster: (self: string) => Array<{ base: string; name: string; self: boolean; targets: string[] }>;
  /** Last `n` rounds of `target`'s conversation (each = the ask + its newest
   *  answer text), read from its transcript — the only way a peer is read; the terminal
   *  is never scraped for content. `waiting` = tool calls left hanging while the
   *  session is idle, i.e. it is parked on an approval card / local prompt. */
  peekTurns: (target: string, n?: number) => Promise<{ ok: boolean; reason?: string; dialog?: string; busy?: boolean; waiting?: string[] }>;
  /** Mid-turn check for one target. False for cold/dead panes (nothing running). */
  isBusy: (target: string) => Promise<boolean>;
  /** Ready to take a new turn: its last turn has ended and it isn't parked on an
   *  approval prompt. Registry-first, pane as fallback. True for dead panes. */
  idleNow: (target: string) => Promise<boolean>;
  /** 这个 target 现在有没有活着的 pane。冷 (没绑定 / pane 已死 / 前台只剩 shell) = false —— 那不是一个
   *  「忙」的会话, injectText 会为它重生; room hub 靠这条区分「等它闲」与「直接贴 (会重生)」。 */
  paneAliveFor: (target: string) => Promise<boolean>;
  /** 此刻停在审批卡 / 本地弹窗上 (注册表说闲、transcript 悬着工具调用)。认不得的后端 = false。 */
  parkedNow: (target: string) => boolean;
  /** 此刻有在飞的工具调用 (tool_use 无 tool_result) —— 不关心会话状态: 工具执行期间
   *  transcript 不写行, room-hub 的判忙升级靠它区分「长工具调用」与「真卡住」。 */
  inFlight: (target: string) => boolean;
  /** 同步的忙闲: 只问注册表, 不抓 pane —— 给注入尾巴这种不能等的地方。认不得 = undefined。 */
  idleVerdict: (target: string) => boolean | undefined;
  /** Resolves the moment `target` turns idle (registry-event driven; pane polling
   *  only for backends without a registry). `aborted` is polled with the safety
   *  tick — a watcher whose reason went away must not hold timers for an hour.
   *  `confirm` = consecutive idle pane samples on the no-registry fallback (default 2). */
  untilIdle: (target: string, timeoutMs: number, opts?: { aborted?: () => boolean; confirm?: number }) => Promise<IdleResult>;
  /** Switch `target`'s live pane onto the model closest to `wanted` by driving
   *  its `/model` picker (see `model-select.ts`) — the same path a spawn takes.
   *  What landed is recorded on the attachment and in the store, so a respawn
   *  of this wizard comes back on it. `scope: "default"` additionally makes it
   *  the model every new session of that CLI starts on. */
  setModel: (target: string, wanted: string, scope?: ModelScope) => Promise<ModelSelectResult>;
  /** Same for reasoning effort, via the `/effort` slider's session-only key —
   *  never the user's default. Recorded so every respawn relaunches with it. */
  setEffort: (target: string, effort: Effort) => Promise<EffortSelectResult>;
  /** Every bound session's transcript, with its mtime (0 = not written yet).
   *  No tmux — a stat each. room_read folds a chat's history out of these. */
  transcripts: () => Array<{ target: string; jsonlPath: string; mtime: number }>;
  /** Latest assistant message of `target` — the handoff payload between agents. */
  lastText: (target: string) => string;
  /** `target` 在 `sinceMs` 之后最新的一条回复 (全文、保留换行); 没有 = ""。 */
  lastReply: (target: string, sinceMs?: number) => string;
  /** `target` 答 `fromName` 那一句的那段话 —— 按信封定位, 比 lastReply 严一档
   *  (见 peers.replyToPeer)。自动回执靠它分清「答我的」和「答上一件事的」。 */
  replyToPeer: (target: string, fromName: string, sinceMs?: number, turn?: string) => PeerReply | undefined;
  /** 这个 wizard 此刻有没有一个能用的 pane。回执投递前要问一句: 已经收工的
   *  wizard 不该为了接一份结论被重新拉起来。 */
  paneLive: (target: string) => Promise<boolean>;
  paneState: (target: string) => Promise<"live" | "missing" | "unknown">;
  /** Settles once the eager boot restore has re-attached every persisted binding —
   *  anything resumed across a reload (receipts) must not read targets before it. */
  restored: Promise<void>;
  /** Is the inbound `quoted` text a snapshot of `target`'s still-open outbound
   *  bubble (unfinished last stream)? Such a quote carries only transient
   *  chrome — the detail-link URL plus the latest real-time CoT/tool line —
   *  so the caller must keep just the routing tag and drop the body. */
  isOpenBubbleQuote: (target: string, quoted: string) => boolean;
}

export interface ToolEntry {
  toolUseId: string;
  name: string;
  input: unknown;
  result?: string;
}

/** Brief turn 的气泡 —— ack 时就把 `tag 详情链接 …` 写进去 (finish=false, 不关闭),
 *  所以从收消息那一刻起群里就有可点的详情页入口, 而不是一个纯文本占位。后续:
 *  正文到位 → 以 `链接 正文` 覆盖收口; 一直没正文 → hardTimer 兜底以
 *  `链接 仍在处理中…` 的中间结束语收口 (turn 已被顶替则纯链接)。
 *  hardTimer 兜底传输的占位窗口 (caps.placeholder.windowMs: 企微 ~6min stream, 到点强制收口; 微信「不需要到点收口」由它的 24h 表达)。
 *  气泡不再持有企微帧: `handle` 是传输 placeholder.open 回的可 JSON 往返句柄 (内容只有适配器懂); 开不了 (频道帖 / 窗口外 / 传输没有占位) = undefined,
 *  此后的刷新静默跳过、收口退回普通消息。 */
export interface BriefBubble {
  /** The injected round that currently owns this reply stream (changes on transfer). */
  owner?: string;
  source?: ActiveStream;
  expires?: number;
  pending?: Promise<unknown>;
  handle?: ReplyHandle;
  /** 开这个气泡的传输所在的 room (占位窗口 / cover / update 都问它的传输)。 */
  room: string;
  hardTimer?: NodeJS.Timeout;
  done: boolean;
}

/** turn 记录已建好、气泡已 ack 的 turn 载体 (turnId / 气泡 / slash 标记)。 */
export interface QueuedTurn {
  turnId: string;
  bubble: BriefBubble;
  isSlash: boolean;
}

/** 一次注入的印章 —— 这一行是谁说的、在哪个频道说的 (回复就去那里)。按行记, 在那一行
 *  真的出现在 transcript 里时才认领 (bindLine): 一个格子里先后盖章, 后一枚会顶掉前一枚,
 *  人在别人排着的回执之后开口就会把回执的出处偷走 —— 回复因此标给了错的人、发错了地方。 */
export interface Seal {
  eventId?: string;
  /** 那一行落盘后剥掉信封的样子 (cleanUserText, 同回显去重); 斜杠命令另有反引号形。 */
  keys: string[];
  at: number;
  /** 这一轮的问话 (不带信封的原话)。 */
  query: string;
  /** P7-S3c ②: 信封/提醒尾部之前的原文 (账本 human 行的 text) —— 激活排队印章建轮时带上。 */
  rawQuery?: string;
  from?: TurnFrom;
  channel?: string;
  speaker?: string;
  /** 贴进去那一刻对方闲着 —— 这一行必定开新的一轮; 忙时贴进去的可能插进了正在跑的那一轮。 */
  fresh: boolean;
  /** 人从聊天里说的那一句: dispatch 预建的 turn 与气泡, 行一露面就接成活跃 turn。 */
  turn?: QueuedTurn;
  /** 那一轮已经接上了 (dispatch 时对方闲着就当场接) —— 行露面时不再接第二次。 */
  activated?: boolean;
}

export interface ActiveStream {
  eventId?: string;
  pending?: Promise<unknown>;
  turnId: string;
  frame: WsFrameHeaders;
  streamId: string;
  /** Target key of the owning attachment. Duplicated onto the stream so
   *  flush/finalize can prefix outbound content with `.name` without
   *  threading `a` through every call site. */
  target: string;
  /** 本轮的频道 (AttachState.channel 的快照): 默认 wizard 在 home 不写头, 在别的群写。 */
  dest?: string;
  acc: string;
  lastSent: string;
  capped: boolean;
  closed: boolean;
  dead: boolean; // server rejected; subsequent items go to standalone
  flushTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  hardTimer?: NodeJS.Timeout;
  cardSent: boolean;
  tools: ToolEntry[];
  /** 本流内已追加过 tool_use/tool_result。规则 1: tool 之后的首个 text item
   *  截断当前 stream, 让最终文本回复落到独立 standalone 气泡。 */
  sawTool: boolean;
}

export interface AttachState {
  activeEventId?: string;
  openingOffset?: number;
  sessionId: string;
  jsonlPath: string;
  target: string;
  /** tmux pane (e.g. `%5`) of the live claude process; auto-discovered from $TMUX_PANE on attach. Empty → fall back to spawn-mode inject. */
  tmuxPane: string;
  /** tmux session name; kept so we can re-derive `tmuxPane` after a daemon reload (pane ids aren't stable across the daemon process). */
  tmuxSession: string;
  /** Cwd the live pane was actually spawned/respawned in (post-expandHome).
   *  Diverges from `pendingCwd` when the user has requested a switch but
   *  hasn't yet hit /new — /clear bridges the gap by upgrading to /new. */
  runningCwd: string;
  /** User-requested next cwd (set via the `set_workspace` MCP tool). Applied at
   *  next /new (or /clear → upgraded to /new). Cleared after the spawn. */
  pendingCwd: string;
  /** `--model` slug this pane runs on; "" = the CLI's default. Carried into
   *  every `--resume` respawn, so a wizard put on a model stays on it through
   *  a pane death — a fresh `/new` is the only thing that resets it. */
  model: string;
  /** `--effort` level this wizard runs at; "" = the CLI's default. Carried
   *  into every respawn, `/new` included. */
  effort: string;
  tail: TailHandle;
  liveStream?: ActiveStream;
  /** Per-attachment FIFO so standalone pushes from the same mirror stay ordered. */
  standalonePending: Promise<void>;
  /** Debounce buffer for the standalone fallback path. liveStream 活时为 undefined,
   *  fallback 落入时累积 item.body, debounce 窗口结束统一发出, 抑制工具调用刷屏。 */
  standaloneBuf?: { parts: string[]; timer: NodeJS.Timeout };
  /** 刚由 newSession 铸出的 pane —— TUI 只有 TUI_SETTLE_MS 那么大。首条 inject
   *  必须用冷启动时序,否则 paste 校验会在 TUI 抓到 pty 之前超时并重贴一次,
   *  两次 paste 最终都落进输入框 = 提示词重复。一次性,由第一次 dispatch 消费。 */
  justSpawned?: boolean;
  /** Inject generation. Bumped by `/stop` and by the inject watchdog. A job that
   *  hung inside tmux and wakes up minutes later compares its snapshot against
   *  this and bails — otherwise a recovering tmux server would suddenly paste a
   *  long-abandoned message into the pane. */
  injectGen?: number;
  /** 新 spawn 的 pane 在首次 inject 落地前会产出初始输出 (greeting / system),
   *  设为 true 时 onItem 全部吞掉, inject 成功后清除。 */
  muteUntilInject?: boolean;
  /** 待发的宪章 preamble: claude/codebuddy 的 spawn 不再 --append-system-prompt
   *  (冷启动实测 +1.4s), 宪章改由这个 pane 的**首条注入**顶在最前面带进去
   *  (`<system-reminder corps="charter">…</system-reminder>`, 见 charterPreamble)。
   *  挂上它的时机 = 一切「pane 里住进了一个还没读过宪章的会话」的时刻: newSession、
   *  死 pane 重生、/clear 与压缩后的重挂 (armCharter), 以及 reload 后按 transcript
   *  判据重建绑定 (attach → shared/charter-rearm.ts)。注入确认 ok 后由注入方清除;
   *  失败可重试的路径不清 —— 重投的下一条接着带。它同时落盘 (MirrorRecord.charterOwed,
   *  见 setCharterPending), 否则这个状态活不过一次 daemon reload。codex 不用: 它的
   *  宪章仍在 developer_instructions 里, 再贴一份是重复。 */
  charterPending?: string;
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
  /** Set only when a peer's input is activated by bindLine, never by a queued injection. */
  /** 本进程里 channel 是否已经定过 —— 没定过的续写轮从 turn store 接回上一轮的频道。 */
  channelSeeded?: boolean;
  /** Set when `/clear` was injected: the next user prompt will land in a fresh
   *  jsonl with a new sessionId. A watcher polls the project dir to migrate
   *  this attachment onto the new file. Cleared once migration completes or
   *  the watcher times out. */
  migrationWatcher?: { cancel: () => void };
  /** Armed alongside the `/clear` migration watcher. The dir-scan can only
   *  identify a rotation by "new transcript whose first user line is /clear",
   *  a signature EVERY chat's /clear produces — so when it can't attribute the
   *  file to this pane it stands down and leaves the rebind to the next
   *  inject's text fingerprint, which is pane-certain. `baseline` is the
   *  pre-clear file list, so the fingerprint search only considers transcripts
   *  born from that rotation. One-shot: consumed by the next inject. */
  clearRebind?: { baseline: Set<string> };
  /** Per-turn outbound state machine. undefined ≡ IDLE (no active turn)
   *  / STREAMING (a.liveStream is the source of truth in that phase).
   *  Set on dispatch when outboundDeferMs > 0; cleared on promote/exit. */
  outbound?: OutboundState;
  /** Recent tool_use signatures observed via onItem — `${name}|${stableJSON(input)}`.
   *  flushBeforeCard polls drain() until the to-be-approved tool's sig appears
   *  here, closing the race where the hook fires before Claude Code has
   *  finished flushing the assistant message (with its preceding text) to disk.
   *  Bounded ring; insertion order via Map iteration. */
  recentToolSigs: Map<string, number>;
  /** Brief 模式当前 turn 的 id (由 newTurnId 生成)。空 = 没有活跃 turn。
   *  brief 模式下所有 tool_use / tool_result / 中间 text 只写入 detail store,
   *  不发气泡; final text / turn_end 触发关闭 + finish 消息。 */
  briefTurnId?: string;
  /** Brief turn 的 loading 气泡 —— 起始以 "…" (finish=false) 挂住不关闭。turn 收口
   *  时才定最终内容: 无工具→直接把结论写进这个气泡; 有工具→写详情链接 (结论另发
   *  standalone)。hardTimer 兜底 WeCom ~6min stream 窗口, 到点强制收口。 */
  briefBubble?: BriefBubble;
  /** 本 turn 是否出现过工具调用 / 非 final 文本 —— 决定 skill_output 是当答案写进气泡
   *  还是当中间反馈独立发。详情链接本身与它无关: 气泡从 ack 起就带着链接。 */
  briefHadTool?: boolean;
  /** 本 turn 由 slash 命令 (/context…) 触发 —— 其 skill_output 即答案, 写进气泡而非 standalone。 */
  briefIsSlash?: boolean;
  /** 本 turn 的结论是否已经落地 (写进气泡或发了 standalone), 防止软收口重复推送。 */
  briefConcluded?: boolean;
  /** 本 turn 最近一条 assistant text。软收口没有"终句"标记, 收口时拿它当结论。 */
  briefLastText?: string;
  /** brief 气泡的 CoT 进度 —— 最新一条 thinking / 工具调用, 已压成单行。只在正文落地前
   *  覆盖气泡: 结论一到, 气泡被 `链接 正文` 整条替换掉, 进度不会残留在最终气泡里。 */
  cotText?: string;
  /** brief 气泡 CoT 进度的 tool 槽 —— 最新一条 tool_use 单行。展示优先级低于 cotText:
   *  flush 先取 cotText (assistant text/thinking), 没有新 text 才落它。 */
  cotTool?: string;
  /** CoT 进度的节流计时器 —— 每次刷新都是整条内容重发, 高频 thinking 不能 1:1 打上去。 */
  cotTimer?: NodeJS.Timeout;
  /** 最近一条已发上气泡的 CoT 进度行。cotText 是"待发"; 引用比对要看"已发" ——
   *  用户引用的是屏幕上定格的那行, 而非节流窗口里积压的下一条。 */
  cotLastSent?: string;
  /** 软收口的静默期计时器 —— 父 agent 自己的新产出到达即撤销 (见 SOFT_END_CANCELLERS)。 */
  softEnd?: NodeJS.Timeout;
  /** 欠着一次软收口: 最后一条 assistant 消息自称"写完了", 但还没确认这一轮结束。
   *  与 softEnd 分开记, 因为计时器会被各种**非父侧发言**的 item (tool_result /
   *  完成通知 / 平台注入的 user 行) 撤掉重排 —— 欠账不能跟着一起被抹掉, 否则
   *  子agent 一返回, 独白就永远等不到收口 (CLI 侧 turn 没有 hardTimer 兜底)。 */
  softOwed?: boolean;
  /** 上一次软收口尝试因账上有未返回的派发而被推迟。只有它为真时才用宽限窗口重排,
   *  普通一轮仍是 softTurnEndMsFor 的静默期。 */
  softDeferred?: boolean;
  /** query 轮次 —— 每条真实用户输入 (CLI 侧 user 行 / WeCom 侧新一轮) +1。平台注入的
   *  完成通知不计。重复终稿抑制以它为界: 同一轮次内的第二份近似终稿是重复投递。 */
  queryEpoch?: number;
  /** 最近一次真正投递出去的终稿正文 + 它所属的轮次/时刻。 */
  lastConcludedBody?: string;
  lastConcludedEpoch?: number;
  lastConcludedAt?: number;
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
  /** Subagent (Task/Agent 工具) 转录观察器 — tail `<sid>/subagents/agent-*.jsonl`,
   *  把子 agent 的执行过程记成带 agent 标记的 turn (chat detail 内联展示) 并驱动
   *  brief 气泡的实时进度行。随 attach/migrate 创建, detach/migrate 时停掉。 */
  subagentWatch?: SubagentWatchHandle;
  /** 本 attachment 已见的 subagent run。key = agentId (文件名去前缀)。 */
  subagents?: Map<string, { turnId: string; label: string; closed: boolean }>;
  /** 最近的 Task/Agent 工具调用入参 (prompt/type/description), 用于给 subagent
   *  turn 归属类型 — codebuddy 的 agent 文件没有 meta.json, 只能从父侧匹配。 */
  agentCalls?: Array<{ prompt: string; type?: string; description?: string; at: number }>;
  /** 父转录里已派发、尚未确认结束的 Agent/Task 调用 —— callId → 派发记录。软收口
   *  (fireSoftTurnEnd) 期间非空 = 有子agent 调用中, 不得把上一段文本当 final 正文收口。
   *
   *  结束信号按前台/后台分流 —— 这是本账本唯一的要害:
   *   • 前台 (默认): function_call_result 落回父转录 = 控制权回到主会话。codebuddy
   *     子转录文件没有结束标记, 这是唯一硬信号。
   *   • 后台 (run_in_background): result 是 spawn 句柄, 派发后 ~300ms 就回, 它**不是**
   *     结束信号。真正的结束是平台随后注入的完成通知 (skill_output.agentDone), 或
   *     OPEN_AGENT_TTL_MS 到期兜底。按 result 销账会让 guard 在它唯一被设计来防的
   *     场景里 100% 失效 —— 派发后的独白被当成终稿投出去。 */
  openAgents?: Map<string, { at: number; background: boolean; label: string; turnId?: string }>;
  /** True while a `/goal` is active (session-scoped Stop hook self-driving the
   *  model). Goal runs never emit a terminal stop_reason, so brief-mode's
   *  turn_end-gated flush would swallow the whole run into the turn store while
   *  WeCom stays silent. While set, onItem streams assistant text as progress
   *  standalone and drops per-tool bubbles (kept in the detail store). Set on the
   *  goal marker, cleared on the completing turn's turn_end. */
  goalActive?: boolean;
  /** 原生 picker 哨兵的去重指纹 = 上一次已处理 (代按后仍未消失 / 判为不可按 /
   *  已转审批卡) 的那一屏。屏幕内容一变自动重新评估; picker 消失时清除。审批卡
   *  在途期间的防重由 hasMirrorPicker 槽位负责, 不靠这枚指纹。 */
  pickerSentinelFp?: string;
}

// Mirror outbound state machine. See plan: defer stream open by N ms; flush
// buffered items as one standalone if a needs-approval tool_use shows up
// (so it lands BEFORE the approval card); resume with a fresh stream after
// the user clicks. Pure-text turns that complete inside the window collapse
// to a single standalone bubble — no typewriter wasted on a finished reply.
export type OutboundState =
  | {
      kind: "deferred";
      eventId?: string;
      buf: RenderItem[];
      frame: WsFrameHeaders;
      streamId: string;
      timer: NodeJS.Timeout;
    }
  | {
      kind: "awaiting_appr";
      eventId?: string;
      frame: WsFrameHeaders;
      streamId: string;
    };
/** approval 的三条 mirror 流程 (askq / plan / picker) 各三个入口: 由门面注入会话层 —— session/* 不 import approval, 环 mirror-bridge → approval → mirror-bridge 的去边。 */
export interface ApprovalFlows {
  hasMirrorAskq: typeof hasMirrorAskq; mootMirrorAskq: typeof mootMirrorAskq; runMirrorAskqFlow: typeof runMirrorAskqFlow;
  hasMirrorPlan: typeof hasMirrorPlan; mootMirrorPlan: typeof mootMirrorPlan; runMirrorPlanFlow: typeof runMirrorPlanFlow;
  hasMirrorPicker: typeof hasMirrorPicker; mootMirrorPicker: typeof mootMirrorPicker; runMirrorPickerFlow: typeof runMirrorPickerFlow;
}
/** 新开会话: `newSessionOnce` 的完整签名 (公开的 MirrorBridge["newSession"] 比它窄, 内部调用方 (clear / handoff 事务) 还用 handoffId 等字段)。 */
export type NewSession = (
  target: string,
  windowName?: string,
  opts?: {
    model?: string;
    /** Omitted = carry this wizard's recorded effort (a `/new` keeps it). */
    effort?: Effort;
    cwd?: string;
    silent?: boolean;
    systemPrompt?: string;
    /** Retain the current pane until the replacement is attached successfully. */
    preservePrevious?: boolean;
    /** Stable session identity for a durable replacement transaction. */
    sessionId?: string;
    handoffId?: string;
    /** Withdraw agent-created births before replacing or binding a pane. */
    guard?: () => boolean;
  },
) => Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; info?: string; model?: string; modelWarning?: string; effort?: Effort }>;
