# 目标架构: 会话核心 + 两个扩展点 (mirror-bridge 拆解)

> 状态: 已批准 (2026-12-27, 人在 a519e283.363 批准全套 7 步; lead = QuinnHill0, 架构审查 = UmaLane0)。范围: `daemon/mirror-bridge.ts` (8989 行) 及它带出来的
> `shared/cli-backends.ts` / `daemon/spawn-tmux.ts` 边界。行号以 `c2da2c7` 为准, 均为约数。
> 实数出处: VictorMiller0 的机械分析 `~/.corps/state/tmp/mb-analysis/report.md` (行段、分叉计数、依赖环、测试切片标志);
> 标「约 / 估」的仍是估算 (各步余量)。
> 约束: 外部路径 (`dist/mcp/relay.js`、`server.js`、bin、`hooks/*.sh`、服务模板)、状态目录、协议字段都不动。

## 0. 结论先行

- mirror-bridge 不是「一个太大的模块」, 是 **十来个模块住在一个闭包里**: 8989 行 = 模块级代码 3230 行 + `startMirror`
  一个函数 5658 行 (270 个内部声明 + 1002 行的返回对象), 闭包变量就是它们之间的全部接口; `MirrorBridge` 一个接口
  65 个成员 (其中约 45 个只有 index.ts 一个调用方); `AttachState` 一个结构 58 个字段、`a.<字段>` 访问约 987 处,
  其中只有 ≈17 个字段属于「绑定」本身。
- 真正的变化轴只有 **两条**, 只给这两条接口:
  1. **后端 CLI** (`AgentCli`): 已有 3 族 5 个名字 (claude / claude-internal / tclaude、codebuddy、codex),
     差异目前是 mirror-bridge 里的 75 处字面量分叉 (`"codex"` 49 · `"codebuddy"` 16 · `isClaudeFamily` 9 · `"tclaude"` 1),
     另有 spawn-tmux 12 处。
  2. **会话事件的订阅方** (`SessionObserver`): 一轮的开始 / 条目 / 结束 / 上下文切断 / 出生, 今天由 `onItem`
     直接调气泡、turn store、统计、宪章重挂、room 的 onIdle, 外加 4 个各写各的回调口
     (`onTurnEnd` / `onSpawn` / `onContextCut` / `setCharterProvider`)。
- 第三条轴 **传输** 已经有接口 (`shared/transport.ts`), 不新增, 只把 bridge 里的残留清掉
  (`client: WSClient`、`WsFrameHeaders`、`renderTemplateCard`、`sendFrozen`)。
- 其余全部是普通模块边界, 不造抽象 (清单见 §3)。
- 目标形态: 核心 `session/core.ts` ≈1200–1500 行; `daemon/mirror-bridge.ts` 留作 ≈100 行的装配门面
  (`startMirror` 名字与导入路径不变, 4 个导入方 (index.ts 值, inbound / wake-tail / approval 类型) 与 5 个测试零改动起步)。

## 1. 诊断

### 1.1 混在一起的职责 (按现状行段)

下表 A–L 是按职责的粗分; §4 的步骤表用 VictorMiller0 报告的细分编号 (M1–M15 模块级, S1–S20 闭包内)。
对应: A=M1 · B=M2/M4/M5 · C=M6–M12 · D=M13 · E=S2–S7 · F=S8–S9 · G=S10–S11 · H=S12–S13 · I=S14–S16 · J=S17–S18 · K=S19 · L=S20。

| # | 职责 | 行段 | ≈行数 | 闭包状态 | 性质 |
|---|------|------|------:|----------|------|
| A | 转录定位 / 会话发现 (`rankedJsonlsForCwd` `findJsonlBySid` `resolveSession`) | 104–284 | 180 | 无 | 后端相关 |
| B | 转录行模型 + `renderLine` + `startMirrorTail` | 285–1196 | 910 | 无 | 纯解析 + 一个 tail IO |
| C | pane IO: 屏幕解析 (输入框 / 弹窗 / 排队行)、探活、`injectViaTmux` / `injectViaTmuxText` / `injectViaSpawn`、图片粘贴、提交见证 | 1197–2594 | 1400 | 无 | tmux + TUI 细节, 部分后端相关 |
| D | 注入串行队列、`ps` 快照 | 2595–2671 | 80 | 模块级 Map | 基础设施 |
| E | 出站呈现状态机: brief 气泡 / CoT 进度 / 软收口 / 子 agent / goal / 非 brief 打字机流 / deferred / standalone, 以及 `onItem` 总分发 | 3332–5120 | 1790 | 重 | **历史堆积最重** |
| F | 绑定表与生命周期: `attach` / `detach` / `restoreFromStore` / 出生窗口 / 丢失通知 / respawn 熔断 | 5122–5680 | 560 | 重 | **核心** |
| G | 会话换身跟随: `/clear` 迁移、静默 fork 重绑、pane 漂移轮询 | 5740–6180 | 440 | 中 | 核心的从属 |
| H | cwd / 宪章挂载 / `newSession` / `cloneSession` | 6183–6720 | 540 | 中 | **核心** |
| I | 读侧: 名册 / peers / 忙闲 / parked / `untilIdle` / `peekTurns` | 6760–7165 | 400 | 只读 | 查询 |
| J | 原生提示: picker 哨兵、`answerNativeModal`、Codex hook 审查卡 | 7167–7655, 8562–8600 | 530 | 中 | 审批桥 + 后端相关 |
| K | 原生 `/clear` 事务 (`clearContext` / `verifyClear*` / `processIdentity`) | 7657–7987 | 330 | 轻 | 后端相关最密 (≈30 处分叉) |
| L | 对外对象里内联的大方法: `injectText` (125) / `dispatch` (350) / `flushBeforeCard` / `reapIdle` / `reapOverflow` / `reapUnborn` / `interruptPane` | 7988–8989 | 1000 | 重 | 核心 + 回收 |

### 1.2 真变化轴 vs 历史堆积

**真变化轴 (已经有多个实现)**
- 后端 CLI: A / C / G / H / J / K 里的分叉。`CliBackend` 今天只是「路径 + flag + normalize」的数据描述,
  行为差异 (怎么找会话、pane 上是哪个会话、何时算轮终、能不能原地 /clear、图片怎么贴、宪章走哪条路、
  fork 怎么认领、原生审批归谁) 没有落点, 所以每加一个后端都要在 75 处插 if。codex 接入就是这么长出来的。
- 传输: 已解决, 仅残留。
- 事件订阅方: E 段的 brief 与非 brief 两套呈现、turn store、stats、room hub, 都是同一条事件流的消费者。

**历史堆积 (不是轴, 是没收拾)**
- `dispatch` 与 `injectText` 各有一份「探活 → 熔断 → respawn → 重绑 → 挂宪章」(8224–8264 与 8806–8842,
  注释互相写着 "Same as dispatch")。应是一个 `ensurePane`, `dispatch` = `injectText` + 开气泡。
- 恒真桩: `eventOwned` / `bubbleOwned` / `receiptProgress` (3490–3492, 3975) 永远返回 true —— 已退役的
  回执路由留下的壳, 以及它们守着的分支。
- 非 brief 打字机流 (`openStream` / `flushStream` / `enterDeferred` / `promoteTo*` / `OutboundState`,
  ≈500 行): `wrc.mirror.brief` 缺省 true; [session.md](../dev/arch/session.md) (原 CLAUDE.md) 已声明「终句没有路由语义, 说话只走 room 工具」。
  它是 bridge 还握着 `WSClient` 的唯一理由。**去留是产品决定** (见 §6 待人定)。
- `AttachState` 把绑定 (≈17 字段)、轮归属 (印章 / 频道 / 出处, ≈13)、呈现 (气泡 / CoT / 软收口 / 子 agent, ≈28)
  摊在一个结构里, 任何函数都能改任何字段 —— 这是「拆不动」的真正原因, 不是行数。
- `MirrorBridge` 65 个成员一个接口: 直接拿它的只有 index.ts (全部)、inbound.ts (整个接口作参数, 实用约 12 个)、
  wake-tail.ts (已是 `Pick` 两个); 其余模块经 index.ts 包成 deps 间接用。所以「窄视图」的主要受益方是 index.ts 的拆分。
- **唯一的 import 环**: `mirror-bridge → approval → mirror-bridge`。去边是值 (`runMirror{Askq,Plan,Picker}Flow` /
  `hasMirror*` / `mootMirror*` 共 9 个符号), 回边只是 `import type { NativeModalAnswer }` (approval.ts:27) —— 运行时无环, 类型层有环。
- **反向耦合 (会话层向上够)**:
  - 值 import `wizard.js` (`wizardStore` `manifestationOf`) 与 `onboarding.js` (`isGuideManifestation`): 身份层概念, 只为
    `releaseLostGuide` / `restoreFromStore` 判「引导化身」;
  - approval 流程的 `drive` 回调 (4957–5020, 7563) 里直接调会话层的 `inject` / `confirmAskqSubmit` / `runTmux`;
  - `MirrorDeps` 的 4 个可选钩子 (`onTurnEnd` `identityWorkspace` `roomOfHash` `sendFrozen`) + 3 个事后 setter;
  - **index.ts:521 `{ ...bridge, dispatch: wrapper }`**: 上层用展开 + 同名覆盖把「人话先落 room 账本, 再进 pane」塞进
    inbound —— 人话的真入口其实在 index.ts 的这个匿名函数里, `bridge.dispatch` 只剩斜杠命令与账本之后的投递在用。
- **直接依赖一个具体传输适配器**: `renderTemplateCard` + `MIRROR_CARD_LIMITS` (34, 412, 3509) 来自 `daemon/transport/wecom/`,
  唯一用途是非 brief 流收口时的 `replyStreamWithCard`; 中立卡 `toolDetailCard` (M3) 本来就有。

## 2. 目标架构

```
                     ┌──────────────── daemon/mirror-bridge.ts (门面, 只装配) ───────────────┐
 inbound / room-hub ─►  session/core.ts        绑定表 · 生命周期 · 唯一注入门 · tail→事件     │
 tasks / handoff     │    ├─ session/inject.ts      串行队列 + ensurePane + 贴 / 交
 approval            │    ├─ session/pane-io.ts     tmux 屏幕读写、探活 (普通模块)
                     │    ├─ session/transcript.ts  行模型 · renderLine · tail (普通模块)
                     │    ├─ session/rebind.ts      /clear 迁移 · fork 重绑 · 漂移
                     │    ├─ session/reap.ts        idle / overflow / unborn
                     │    ├─ session/status.ts      忙闲 · peers · 名册 (只读)
                     │    ├─ session/native-prompts.ts  picker 哨兵 · 代按确认
                     │    └─ session/clear.ts       原生 /clear 事务
                     │
                     │   扩展点 ①  AgentCli        ◄── shared/cli/{claude,codebuddy,codex}.ts
                     │   扩展点 ②  SessionObserver ◄── turns.ts · presenter/brief.ts · detail · stats · room onIdle
                     │   (已有)     Transport       ◄── daemon/transport/*
                     └────────────────────────────────────────────────────────────────────────┘
```

### 2.1 核心 (`session/core.ts`) 只做四件事

1. **绑定表**: `target ↔ sessionId ↔ jsonlPath ↔ pane`, 内存两张 Map + `MirrorStore` 落盘; 懒恢复。
2. **生命周期**: attach / detach / new / clone / respawn / sleep / kill, 出生窗口, 熔断。
3. **唯一注入门** `inject(target, text, opts)`: 权限 guard → `ensurePane` → 宪章前缀 + 尾巴 → 串行贴交 →
   回 `InjectResult`。`dispatch` (人话) 是它加「预建一轮 + 开占位」的薄包装。
4. **tail → 事件**: 每个绑定一个 tail, 归一化后的条目变成 `SessionEvent` 发给 observers。核心自己不认识气泡。

核心持有的每会话状态只剩绑定那 ≈17 个字段; 其余状态归拥有它的 observer, 用自己的 `Map<sessionId, …>` 存。

### 2.2 扩展点 ① `AgentCli` —— 后端适配

放 `shared/cli/types.ts`; 现有 `CliBackend` 的数据字段原样并入 (它是这个接口的前身, 不是另起一套)。

> **步骤 5 实际落点与形状 (与下面的草图不同处)**: 落在 `daemon/session/cli/{types,claude,codebuddy,codex,index}.ts` 而不是 `shared/cli/` —— 行为要碰 tmux / ps / 会话注册表 (`daemon/corps-session.ts`、`pane-io.ts`), `shared/` 不许依赖 daemon。`CliBackend` 没有「并入」: 它仍是数据描述 (路径 / flag / 转录归一化), `AgentCli.backend` 引用它, 适配器只加行为 (这样 `shared/` 里读 `CliBackend` 的一堆调用点不用动)。caps 实立 10 项 (`turnEndQuietMs` · `modelRecord` · `hookBlindDialogs` · `charter` · `imageInput` · `nativeConfirm` · `liveModelSwitch` · `forkClaim` · `resumeByTranscript` · `hookReview`); 方法实立 `sessionsIn` / `findSession` / `headless` / `nativeClear?` + 可选的 `sessionStartOnPane?` / `commandPids?` / `idleFromTranscript?` / `independentConfirm?` / `liveSwitchRefusal?` / `paneIdentityMissing`。草图里的 `launch` / `claimFork` / `trustPrompts?` (spawn-tmux 一侧) 与统一的 `sessionOnPane` / `idleVerdict` 没立, 原因见步骤 5 一行末尾的「已落」。
形状照 `Transport` 的做法: **能声明的用 caps 数据, 行为真不同的才是方法, 没有的能力是可选成员**。

```ts
export interface AgentCliCaps {
  /** 轮终信号: hard = 转录里有硬标记; soft = 只有「这条写完了」, 核心挂静默期确认。 */
  turnEnd: { kind: "hard" } | { kind: "soft"; quietMs: number };
  /** 宪章怎么送达: 首条注入的 preamble, 还是启动参数 (codex developer_instructions)。 */
  charter: "first-message" | "launch-arg";
  /** 图片进输入框的方式。 */
  imageInput: "clipboard" | "path-ref" | "verified-paste";
  /** 原生权限确认归谁: pressable = daemon 可代按; independent = 后端自己的审批流 (codex 沙箱)。 */
  nativeConfirm: "pressable" | "independent";
  /** 运行中切模型 / effort 是否可由 daemon 驱动。 */
  liveModelSwitch: boolean;
}

export interface AgentCli {
  readonly name: CliBackendName;
  readonly label: string;
  readonly bin: string; readonly homeDir: string; readonly projectsDir: string;
  readonly caps: AgentCliCaps;

  // 转录 (现: mirror-bridge 140–190, cli-backends normalize*, shared/codex.ts)
  sessionsIn(cwd: string): SessionRef[];                 // 新→旧
  findSession(sid: string): string | undefined;
  normalize(raw: unknown): NormalizedTranscriptLine | null;

  // 启动 (现: spawn-tmux spawnTmuxInner 12 处分叉, mirror-bridge 2455–2492)
  launch(spec: LaunchSpec): LaunchPlan;                  // argv + env + 预备动作 (codex app-server 建线程)
  headless?(spec: HeadlessSpec): LaunchPlan;             // `--resume -p` / `exec resume`
  /** fork 之后怎么认领子会话: claude 等新转录出现, codex 启动时已拿到 id。 */
  claimFork(parent: SessionRef, launched: LaunchResult, dir: string): Promise<SessionRef | undefined>;

  // 活体身份 (现: 1774–1830, 5587, 6135, 6843, 6874, 7228, 7761–7819)
  sessionOnPane(pane: string, ps: PsSnap): Promise<LiveRef | undefined>;   // {sid, pid, transcript?}
  idleVerdict(ref: SessionRef): boolean | undefined;     // 注册表 / rollout; 认不得 = undefined

  // 可选能力
  nativeClear?: NativeClear;                             // 现: 7657–7987 的三套核验
  trustPrompts?(pane: string, cwd: string): Promise<boolean>;   // 现: spawn-tmux answer*Trust
  hookReview?: HookReview;                               // 现: 7167–7460, 只有 codex 有
}
```

- **谁实现**: `shared/cli/claude.ts` (一个工厂出 3 个名字)、`codebuddy.ts`、`codex.ts`; `shared/cli/registry.ts`
  保留现有 `bindCliBackends` / `backendForPath` / `activateBackend` 的语义 (路径即判别式, 不改)。
- **谁调用**: core / inject / rebind / clear / native-prompts / spawn-tmux。
- **验收判据 (可 grep)**: `shared/cli/` 之外不再出现 `=== "codex"` / `=== "codebuddy"` / `isClaudeFamily(` ——
  与「品牌字面量只许出现在 brand-ids.ts」同一种纪律。加第 4 族后端 = 加一个文件 + 注册一行。

### 2.3 扩展点 ② `SessionObserver` —— 会话事件

```ts
export type SessionEvent =
  | { kind: "attached";    s: SessionRef; target: string; fresh: boolean }
  | { kind: "injected";    s: SessionRef; target: string; text: string; seal: InjectSeal }   // 贴交确认之后
  | { kind: "item";        s: SessionRef; target: string; item: RenderItem; raw: string }    // 归一化后的转录条目
  | { kind: "turn-end";    s: SessionRef; target: string; soft: boolean }
  | { kind: "context-cut"; s: SessionRef; target: string; cut: "clear" | "compact" }
  | { kind: "rebound";     from: SessionRef; to: SessionRef; target: string }
  | { kind: "detached";    s: SessionRef; target: string; reason: string };

export interface SessionObserver {
  readonly name: string;
  on(e: SessionEvent): void;          // 同步、不抛 (核心包 try/catch, 一个订阅方坏了不影响别的)
}
```

- **谁调用**: 只有 core, 按**注册顺序**同步派发 (顺序是契约的一部分: `turns` 必须先于 `presenter`)。
- **谁实现** (全部是今天 `onItem` 里已有的代码搬家, 不是新功能):
  1. `session/turns.ts` — 轮归属: 印章 / `bindLine` / 频道 / 出处 (现 4077–4250)。同时对外答 `currentChannel` / `currentAsker`。**4b 已落**, 见 §4 步骤 4。
  2. `daemon/presenter/brief.ts` (**实际落点 `daemon/session/presenter/brief.ts`**, 4a/4b 已落) — 占位气泡、CoT 进度、软收口、子 agent、goal (现 E 段大半)。只依赖 `turns` 的查询口与 `TransportRegistry`。
  3. `detail` / `stats` 的记录调用 (现散在 onItem 里的 `recordTurn*` / `recordStatsLine`)。
  4. index.ts 里的 `hub.onIdle`、pane cap 清点、压缩后记忆重挂 —— 取代 `onTurnEnd` / `onSpawn` / `onContextCut` 三个 setter。
- 不做的事: 没有优先级、没有异步管线、没有否决权、没有动态装卸。就是一个数组。

### 2.4 门面与窄视图

`MirrorBridge` 不再是一个 65 成员的接口, 而是几块按角色的对象的交集; 消费方用 `Pick` 声明自己要的那几项
(`MirrorDeps.transports` 今天已经这么写):

| 视图 | 方法 (现有名字不改) | 主要消费方 |
|------|---------------------|-----------|
| `SessionDirectory` | `targetForSession` `targetForPane` `sessionInfo` `hasAttach` `chatTargets` `chatRoster` `resolvePeerTag` `transcripts` `getCwd` `knownCwd` | 几乎所有路由 |
| `SessionControl` | `dispatch` `injectText` `newSession` `cloneSession` `killPane` `sleepPane` `interruptPane` `setPendingCwd` `setModel` `setEffort` `armCharter` | inbound / room-hub / tasks / handoff |
| `SessionStatus` | `isBusy` `idleNow` `idleVerdict` `parkedNow` `inFlight` `untilIdle` `paneAliveFor` `paneState` `peers` `worldPeers` `peekTurns` `lastRecordAt` | room-hub / watchdog / route / stats |
| `PaneOps` | `submitPane` `revealPane` `retitlePane` `answerNativeModal` `hasLivePane` `clearContext` `verifyClearContext` `processIdentity` | approval / handoff / 斜杠命令 |
| `Reaper` | `reapIdle` `reapOverflow` `reapUnborn` | index.ts 定时器 |

**§1.2 各项耦合的归宿**

| 现状 | 归宿 | 在哪一步 |
|------|------|---------|
| 环 `mirror-bridge → approval → mirror-bridge` | `NativeModalAnswer` 类型移到 `shared/native-modal.ts` (回边消失); `session/native-prompts.ts` 与 `presenter/brief.ts` 不 import approval, `runMirror{Askq,Plan,Picker}Flow` / `hasMirror*` / `mootMirror*` 由门面作为一个 `ApprovalFlows` 参数注入 (去边消失) | 2 |
| approval `drive` 回调直调 `inject` / `confirmAskqSubmit` / `runTmux` | 改为只拿 `PaneOps` 上的具名方法 (`answerAskq` / `pressPicker`), 不再持有会话层闭包 | 2 |
| 值 import `wizard.js` / `onboarding.js` | 并入 `MirrorDeps` 的一个谓词 `isGuide(target)` (与已有的 `identityWorkspace` 同类), 会话层不再认识身份层 | 2 |
| index.ts:521 `{...bridge, dispatch}` 覆盖 | 取消展开覆盖: inbound 的参数改为显式 `{ humanLine, slash } & Pick<…>`; `humanLine` (账本先行) 是 index.ts 里一个具名函数 `daemon/human-door.ts`, `slash` 才是 `SessionControl.dispatch`。同名不同义的方法不再存在 | 3 (与去重注入同步) |
| `onTurnEnd` / `onSpawn` / `onContextCut` / `setCharterProvider` | 前三个 → observer; `setCharterProvider` → `MirrorDeps.charterOf` (构造期给, 用惰性函数解决先后) | 4 |
| `renderTemplateCard` / `MIRROR_CARD_LIMITS` / `client` / `sendFrozen` | 随非 brief 流的决定: 退役则一并删除 (**步骤 6 已按此删除**, 会话层现在零引用; `responseTracker.sendFrozen` 留在 `last-response.ts`, 已无调用方); 保留则 `presenter/stream.ts` 只发中立 `toolDetailCard`, 渲染与「不截断」上限归企微适配器 (`Placeholder.cover` 增一个可选 `card` 参数) — 未采纳 | 6 |
| M3 卡 builder (`toolDetailCard` `hookReviewCard*`) | `toolDetailCard` → `presenter/cards.ts`; `hookReviewCard*` → 随 codex `hookReview` 进 `shared/cli/codex.ts` 旁的 `daemon/session/codex-hook-review.ts` | 4 / 5 |

## 3. 刻意不抽象

| 不做 | 理由 |
|------|------|
| 终端复用器接口 (`Multiplexer` / `PaneHost`) | 只有 tmux 一个实现, 屏幕解析 (输入框 / 弹窗 / spinner) 与 TUI 版面强耦合, 抽出来的接口只会是 tmux 命令的同义改名。`pane-io.ts` 是普通模块, 真要换宿主时换这个模块。 |
| 注入策略接口 (tmux 贴 vs headless `-p`) | 两条路是「有 TTY / 没 TTY」的退化关系而非并列实现, 一个 `if (!pane)` 足够。 |
| 存储接口 / 仓储层 | `MirrorStore` 已是 json-map; 账本有自己更严的写法 (fsync 追加), 不统一; 原先的 plan 日志已并入账本 (计划 = 自派 duty)。 |
| DI 容器 / 插件动态加载 / 插件清单 | 后端与 observer 都是编译期已知的少数几个, 装配就是门面里的十几行。 |
| 事件总线 (主题 / 通配 / 异步) | 一个类型化事件 + 一个有序数组。总线会把「顺序是契约」变成隐式。 |
| 把 `onItem` 重写成形式化状态机 (xstate 之类) | 软收口 / 子 agent / goal 的规则是现场修出来的, 重写等于重踩; 先搬家划清状态归属, 状态机化留到有第二个呈现器时再议。 |
| observer 的否决 / 改写权 | 审批已有自己的门 (hook + approval), 不在事件流里再开一道。 |
| 按后端拆 `renderLine` | normalize 已把三种方言压成一种形状, `renderLine` 只认归一化后的行 —— 这个抽象已经对了, 不动。 |
| 为 index.ts / approval.ts 另立「框架」 | 它们的拆分 (Quinn 的 P3) 按本文的窄视图做普通模块切分即可。 |

## 4. 迁移路径

每步: 行为不变、单独合并、单独回滚; 验收 = `npm run typecheck` + `npm run build` + §4.0 的行为清单。
旧的按源码文本切片的测试**不为其留兼容**: 哪一步搬走了它切的那段, 就在那一步把其中仍有价值的断言改写为
对新模块导出函数的行为断言, 其余删除。

### 4.0 前置 (单列): 立行为验收, 替掉源码切片

1. **重放夹具** `tests/support/replay.ts`: 把一份真实转录 (各后端各取 2–3 份, 脱敏) 逐行喂给 tail, 用假的
   `TransportRegistry` + 假 detail 记录器录下「出站调用序列 + turn 记录序列」, 存成 golden。这是 §4 步骤 4 的 oracle,
   也是切片测试里有价值断言的新家 (renderLine、软收口、子 agent、印章认领)。
2. **冒烟清单** (人或执行者在 reload 后手动走, 每个可用后端一遍): 收发一轮 · 审批卡三种结果 · room 唤醒冷 / 热成员 ·
   死 pane 重生 · `/new` · `/clear` 后续注入 · clone · reload 后恢复绑定 · 熔断不误触。
3. 切片测试逐个定去向 (下表)。基线 (c2da2c7, QuinnHill0 d691f23c.6): 252 过 / 6 败 —— 各步以「不新增失败」为准,
   既有的 6 个失败不归本方案修。

**切 mirror-bridge.ts 源码的测试 (15 个文件, 约 30 个起止标志)**。这些测试靠字面字符串 (缩进、注释原文) 定位,
并用 `new Function(...Object.keys(env), code)` 注入局部变量名, 所以片段里的**自由变量名也是它们的契约** —— 任何搬家都会断,
因此不逐步维护, 在片段所属的那一步一次性改写或删除。

| 测试 | 切的片段 (起 → 止) | 所属 | 去向 | 步 |
|------|--------------------|------|------|---|
| pane-liveness | `type PaneLiveness =` → `/** 沿 ps 快照从某个 pid` | M10 | 改写: import `pane-io.paneLiveness`, 注入假 `runTmux` | 1 |
| spawn-breaker | `const retireShellPane = async` → `// Recover only an exact SessionStart` | M10 | 改写: import `pane-io.retireShellPane` | 1 |
| pane-delivery | `const inject = async (` → `// ── Per-session injection queue`; `injectText: async (` → `interruptPane:` | M12 / S20 | 前半改写 import `inject.inject` (步 1); 后半并入重放夹具的「注入门」用例 (步 3) | 1 / 3 |
| workflow-transport | `const injectViaTmuxText =` → `const injectViaSpawn =`; `const newSessionOnce` → `// ── Clone`; `const cloneSessionOnce` → `/** 一个会话此刻的硬事实`; `const restoreFromStore` → `// We re-attach lazily on demand too` | M12 / S12 / S13 / S9 | `injectViaTmuxText` 部分改写为 import (步 1); 其余三段是「源码里有没有某调用」式断言, 删, 行为由冒烟清单的 new / clone / reload 恢复覆盖 | 1 / 2 |
| maintenance-scheduler | `const maintenance = createKeyedScheduler(4);` → `const pickerTimer =`; `const pressModalIndex = async (` → `// 「聊聊这个」` | S17+S18 / M8 | 改写: `createNativePrompts(table, deps)` 导出 `tick`, 直接驱动; `pressModalIndex` import 自 `pane-io` | 2 |
| idle-reap | `reapIdle: async (idleMs, skip)` → `reapUnborn:`; `const putDownPane` (+800 字符); `const peerInfoOf` → `const byRecent`; `const hanging = (` → `const parkedNow`; 另切 index.ts 的 `idleSweep` / `reapVeto` | S20 / S14 / S16 / S15 | 改写: `createReaper(table, deps).reapIdle` 与 `status.hanging` 真函数; index.ts 那两段随 P3 处理 | 2 |
| mirror-restore-identity | `const restoreFromStore` → `// We re-attach lazily on demand too`; `reapOverflow:` → `submitPane:` | S9 / S20 | 改写: 临时 store + 假 pane 快照, 调 core 的 restore 与 `reaper.reapOverflow` | 2 |
| fresh-session-rebind | ① `reapOverflow:` → `submitPane:` ② `const birthInFlight = new Map` → `const sidsClaimedByOthers` + `boundOrRestored` ③ `injectText:` → `if (!a) return unattachedVerdict(` ④ `dispatch: async ({ principal` → `本聊天还没有会话` | S9 / S20 | 改写: 出生窗口抽成 `session/birth.ts` 的小对象单测 (步 2); ③④ 并入「注入门」用例 (步 3) | 2 / 3 |
| project-dir-symlink | `const releaseLostGuide` 起 500 字符 + 全文正则 | S9 | 改写: `isGuide` 改为注入谓词后, 测 restore「引导化身丢失即放手」这一行为 | 2 |
| approvers | `const onHookReviewAction` 段内的调用顺序; 全文 `makeClickGuard(` 恰 1 处 | S17 | 改写: 对 `codex-hook-review` 模块发假 `CardAction`, 断言「先过 click guard 再授信」; 计数断言删 | 5 |
| integrate-wire | 正则找 `runMirror{Plan,Askq,Picker}Flow({…})` 调用体, 断言不传 `client` 且传 `cards` | S7 / S18 | 删: 注入 `ApprovalFlows` 后由类型保证 (签名里没有 `client`) | 2 |
| slash-replies | `const pushProjectInfo =` → `// Cwd is CHAT-SCOPED`; dispatch 内 `if (armMigration) {` → `// Don't await the stream's lifetime` | S12 / S20 | 改写: 假 registry 下发 `/new` `/clear`, 断言出站文本 (重放夹具的斜杠用例) | 3 |
| strict-new-ack | 同上 `if (armMigration) {` 段 + 正则 `pushProjectInfo\(target, createdAck\(target\)\)` | S20 | 并入 slash-replies 的行为用例, 原文件删 | 3 |
| steward-creation | `const newSessionOnce = async (` → `// ── Clone` (另切 index.ts 的 `clearForHandoff` / `handoffSelf`) | S12 | mirror 部分改写为对 `SessionControl.newSession` 的假 spawn 用例; index.ts 部分随 P3 | 3 |
| strict-outbound | `/** 终句落地 (契约 §5 F-1` → `/** 收口一个 turn` (跑 `concludeBriefTurn`) | S5 | 改写: golden 重放里「终句不出站」一条, 是步 4 的核心断言 | 4 |

- 不切片、直接 import 导出符号的 6 个 (gone-birth-window、usage-initial-tier、mirror-bridge-transport、transport-wecom、input-box、
  workflow-transport 的 `queuedCopies`) 只需改 import 路径 —— 门面在迁移期继续 re-export 这些符号, 到步 7 再让测试指向新模块。
  transport-wecom 里钉 `const HARD_TIMEOUT_MS = 350_000;` 的正则改为断言 presenter 导出的常量。
- `mirror-bridge-transport.test.ts` 已是「真 `startMirror` + 假传输 + 临时 store」的形态, 重放夹具在它上面长出来, 不另起炉灶。
- class-bulletin / wake-tail 只在注释里依赖 `prepareText` 的形状 (pre + 正文 + 尾巴), 步 3 保持该形状即可。
- 切 **index.ts** 的 6 个 (idle-reap、pane-task-owners、scheduled-delivery、steward-creation、integrate-wire、room-ledger-dir) 归 P3 同法处理。

### 步骤

| 步 | 内容 | 行为风险 | mirror-bridge 余量 |
|---|------|---------|-------------------:|
| 1 | **纯搬家 (无闭包状态的模块级代码, 实测 104–2670 约 2570 行)**: M1 (180) + M2/M4/M5 (840) → `session/transcript.ts`; M6–M11 (780) → `session/pane-io.ts`; M12–M13 (710) → `session/inject.ts`; M3 卡 builder 暂留。只动 import/export, 门面 re-export 原导出符号。 | 极低 | ≈6400 |
| 2 | **拆闭包 (只读与从属部分)**: 引入显式的 `SessionTable` (两张 Map + store), S14–S16 (560) → `status.ts`, S20 里的 reap* (≈140) → `reap.ts`, S19 (331) → `clear.ts`, S17–S18 (490) → `native-prompts.ts`, S10–S11 (444) → `rebind.ts`, 出生窗口 → `birth.ts`。各是 `createX(table, deps)` 工厂, 门面组装。**同步解环与反向耦合** (§2.4 表: `NativeModalAnswer` 下沉、`ApprovalFlows` 注入、`isGuide` 谓词)。 | 低 | ≈4200 |
| 3 | **去重注入 + 人话入口正名**: `dispatch` (8806–8842) 与 `injectText` (8224–8264) 的 respawn 块合成 `ensurePane`; `dispatch` 改为调同一个注入门。index.ts:521 的展开覆盖改为显式的 `humanLine` / `slash` 两个参数。删恒真桩及其分支。 | 中 | ≈3900 |
| 4 | **事件缝**: `onItem` 改为发 `SessionEvent`; E 段搬到 `turns.ts` + `presenter/brief.ts`, `AttachState` 按拥有者拆三份; `onTurnEnd` / `onSpawn` / `onContextCut` 改为 observer。 | **最高** | ≈1800 |
| 5 | **AgentCli**, 一次一类能力、一次一个后端: ① 转录定位 + 轮终 caps (148 181 1048 3461 4919 4954) → ② `sessionOnPane` / `idleVerdict` (1790–1884 5398 5537–5589 6135–6163 6843 6874) → ③ `launch` / `headless` / 宪章通道 (spawn-tmux 12 处, 2451–2520, 6262 6381 8264 8842, clone 6510–6553) → ④ `nativeClear` (7707–7969, 约 35 处, 最密) + `liveModelSwitch` (8011 8023) → ⑤ codex `hookReview` 与 `nativeConfirm` (7227–7472 7601 7625 8564)。每小步后跑分叉计数, 基线 75 (codex 49 / codebuddy 16 / isClaudeFamily 9 / tclaude 1), 只减不增, 终点 0。 | 中 (按后端可分开验) | ≈1400 |
| 6 | **清传输残留** (已落): 按 §6 的决定处理非 brief 流 (S2–S3, 492 行); `MirrorDeps.client` / `sendFrozen` / `renderTemplateCard` / `MIRROR_CARD_LIMITS` 离开会话层 (归宿见 §2.4 表)。 | 中 | ≈1300 |
| 7 | **窄视图** (最小一刀已落, 见「步骤 7 已落」): 消费方签名改 `Pick<…>`; index.ts / approval.ts 按视图切 (并入 Quinn 的 P3, 未做)。 | 低 (类型层) | 门面 ≈100 + core |

**步骤 5 已落** (一个提交, 落点与形状见 §2.2 的引注): 会话层 (`mirror-bridge.ts` + `session/`, `cli/` 除外) 的后端字面量比较 **→ 0** (同口径 `grep -rn -e '"codex"' -e '"codebuddy"' -e 'isClaudeFamily' -e '"tclaude"'`; 改前 **逐项行数之和 74** (48 / 16 / 9 / 1; 一行含两个字面量被各数一次, 去重后 72 行, 按出现次数 77), 本文写的基线 75 取自 c2da2c7, 在 8d2c227 上同口径实测逐项和为 74), `cli/` 里只剩 `codex.ts` 的 `EXECUTABLE = "codex"` (进程命令名)。分五小步 ⓐ 转录定位 + 轮终 caps → ⓑ 活体身份 → ⓒ headless + 宪章通道 + 图片通道 + fork 认领 → ⓓ 原生 `/clear` (三套核验整段进 `NativeClear`; 凭证由 `makeTxBox` 持有, 适配器只经 `tx()` / `confirm()` 读写, 不拿值) + `liveModelSwitch` → ⓔ `nativeConfirm` / `hookReview` 判据。三个 grep 口径不变: 门面 2574 → 2580 行 · 直引 `client` 16 → 16 · 闭包 Map/Set 6 → 6。**没做、留给后续 (如实)**: ① `spawn-tmux.ts` 的 18 行分叉 + 1 行 import (`launch` / `claimFork` / `trustPrompts?`) —— 不在计数口径内, 且 Codex 启动路径在没有 codex 二进制的机器上没有 oracle; ② codex hook 信任审查整块 (`native-prompts.ts` 约 220 行) 仍在原处, 只有 `caps.hookReview` 这个「谁有」进了适配器 —— 它与 `hookReviews` 等闭包 Map、`maintenance` 调度器缠在一起, 搬走要先拆 Map; ③ 统一 `sessionOnPane` / `idleVerdict` 没立 —— 注册表系后端本来就是「所有后端各问一遍」, 没有字面量分叉, 只把真分叉的 SessionStart 身份做成可选成员。另有一处真分叉不在 grep 口径内、也没收进适配器: `mirror-bridge.ts` `usageOnPane` 里 `backendForPath(a.jsonlPath).name !== "claude"` (只有 claude 有 `/usage` 面板)。不纯搬清单、变异自检结果与仍未钉住的接线见 CHANGELOG [Unreleased] 步骤 5 条。

**步骤 5b (codex hook 审查块 + `spawn-tmux` 的 `launch` / `claimFork` / `trustPrompts?`) 暂不做, 前置条件**: ① 有 codex 的 oracle —— 真二进制, 或录制好的假 app-server / rollout 夹具 (本机没有 codex 二进制, 现在 Codex 启动路径与 hook 审查整块没有任何可跑的行为断言); ② 先把 `maintenance-scheduler` 这个靠源码切片 + vm 的测试改成对真 `createNativePrompts` 的行为测试 (现在它切 `native-prompts.ts` 的哨兵片段, 只走 codebuddy 一路, 片段里的 `agentCli(...)` 调用沙箱也没注入), 再动 hook 审查块; 切片测试不改写就搬, 只会把「测试没红」当成「行为没变」。

**步骤 3 的显式遗留 (已做 ensurePane + 入口正名, 「注入门」只做了前半)**: `injectText` 与 `dispatch` 的 respawn 块已合成 `session/ensure-pane.ts` 的 `ensurePane` (注入门 ①: 探活 → 熔断 → 重生 → 重绑 → 挂宪章), 但两个 `inject()` 调用点 (注入门 ②: 渲染整段 → 盖印章 → 贴 → 收尾) 仍各是一份, 没有并成「`dispatch` = `injectText` + 预建一轮 + 开占位」。原因: 两边在语义上不是同一件事 ——
印章时机 (`dispatch` 在 `inject()` 之前压, `injectText` 在 `beforeInput` 才压, 见 `AttachState` 的 seal 与 `muteUntilInject`)、`requireIdle` 的含义 (`dispatch` 的 `requireIdle: eventId ? () => true : undefined` 在生产里 eventId 恒 undefined, 所以**仅测试可达**)、guard 形状、以及只有 `injectText` 才挂的信封 / 唤醒尾巴 / 提示 commit; 硬合会改行为, 而「印章归属」恰是步骤 4 要定的事。
**何时再合**: ① 步骤 4 定下印章归属 (谁在哪一刻压印章、静默何时解除) 之后, 两个调用点按同一份 `beforeInput` 语义收口 (**4b 已定下「归谁」: 印章只由 `turns` 持有, 单一写口 `pushSeal` / `stampChannel` / `markInjected`; 「何时压」两处各自的差异原样保留, 合并本身仍是独立的行为改动**); ② 步骤 6 退役非 brief 分支, 并删掉只在测试可达的 `eventId` 分支与「以 `/` 开头但不是 `/[a-z]`」(如 `//x`) 的非斜杠路径之后, `dispatch` 只剩「斜杠命令 + 开气泡」, 那时它直接调 `injectText` 的门即可。在此之前, 两处各自的行为由 `tests/inject-gate.test.ts` 钉着 (忙 / 失败重试不消耗提示不盖印章、印章先于输入可见、`justSpawned` 的消费时机、`/clear` 迁移 watcher、dispatch 探活后撤权有收口), 谁先动谁就会红。

步骤 1–2 是保守方案的全部, 做完任何一步都可以停, 停下的状态都比现在好 —— 这条路是可中止的前缀序列。
5 与 4 互不依赖, 可交换 (实际 4 先于 5 落地); 6 依赖 4。

### 风险最高的一步: 步骤 4

- 险在哪: `onItem` 里的先后次序本身是语义 (印章认领必须先于开轮; 软收口计时器被哪些条目撤销; 子 agent 的
  前台 / 后台销账), 而这些全靠共享的 `AttachState` 字段隐式协调。拆状态时漏掉一个读写点 = 群里多一条 / 少一条 /
  发错频道, 且只在特定后端 + 特定时序出现。
- 止损:
  1. 先有 §4.0 的 golden 重放, 步骤 4 的验收是 **golden 逐字节不变**;
  2. 分两个提交: 4a 只把 E 段原样搬进 `presenter/brief.ts` 并让它仍直接拿 `AttachState` (纯搬家);
     **4a 已落** (落点为 `daemon/session/presenter/brief.ts` 的 `createBriefPresenter(deps)`; 没有单独的 `turns.ts` —— 印章 / 频道 / 出处与气泡函数互相调用 (`briefLine` / `finishBubble` / `openBriefTurn` / `closeBriefTurn`), 拆开要先有事件缝, 留给 4b; 非 brief 流 S2/S3 仍在门面, 其出站口子经 `BriefDeps` 交入; `teardownOutbound` / `withInjectWatchdog` 留在门面, 不交入);
     4b 才拆状态、换成事件。4b 出问题只回滚 4b;
     **4b 已落** (一个提交): ① `daemon/session/events.ts` —— `SessionEvent` 只立了**当下有订阅方的四种**: `item` / `turn-end` / `context-cut` / `spawned` (§2.3 草图里的 `attached` / `injected` / `rebound` / `detached` 没有任何订阅方要, 不立; `injected` 还卡在「印章是 `beforeInput` / `dispatch` 预压、不是贴交确认之后」那个未合的行为差异上, 见步骤 3 遗留), `SessionObserver` 同步按**注册顺序**派发 (一个抛了只记 warn, 不拦后面的 —— 这是失败形态的改动, 正常路径无差); 门面的 `feedItem` = `touch` → 新 pane 静默门 → `emit(item)`, 订阅方次序 `tool-sigs` → `turns` → `presenter/brief` → `hooks` (`tests/session-events.test.ts` H 钉着)。② `AttachState` 58 → 22 字段, 拆出 `TurnState` (15, `turns.ts` 私有) 与 `BriefState` (21, `presenter/brief.ts` 私有), 各是以绑定对象为键的 WeakMap (与旧字段同生同灭, 原地换 sid 不丢); 留在 `AttachState` 的是绑定本身加非 brief 打字机车道 (步骤 6 删)。③ `turns.ts` 持有印章 / 频道 / 出处 / event id / query 轮次, 与 presenter 之间有**一个**口子 `TurnHost` (问活跃 turn id / 是否定稿、收旧轮、开预建轮、收被并走的气泡), **同步原位直调而非事件** —— 「先收旧轮、后换 event id」「先 `turn-end` 通知、后收口」这类次序是语义, 经事件异步化或重排会改行为; 所以「模块间只经事件往来」在这里的落实是: 事件只承载 `item` / `turn-end` / `context-cut` / `spawned`, turns ↔ presenter 的同步调用保持显式的窄口。④ `onTurnEnd` / `onSpawn` / `onContextCut` 三个对外钩子已是 `hooks` 订阅方 (对外签名与单槽 setter 语义不变, index.ts 未动); `setCharterProvider` 仍是门面的 setter (设计原定改为 `MirrorDeps.charterOf`, 留给后续, 不在 4b)。⑤ 与 §2.3 的差异: 没有 `session/core.ts` (核心仍是门面闭包, §7 判据 ① 的 `session/core` grep 因此恒 0, 真正的检验要等 core 出现); `SessionEvent` 的 `s: SessionRef` 目前是整个 `AttachState` (`a`), 窄视图留给步骤 7; tool_use 签名账 (`recentToolSigs`) 归核心, 由独立的 `tool-sigs` 订阅方记。**4b 之后的数字**: 门面 2525 → 2574 行 (+49, 4b 是拆状态不是搬代码), 对 `client` 直引用 16 → 16, 闭包 `new Map|Set` 门面 6 → 6、presenter 6 → 6;
  3. 4b 合入后在本机观察 24h 的 `stats` 「投不到 / 重复终稿抑制」计数与 `daemon.log` 的 brief 告警, 无异常再推进 5/6;
  4. 不加运行时开关 —— 双路径并存正是这个文件今天的病。

## 5. 备选方案与取舍

| 方案 | 做法 | 为什么不选 |
|------|------|-----------|
| **更保守: 只切文件** | 只做步骤 1–2 (+3), 不引入任何接口。 | 行数问题解决, 但 75 处后端分叉原地不动 (下一个后端仍要改 60 处), `WSClient` 仍漏在会话层, 66 方法接口与全量 `AttachState` 照旧 —— 人要的「可插拔」没有落点。它是选中方案的前缀, 所以不是二选一, 是「至少做到这里」。 |
| **选中: 核心 + 两个扩展点** | 本文。 | 接口只开在已有 ≥3 个实现的两条轴上; 每一步都是搬家或收敛, 没有新机制。 |
| **更激进: 端口-适配器全套 / 每会话一个 actor** | tmux、store、时钟、fs 全部走端口接口; 会话做成消息驱动的 actor, `onItem` 重写为显式状态机; 后端与呈现器做成可动态加载的插件包。 | tmux / store 没有第二实现, 端口只增间接层; 重写贴交与软收口等于丢掉现场修出来的几十条规则; 本机 3.7GB、单人维护, actor 化的可观测性成本付不起。等出现「非 tmux 宿主」或「第三方后端包」的真实需求时, 从选中方案走过去是加法, 不用返工。 |

**步骤 6 已落** (一个提交, 非 brief 打字机流退役, **BREAKING**): 删 S2 流生命周期 + S3 延迟状态机 + 工具详情卡 (`openStream` … `handleDeferredItem` / `turnRegistry` / `toolDetailCard` / `TOOL_DETAIL_PREFIX` / `MIRROR_CARD_LIMITS` 与会话层对 `renderTemplateCard` 的 import), `AttachState.liveStream` / `outbound`、`MirrorDeps.client` / `sendFrozen`、`MirrorBridge.resolveToolDetail` 一并离开类型 (`terminateLiveStream` 留成空操作接口位, 因 corps-2 限定 index.ts 只许删 `client` / `sendFrozen` 两个入参, 其 approval `onApproved` 接线下一步再删); 会话层 `grep -rn aibot-node-sdk` 3 → 0 (步骤 6 验收); `presenter.onItem` 尾巴收成「有活跃 turn 就 `handleBriefItem`」。`client` 的 7 处代码引用 (`replyStream` ×5 · `replyStreamWithCard` ×1 · 解构 ×1) 全部是非 brief 流的写入, 没有需要「改走 registry」的 —— brief 路径本来就全经 registry。三个 grep 口径 (同步骤 5, 基线 db0acda): 门面 **2580 → 2122 行** · 门面 `grep -w client` **16 → 8 行 (出现次数 17 → 9)** (剩下全是注释与 tmux `switch-client` / 日志字段; **代码里对企微 client 的引用 7 → 0**) · 门面闭包 `new Map|Set` **6 → 5** (presenter 仍 6); 门面 + `session/` 合计 10143 → 9496 行。**与 §6 原文的偏差 (已向 corps-2 报告)**: §6 写「移除该配置项」, 实际做成**键保留、值被忽略、启动 warn** (`wrc.mirror.brief` 与随之失效的 `wrc.mirror.outboundDeferMs`, 后者去掉默认值以识别「显式设过」; 下个大版本再从 schema 删), 因为 zod 默认会静默剥掉未知键 —— 直接删键后, 留着 `brief: false` 的旧 config 不会报错也不会有任何提示, 用户只会发现呈现变了; 保留键才能在启动时 warn 出迁移提示; 键什么时候真删另议 (一个 BREAKING 的 schema 变更, 不夹在本步里)。新增 `tests/brief-only.test.ts` 钉住保留下来的出站行为 (先在改前代码上写成并跑绿); 不纯搬清单、变异自检结果与没钉住的接线见 CHANGELOG [Unreleased] 步骤 6 条。**没做**: `last-response.ts` 的 `sendFrozen` 死代码清理 · `index.ts` 的 `onApproved` 接线与空操作 `terminateLiveStream` · 入站不再传 `frame` / `streamId` · `shared/config.ts` 两个退役键的真删。

**步骤 7 已落** (一个提交, 只做最小一刀, 类型层): `daemon/session/views.ts` 把 `MirrorBridge` 的 67 个成员按 §2.4 的角色分进 7 个视图 (`SessionDirectory` 14 · `SessionControl` 11 · `SessionStatus` 18 · `PaneOps` 10 · `Reaper` 3 · `SessionLifecycle` 7 · `CardHooks` 4; 表里没列的 `inputSessionInfo` / `hasMirrorTarget` / `currentChannel` / `currentAsker` / `lastActivity` / `lastText` / `lastReply` / `replyToPeer` / `paneLive` / `foreignPeers` / `usageOnPane` / `nativeClearSupport` / `terminateLiveStream` / `isOpenBubbleQuote` / `onCardAction` / `flushBeforeCard` / `attach` / `status` / `shutdown` / `restored` / 三个回调按用途补进去, 另立 `SessionLifecycle` 与 `CardHooks` 两块), 视图是 `Pick<MirrorBridge, …>` 的具名别名, 每个成员恰好一块; 守卫 = 类型层 `_complete` + `tests/bridge-views.test.ts` (对真 `startMirror` 对象查重复 / 幽灵 / 孤儿)。消费方 `inbound.ts` (`InboundView` 按角色写成交集) / `wake-tail.ts` / `session/clear.ts` / `session/reap.ts` 改用具名视图: 非门面代码里整个 `MirrorBridge` 当类型的行数 15 → 2。三条 grep 判据本步**不变** (门面 2122 行 · 门面 `client` 8 行 · 闭包 Map/Set 5), 因为没碰门面。**没做 (如实)**: ① 「index.ts / approval.ts 按视图切」—— index.ts 仍整个 bridge 传递 (本步限定不动 index.ts), approval.ts 本来不握整个 bridge; ② `MirrorBridge` 没改写成视图的交集 (搬约 280 行带注释的声明, 与最小一刀相悖, `Pick` 已给出同样的消费方契约); ③ `Reaper` 等视图目前只有 clear / reap 两处内部引用, 真正的受益方是后续拆 index.ts。
## 6. 已定: 非 brief 打字机流退役

**非 brief 打字机流的去留** (S2 流生命周期 314 行 + S3 延迟状态机 178 行 = 492 行, 会话层依赖 `WSClient` 与企微 `renderTemplateCard` 的唯一原因):
- **决定: 退役** (a519e283.363): `wrc.mirror.brief` 固定为 true 并移除该配置项 (CHANGELOG 标 **BREAKING**; 落地时键保留为「接受但忽略 + 启动 warn」, 见步骤 6 已落)。理由: 终句已无路由语义,
  说话只走 room 工具, 打字机流与此相悖, 且只有企微默认 bot 能用。
- 未采纳的备选 (保留): 把它改写成第二个 presenter (`presenter/stream.ts`), 经 `Placeholder.open/update/cover` 走 registry,
  不再直握 `client` —— 多 ≈1 步工作量, 但不影响其余步骤。

## 7. 专家会挑什么毛病

> 「你只是把 9000 行切成了十个文件, 它们还共享同一个可变的大状态, 耦合一点没少。」

回应: 这正是把步骤 4 单列为最高风险的原因 —— 本方案的实质不是切文件, 是**按拥有者拆 `AttachState`**: 核心只留绑定
字段, 轮归属与呈现状态各归其模块私有, 模块间只经 `SessionEvent` 和窄查询口往来。可检验的判据有三条, 都能机器查:
① `presenter/*` 不 import `session/core.ts` 的内部; ② `shared/cli/` 之外后端字面量比较为 0; ③ `session/*` 不 import
`@wecom/aibot-node-sdk`。做不到这三条, 就只算完成了保守方案。

其次会被问「两个接口是不是又一层过度设计」: `AgentCli` 是现有 `CliBackend` 的加宽 (已有 3 族实现), `SessionObserver`
取代的是 4 个已存在的回调 setter 加一个 300 行的 `onItem` 分发 —— 两者都在**减少**机制数量, 不是增加。
