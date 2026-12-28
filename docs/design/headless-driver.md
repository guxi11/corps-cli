# 无头驱动 (headless driver) · 阶段 1

派生出来、没人看的成员不开 tmux pane, 由 daemon 直接驱动一个常驻的
`claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages` 子进程。
转录照旧由 CLI 写进 `<projectsDir>/<cwd>/<sid>.jsonl`, 所以 tail / turn store / room-hub / rolepage 一行不改。
默认关 (`wrc.headless.enabled: false`)。调研与原型实测 (延迟、内存、订阅条款、各后端矩阵) 见
调研稿 `headless-route-a-2026-12-28` (主 checkout 的 docs/evolve 目录下, 未入库)。

## 1. 什么时候用

`shared/headless.ts` `judgeDriver(knobs, facts)` 是纯函数, 只在 **spawn / `--resume` 重生 / clone 那一刻**判一次, 中途不切。
全部满足才 headless, 否则回 tmux 并给出是哪一条 (`why`, debug 日志):

1. `enabled` 开着, 后端在 `backends` 里 (缺省只有 `claude`)。
2. 这个成员没被钉在 tmux 上 (熔断 / 人接管, 见 §4)。
3. 不在 `deny` 里 (按 `.name` 或 target 前缀)。在 `allow` 里则越过下面的 scope。
4. scope: `spawned` (缺省) = 只切派生成员 (`WizardRecord.parent` 有值); `unattended` = 所有非领主、非群默认会话;
   `all` = 连领主也切。前两档都**不切领主和群默认会话** —— 人最常 attach 的就是它们。

事实由 `daemon/headless-facts.ts` `driverFactsFrom` 从名册取 (会话层不认识身份层, 由 index.ts 注进
`startMirror({driverFacts})`)。名册里没有的 target、内部会话、新群引导化身一律不给事实 = tmux。
交接 (`handoffId`) 要靠 pane 选项记身份, 只走 tmux。

内存闸 (`wrc.memoryGuard.spawnMinMb`) 在 spawn 路由里、判驱动之前, 照旧适用。

## 2. 怎么接进会话层

会话层仍按「pane」思考。每个无头进程有一个 `hl:<8 hex>` 的 pane id (tmux 的 id 恒以 `%` 开头, 不会撞),
存进绑定的 `tmuxPane`。于是绑定 / 存储 / 输入锁 / 各处 `paneOf` 都不用知道驱动换了, 只有下面几处认 `hl:`:

| 位置 | 做什么 |
|---|---|
| `spawn-tmux.ts` `runTmux` | 任何 `-t hl:…` 的调用都不发给 tmux, 交给驱动的 `tmux` 替身: `display-message` 答 `#{pane_id}` / `#{pane_current_command}` (其余格式答空, 不给 restore 的「窗口名 + pid 认回」留线索), `kill-pane` = 收进程, `send-keys Escape` / `C-c` = interrupt, 其余一律失败。驱动没装上时答 "can't find pane"。 |
| `spawn-tmux.ts` `headlessLaunchPlan` | 启动参数: 与 pane 同一套按会话注入 (hook `--settings` / `--mcp-config` / skill / model / effort / `wrc.extraArgs` / 宪章落盘 / 工作区预信任), 不经 shell。环境带 `CORPS_MANAGED=1` 等 (hook 的归属门照旧认)。 |
| `session/headless-ports.ts` `headlessAwareSpawn` | 包住 `MirrorPorts.spawnTmuxClaude`: 判驱动 → 起无头进程 → 起不来 (启动计划备不出 / 启动探测失败) 回 tmux。无头进程数到 `wrc.spawnGuard.hardMaxPanes` 也回 tmux。 |
| `session/inject.ts` → `injectHeadless` | `hl:` pane 不走「贴 → 看屏 → 回车 → 验」: 写一行 stdin, 等回显。guard / requireIdle / prepareText / beforeInput 同口径; 图片按 `@<路径>` 引用。 |
| `session/status.ts` | 忙 = 驱动的 busy (写入到这一轮的 `result` 之间); 闲 = 活着且不忙; 停在审批 = 忙且转录里悬着本进程发出的工具调用。 |
| `room-watchdog.ts` `watchedPaneOf` | 无头会话不交给看门狗: `list-panes` 永远看不见它, 否则两轮后会被判成「pane 意外消失」撤掉 duty。 |
| `mirror-bridge.ts` | 起驱动并装成进程内唯一一份 (`installHeadlessDriver` + `setHeadlessTmux`); 每分钟 `reapIdle`; clone 判出 `hl:` 时直接用启动时定下的子 sid; `/new` 解除钉住; `shutdown` 收掉全部进程。 |

审批照旧走 PreToolUse hook (`--settings`), 卡片流程不变。要按 TUI 画面的工具 (`AskUserQuestion` /
`EnterPlanMode` / `ExitPlanMode`) 在阶段 1 用 `--disallowedTools` 禁掉 —— 无头进程没有画面可按; 阶段 2 改走 `can_use_tool`。

## 3. 协议与不变量 (`session/driver-headless.ts`)

- **启动探测**: 起进程后先发 `control_request {subtype: "initialize"}`, 在 `initTimeoutMs` (45s) 内应答 success 才算起来了;
  进程先退出 / 超时 / 应答失败 = 起不来 (收掉进程, 不计 crash), 回 tmux。应答里的 `claude_code_version` /
  `current_permission_mode` / `account.{apiProvider, subscriptionType}` 记进进程信息并打进 `headless: started` 日志;
  `billing: subscription` 而账号不是 firstParty 订阅时 warn (不拦)。实测 2.1.347 的 `capabilities` 里**没有**任何
  interrupt 相关项 (调研稿设想的 `interrupt_receipt_v1` 不存在) —— 中断是基础协议, 能应答 initialize 就够了。
- **收下的证据**: 每条 user 消息带一个新 uuid, `--replay-user-messages` 会把同 uuid 回显一次 (`isReplay: true`)。
  等到回显才算 `ok`。进程在回显前退出 = 没开始处理, `retryable`; 写进去了却等不到回显 (`ackTimeoutMs`, 缺省 60s) =
  `uncertain`, **绝不自动重发** (同 tmux 路径「存疑一律不重贴」)。
- **忙时不插队** (阶段 1): 忙时 `send` 回 `retryable`, room 泵照旧等这一轮结束再投。
- **中断**: `control_request {subtype: "interrupt"}`, 等 `control_response` 确认, 再等这一轮的 `result`
  (实测 ~40ms), 调用方紧接着的注入才不会撞上「忙」。
- **一个 sid 一个持有者**: `start` 先收掉同 sid / 同 target 的旧进程, 再起新的。
- **收进程**: 关 stdin (`-p` 的正常收尾) → 等 → SIGTERM → 等 → SIGKILL。进行中的一轮被放弃, 已落盘的转录不受影响。
- **环境**: 剥掉 `TMUX` / `TMUX_PANE` (继承下来的 relay 会冒充 daemon 所在 pane 的身份); `billing: subscription`
  (缺省) 再剥 `ANTHROPIC_API_KEY` —— `-p` 下有 key 就一定用它、改按 API 计费。`init` 报出的 `apiKeySource`
  在订阅模式下不是 `none` 就 warn。
- **daemon 重启**: 子进程的 stdin 跟着断, `-p` 自己退出。绑定里留下的 `hl:` pane 被当成死 pane,
  下一次唤醒走现成的 `--resume` 重生链路, 重新判一次驱动。所以 mirror-store 不必持久化 `driver` 字段。

## 4. 回退与接管

- **熔断**: 同一成员 `crashWindowMin` (10) 分钟内无头进程异常退出 (不是我们收的) 达 `maxCrashes` (3) 次 →
  钉在 tmux, 往 IM 发一条 `[mirror] ⛔`, `/new` 解除。`wrc.spawnGuard` 的 respawn 熔断照旧在每次重生之前生效。
- **空闲回收**: 闲过 `idleMin` (30) 分钟收掉进程, 绑定保留; 下次唤醒 `--resume` 重生, 重新判驱动。
- **总开关**: `enabled: false` 热生效 —— 新起的都走 tmux, 在跑的空闲回收后重生即回。
- **人接管**: `corps takeover <name> [--force]` (`POST /mirror/takeover`, 口令路由) → `MirrorBridge.takeover`:
  钉一次 tmux (只管下一次判) → 收无头进程 → `ensurePane` 同 sid `--resume` 起进 tmux pane。正忙时拒绝,
  `--force` 先中断这一轮。实测 TUI `--resume` 打开无头写的 sid: 同 sid、上下文在、追加进同一份 jsonl。
  回到无头不主动切: 那块 pane 被空闲回收后, 下次重生重新判。

## 5. 实测 (claude 2.1.347, haiku, `tests/manual-headless-real.ts`)

- 启动探测 (initialize) 应答 ~0.9s; 冷启动到第一条回显 ~4s (主要是 SessionStart hook + MCP 就绪)。
- 30s 的 Bash `sleep` 中途 interrupt: 41ms 收口, 不留 sleep 子进程。
- 收进程后同 sid `--resume`: 上下文在, sid 不变。`apiKeySource: none`。
- `--resume X --fork-session --session-id Y`: 启动时就定子 sid, clone 不必等分叉文件。

## 6. 没做 / 后续

- 按驱动分组的度量 (注入 → 收下、冷启动、PSS、熔断 / 接管次数) 还没写进 stats; `/status` 也还不按驱动计数。
- rolepage 的「接管 / 交回」按钮、IM 的 `/attach .name` (阶段 1b)。
- 阶段 2: `can_use_tool` 接审批卡 (放开 AskUserQuestion)、同 room 人话插队。
- 只验证过 `claude`; claude-internal / tclaude / codebuddy / codex 本机没装。
