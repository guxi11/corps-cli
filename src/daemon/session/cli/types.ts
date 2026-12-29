// AgentCli —— 后端 CLI 的行为适配 (架构迁移第 5 步, docs/design/architecture-target.md §2.2)。
//
// `CliBackend` (shared/cli-backends.ts) 仍是后端的**数据**描述 (路径 / flag / 转录归一化);
// 这里是它的**行为**: 怎么找会话、pane 上是哪个会话、何时算轮终、能不能原地 /clear……
// 放在 daemon 层而不是 shared/ —— 行为要碰 tmux / ps / 注册表, shared/ 不许依赖 daemon。
//
// 形状照 Transport 的做法: 能声明的用 caps 数据, 行为真不同的才是方法, 没有的能力是可选成员。
// 加第 4 族后端 = 加一个文件 + index.ts 的 FAMILIES 里注册一行; 会话层 (mirror-bridge.ts 与 session/ 下除 cli/ 之外)
// 不再出现后端名的字面量比较 (口径见 docs/design/architecture-target.md §4 步骤 5 的「分叉计数」)。
import type { CliBackend, CliBackendName } from "../../../shared/cli-backends.js";
import type { Logger } from "pino";
import type { ClearAttempt } from "../../handoff.js";
import type { AttachState } from "../types.js";
import type { Config } from "../../../shared/config.js";
import type { PsSnap } from "../pane-io.js";

export interface AgentCliCaps {
  /** 没有硬轮终信号时, 软收口挂多久的静默期确认 (config 的 `wrc.mirror.softTurnEndMs` 覆盖它)。
   *  claude / codex 有 end_turn / turn_duration 硬信号, 这个值只是兜底, 极少触发。 */
  turnEndQuietMs: number;
  /** 模型 / 推理强度写在与用量记录分开的行里 (codex turn_context), tail 要自己带着上下文补回去。 */
  modelRecord: "inline" | "separate";
  /** 本地对话框 (ExitPlanMode / AskUserQuestion) 完全不过 PreToolUse hook: mirror 得从转录里
   *  看到调用就自己发卡并代按。claude 系 hook 即时触发, 走这条会双重发卡。 */
  hookBlindDialogs: boolean;
  /** 宪章怎么送达: 首条注入的 preamble, 还是启动参数 (codex developer_instructions)。 */
  charter: "first-message" | "launch-arg";
  /** 图片进输入框的方式: clipboard = 剪贴板 + Ctrl+V; path-ref = `@<path>` 文本提及;
   *  verified-paste = 剪贴板 + Ctrl+V 且逐张核验输入框已收到 (冷 codex 会吞掉 C-v)。 */
  imageInput: "clipboard" | "path-ref" | "verified-paste";
  /** 原生权限确认归谁: pressable = daemon 可读屏代按; independent = 后端自己的沙箱审批流。 */
  nativeConfirm: "pressable" | "independent";
  /** 运行中切模型 / 推理强度是否可由 daemon 驱动 (读屏 + 选单)。 */
  liveModelSwitch: boolean;
  /** fork 之后子会话的身份: await-transcript = 等新转录出现再认; at-launch = 启动时 CLI 已回报 id。 */
  forkClaim: "await-transcript" | "at-launch";
  /** `--resume` 靠转录文件: 转录不在就该直接回绝。codex 的 rollout 由它自己的 app-server 备好, 不按路径 resume。 */
  resumeByTranscript: boolean;
  /** 启动期有一道 hook 信任审查 (codex): 与工具审批开关无关, 哨兵要照跑。 */
  hookReview: boolean;
}

/** 转录文件的最小引用。 */
export interface SessionRef { sessionId: string; jsonlPath: string }

/** SessionStart hook 落的 pane 映射: 这个 pane 里的 CLI 自己报上来的会话身份。 */
export interface StartedSession { sessionId: string; jsonlPath: string; cwd: string; pane: string; startedAt: number }

/** 没有活 TTY 时的一次性注入 (`--resume -p` / `exec resume`) 的输入。 */
export interface HeadlessSpec {
  cfg: Config;
  log: Logger;
  jsonlPath: string;
  sessionId: string;
  /** 原文 (斜杠命令判定 / codex 用它)。 */
  text: string;
  /** 把图片折成 `@<path>` 提及之后的正文 (没有剪贴板可用: spawn 模式贴不了图)。 */
  finalText: string;
  images: readonly string[];
  /** 会话的 target key: 决定一次性注入带哪些 skill (按所属传输挑, 见 session-skills.ts); 缺 = 只带不限传输的。 */
  target?: string;
}
/** 起子进程所需: 工作目录、argv、追加环境。备不齐 (codex 读不到 rollout / 钩子配置) = 拒绝, 不带病起。 */
export type HeadlessPlan =
  | { ok: true; cwd: string; args: string[]; env: Record<string, string> }
  | { ok: false; reason: string };

/** 原生 `/clear` 的结局 (与 MirrorBridge.clearContext 的返回同形)。 */
export type ClearOutcome = { ok: true } | { ok: false; reason: string };

/** 一次 `/clear` 事务里, 会话层交给适配器的现场。凡是会被重新赋值的状态 (事务凭证) 一律经函数读写, 不按值传。 */
export interface ClearSettleCtx {
  target: string;
  pane: string;
  /** 活的绑定对象 (会话 id / 转录路径 / 运行目录会随迁移变)。 */
  a: AttachState;
  pid: number;
  panePid: number;
  /** 当前事务凭证 (每次读都是最新的)。 */
  tx(): ClearAttempt;
  /** 记下认出的新会话并先于绑定落盘 (reload 只核验原生状态, 绝不再次清空)。 */
  confirm(nextSid: string): void;
  sameProcess(): Promise<boolean>;
  emptyComposer(): Promise<boolean>;
  /** codex 的 `/status` 读当前线程 id (只有 `statusCommand` 的后端有意义)。 */
  statusId(): Promise<string | undefined>;
  command(text: string, before?: () => void): Promise<boolean>;
  claimedByOthers(): Set<string>;
  migrate(nextSid: string, jsonlPath: string): void;
  displayName(): string;
  stateDir: string;
  log: Logger;
}

/** `/clear` 开始之前适配器给出的会话句柄: 怎么回答「现在是哪个会话」「还是同一个会话吗」、以及怎么等它清完。 */
export interface ClearSession {
  /** 清之前 pane 里是哪个会话 (认不出 = undefined)。`statusId` 是会话层的 `/status` 读数 (只有 `statusCommand` 的后端用它)。 */
  currentSid(statusId: () => Promise<string | undefined>): Promise<string | undefined>;
  /** 是否仍是 `sid` 那个会话, 且处于能收命令的状态。 */
  sameSession(sid: string): Promise<boolean>;
  /** 等原生 `/clear` 落地: 认出新会话 → 记凭证 → 迁移绑定。失败不重试。 */
  settle(ctx: ClearSettleCtx): Promise<ClearOutcome>;
}

/** 原生 `/clear` 事务里按后端分叉的部分 (见 session/clear.ts: 公共的命令提交 / 凭证 / 迁移留在那里)。 */
export interface NativeClear {
  /** 清完之后要靠 `/status` 读线程 id, slash 菜单会藏掉状态行 (codex)。 */
  readonly statusCommand: boolean;
  /** 原地 `/clear` 的准入: 清完之后我们认不认得出来。缺省 = 认得 (沿用原判据)。 */
  support?(a: Pick<AttachState, "tmuxPane" | "sessionId">, paneAlive: (pane: string) => Promise<boolean>): Promise<ClearOutcome>;
  /** 事务凭证里的进程指纹用的 pid (只有注册表说得准的后端有; 其余不带 pid)。 */
  identityPid?(pane: string): number | undefined;
  /** 清完之后核验: 进程还是原进程 + 会话是清空后那个。公共前置 (绑定 / pane / pane pid) 已在调用方查过。 */
  verify(clear: ClearAttempt, panePid: number): Promise<boolean>;
  /** pane 里这个 CLI 的 pid (`root` = pane 的 shell pid)。 */
  pidOnPane(pane: string, root: number): Promise<number | undefined>;
  /** 新起的 pane 里进程证据: 这个会话确实跑在这个 pane 的进程里 (workspace handoff 用)。 */
  evidencePid(pane: string, panePid: number, sessionId: string): Promise<number | undefined>;
  /** pane 里此刻的会话 id; **有这个成员 = workspace handoff 前要先核对 pane 里仍是原会话**。 */
  sidOnPane?(pane: string): string | undefined;
  /** 上次 daemon 在 tmux 起了稳定会话却没来得及 attach: 按持久的 spawnSid 把那个 pane 认回来。 */
  recoverSpawned?(spawnSid: string, transcriptFor: (sessionId: string) => string): Promise<{ pane: string; sessionId: string; jsonlPath: string } | undefined>;
  /** `/clear` 开始: 备好会话句柄; 这个后端此刻没法核验结果 = 拒绝 (一个按下去却认不出结果的 /clear 是纯破坏)。 */
  begin(pane: string, pid: number): Promise<({ ok: true } & ClearSession) | { ok: false; reason: string }>;
}

export interface AgentCli {
  readonly name: CliBackendName;
  /** 对应的数据描述 (路径 / flag / 归一化), 适配层不复制它。 */
  readonly backend: CliBackend;
  readonly caps: AgentCliCaps;

  // ① 转录定位
  /** 项目目录 `dir` 下属于 `absCwd` 的会话 (无序; 目录读不出 = 空)。 */
  sessionsIn(dir: string, absCwd: string): SessionRef[];
  /** 转录根 `root` 下 sid 的全部候选路径 (可能不存在, 调用方 stat)。 */
  findSession(root: string, sid: string): string[];

  /** `caps.liveModelSwitch` 为 false 时回给调用方的原因 (模型 / 推理强度各一句); 能切的后端不带。 */
  readonly liveSwitchRefusal?: { model: string; effort: string };

  // ④ 原生 /clear; 没有 = 这个后端的原生 /clear 完成与否核验不了, 会话层一律拒绝
  nativeClear?: NativeClear;

  // ③ 启动
  headless(spec: HeadlessSpec): Promise<HeadlessPlan>;

  // ② 活体身份
  /** 没有 SessionStart 映射的后端说不出 pane 上的会话 (它们走注册表 corps-session.ts)。
   *  **有这个成员 = 会话身份只认 SessionStart 报的, 不做按目录扫描的会话跟随 / 漂移重绑**。
   *  `stateDir` 缺省用进程里绑定的状态目录。 */
  sessionStartOnPane?(pane: string, stateDir?: string): StartedSession | undefined;
  /** 不进注册表的 CLI 进程 pid, 按进程命令名认 (codex 起在前台 bash 包装下); 注册表认得进程的后端不带。 */
  commandPids?(snapshot: Pick<PsSnap, "commands">): Set<number>;
  /** 转录里自带的轮生命周期说这个 pane 此刻闲 (true) / 忙 (false); 说不准 = undefined, 交给注册表 / pane。 */
  idleFromTranscript?(jsonlPath: string, pane: string): boolean | undefined;
  /** `idleFromTranscript` 只是旁证 (claude / codebuddy: 只会答「确定闲」, 轮终记录 + 无悬挂工具 + 静默): `idleVerdict` 取它,
   *  但 `idleNow` 不凭它跳过 pane 存活 / 弹窗 / 输入框检查。codex 的生命周期事件是硬信号, 不带这个标。 */
  readonly idleFromTranscriptSoft?: true;
  /** `caps.nativeConfirm` 为 independent 时回给调用方的原因: press = 代按被拒, modal = 读屏答复被拒。 */
  readonly independentConfirm?: { press: string; modal: string };
  /** 注入前认不出 pane 会话身份时回给调用方的原因。 */
  readonly paneIdentityMissing: string;
}
