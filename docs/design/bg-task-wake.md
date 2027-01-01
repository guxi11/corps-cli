# 后台任务跨会话唤醒: 进程换了, 没等到的完成通知由 daemon 补一行

状态: **已实现** (2027-01-02)。起因: z (c52a3f23.95) —— 成员起的后台等待 / 脱离式任务 (长跑命令、等别人回复), 会话结束或换会话 (/clear、respawn、重启) 后完成通知会丢, 成员 idle 干等, 没人叫它。

姊妹篇: [duty-defer.md](duty-defer.md) (成员**明说**「稍后再看」时不该被催); 本文是反过来的一面 —— 成员以为「会有人叫我」, 其实叫它的那条路已经断了。两篇共用同一批逾期代码 ([room 契约](room/contract.md) §overdue「死叶子」)。

## 1. 现状: 谁会叫醒一个闲着的成员

| 它在等什么 | 谁叫醒它 | 跨 /clear · 重生 · daemon 重启 | 缺口 |
|---|---|---|---|
| 别的成员 / 人的回话 (`chat_ask` 派出去) | room 账本 + 唤醒泵 (`room-hub.ts`): 回话是账本行, `seen` 游标之后的行每轮重算, 冷 pane 粘贴即 `--resume` 复活 | ✅ 全都跨 (账本落盘, 泵不存队列) | 无。前提是真用 `chat_ask`, 不是在 shell 里轮询别人 |
| 到点再看 (`schedule_task`) | `tasks.ts` 常驻 daemon, 到点注入 | ✅ | 要模型自己记得设; 缺省 `fresh` = 到点新起白板, 不是叫醒自己; 对「等一个命令跑完」太重 |
| **CLI 自己的后台任务** (Bash `run_in_background` / 超过 2 分钟自动转后台、Agent 异步派发、Monitor) | CLI 进程往自己的会话里塞 `<task-notification>` | ❌ **只在起它的那个进程里有效**: pane 死了被 `--resume` 重生、被 `sleepPane` 回收 (legacy / relayless / monitor-fallback 只挑闲着的 pane —— 闲着等后台任务的正中)、headless 子进程随 daemon 重启没了 —— 通知都不会再来 | **本文要补的** |
| 逾期兜底 (`rooms.overdue.*`) | 常规 `remindMin` (30) + 死叶子 `deadLeafMin` (5, 处理人闲着 ∧ 无待投递唤醒 ∧ 无日程) | ✅ (账本) | 死叶子会在 5 分钟把它叫醒, 但提醒里没有「你的后台任务已经丢了」这一条事实: 模型读自己的上下文, 看到「任务在跑、会被通知」, 回一句 progress 又闲下去, 下一次提醒要等 30 × 2ⁿ 分钟, `maxReminds` 次后就不再叫。反过来, 一个**活着**的后台任务还在正常跑时, 死叶子 5 分钟就来催一次 —— 白烧一轮 |

规程侧: `wizard-task-hygiene` skill 要求「超过 2 分钟的命令放后台」, 宪章要求「问完就结束, 别原地等」—— 两条都把成员推向「闲着等 CLI 通知」, 正是这条断路暴露得最多的姿势。压缩不换进程; /clear 在 Claude Code 里也不退出进程 (后台任务与它的通知按理还在, 未对后台任务专门实测; /clear 后模型没了上下文, 账本与死叶子照常兜), 不在本文范围。

## 2. 方案

### a. 登记式: 成员登记后台任务 (结果文件 / pid), daemon 轮询, 到点 / 退出投唤醒行

- 精确, 跨一切重启 (登记落盘)。
- 要一个新工具或新参数: 运行中的 pane 的工具表在出生时缓存, 老 pane 看不到; 模型得记得每次都登记 —— 它忘掉的那次正是出事的那次。CLI 原生通知在同一进程里本来就好使, 登记只为进程换掉的少数情形付全量的成本; pid 轮询还要跨 macOS / Linux、要判 pid 复用。

### b. 规程强制: 起后台任务前必须配一个 `schedule_task` 自唤醒

- 零代码。
- 完全靠模型自觉, 漏一次就回到原点; 每次等待一个任务文件, 到点一句普通 prompt 不是账本行 (rolepage 看不到); 任务不随 duty 关账清理, 留下一堆过期日程; 且现有死叶子把「任一指向它的日程」都当作在跑, 会把 5 分钟早催一并关掉。

### c. daemon 兜底: idle > N 分钟 ∧ 持有开着的 duty ∧ 没有已知后台任务 → 提醒

- 这基本就是刚上线的死叶子 (`deadLeafMin`)。它补上了「没人叫」, 但如上表: 不知道任务丢了, 提醒说不出关键事实; 也分不清「活任务在跑」与「没人在干」。

### d. (选定) c 的精确版: daemon 从 transcript 认后台任务账, 在进程边界判「丢了」

daemon 本来就逐行读每个成员的 transcript, 后台任务的起止都在里面, 不需要成员登记 (a 的精确, 没有 a 的配合成本):

- **起**: tool_result 行的 `toolUseResult` —— `backgroundTaskId` + `backgroundOutputPath` (Bash, 含超时自动转后台) · `status:"async_launched"` + `agentId` + `outputFile` (Agent) · Monitor 的 `taskId`。**止**: CLI 自己插的 `<task-notification><task-id>…` (排队行 `queue-operation` / `queued_command` 附件 / 老版本的 user 纯文本; 不认 tool_result 里引用的通知原文), 或 `TaskStop` / `KillShell` 的调用。纯折叠 `shared/cli-bg-tasks.ts` `openBgTasks`。
- **进程边界 = `--resume` 重生那一刻** (`session/ensure-pane.ts`, 一切重生只此一处: 死 pane、被回收的 pane、daemon 重启后失效的 `hl:` headless 子进程, 都在下一次注入时走这里)。重生成功后 (`MirrorBridge.onRespawn`) 记下「重生前的时刻 + 旧 transcript」; **过 2 分钟** (`BG_LOST_SETTLE_MS`, 看门狗节拍上判) 再对此刻绑定的 transcript (重生后可能已迁到 `--resume` 分叉出的新文件; 读不到再用旧的) 折出「起于重生之前、仍没收到通知」的任务 —— 就是通知永远不会来的那些。
- **为什么要等 2 分钟**: 实测 (2027-01-02, 本文作者自己的 pane 被重生时) 新版 Claude Code 在 `--resume` 之后的第一轮会自己补一条 `<task-notification>` (`status:"stopped"`, 「didn't finish before the previous session ended … check the output file」)。它补了, 折叠就认它关账, daemon 不再重复说; 老版本 / 其他后端不补, daemon 兜底。重生只在有注入要投时发生, 所以这一轮一定有 (通知随它一起进去)。
- **补一行账本**: 对处理人名下最近开的那条 duty (ask / task / 人话; join-req / need 不算), 写一行 `trigger sys:"bg-lost"` (`to` 处理人, `re` 该 duty; 不吃唤醒预算, 同 overdue-remind), 正文列出每个任务 (类型 · id · 描述 · 起于几分钟前 · 输出文件路径 + 此刻大小 / 最后写入时间, 或「文件已不在」), 并说清「通知不会再来, 先读输出, 没跑完就重跑, 照常交代这条 duty」。走账本而不是 notices 信箱: 信箱投递失败即丢、reload 即清 —— 用一条会丢的提示去补一条丢了的通知不成立; 账本行由泵可靠投递, rolepage 可见。
- **活任务不误催**: 死叶子的 5 分钟早催 (`hit.dead`, 常规阈值还没到的那次) 落行前, 再问一次 `bgWaiting(uid)` (`daemon/bg-lost.ts` `waiting`): 处理人的 pane 活着 (`paneAliveFor`)、transcript 里有起于 `rooms.overdue.bgWaitMin` (缺省 60, hot, 0 = 不认) 之内 (且不早于它出生)、未收到通知、未被 bg-lost 报过的后台任务 → 它有东西会叫醒它, 这一拍不早催。常规 `remindMin` / group / zombie 不受影响 (只压早催, 有界)。

**为什么选 d**: 缺口只出在「进程换了」这一个点上, daemon 恰好独占这个点 (重生是它做的) 且手里有全部事实 (transcript); 不依赖模型自觉 (b)、不加工具面 (a), 老 pane 立即受益 (判定全在 daemon 侧)。放弃 a: 配合成本与工具面兼容成本远大于收益。放弃 b: 靠自觉等于没修。c 保留为底座 —— d 就是给它补上事实并去掉误催。

## 3. 对死叶子 / overdue 的影响

- bg-lost 行是 daemon 的 trigger 行: 不算处理人的活动 (逾期时钟不被它推后); 它是一条待投递唤醒 → 死叶子的 `driven` (`hub.pending`) 在它送达前认处理人「有东西会让它动」, 不会同时再落一条早催。送达后处理人仍不动 → 常规阈值照催。
- `bgWaiting` 只挡 `dead` 早催, 不进 `overdueStateOf` (看板的逾期标记照旧按死叶子判: 看板标红不打扰谁, 提醒才贴进会话)。
- 链上的叶子判定 (`buildDependencyLeaf`) 不变。

## 4. 去重 / 边界

- 同一任务只报一次: 读账本里已有 `bg-lost` 行正文的清单 (`- <kind> <id> · …`, `reportedBgIds`) 扣掉。`--resume` 会把旧 transcript 整段复制进新 jsonl, 旧任务在新文件里仍「开着」—— 所以 `bgWaiting` 也扣掉已报过的。
- 回看窗口: 起于重生前 24 小时内, 且不早于成员的 `bornAt` (克隆的 transcript 以父亲的历史开头, 父亲的任务不是它的)。
- 处理人名下没有开着的 duty: 不写行 (没有人在等它交代; 日志一行)。
- 重生记录只在内存: daemon 在重生后 2 分钟内重启就漏报这一次, 退回死叶子催办 (会叫醒它, 只是说不出丢了什么)。
- 只认 `--resume` 重生为边界: /clear (进程不退出, 见 §1) 与 `/new` (有意开新会话) 都不算; 若日后实测 /clear 也会杀掉后台任务, 在 `onContextCut("clear")` 上挂同一个 `respawned` 即可。
- 认不出的格式 (Codex rollout、CodeBuddy 的无 id 通知): 折出空账, 退回死叶子催办。
- `nohup … &` 之类脱离 CLI 的进程: transcript 里看不到, 不在覆盖内 —— 规程写「长命令用 `run_in_background`, 要跨重启的等待用 `schedule_task`」。
- 配置: `rooms.overdue.bgWaitMin` (缺省 60, 0 = 不认活任务) · `rooms.overdue.bgLost` (缺省 true, false = 重生时不补行), 都 hot。
- 代码: `shared/cli-bg-tasks.ts` (纯: 折叠 `openBgTasks` · 判定 `lostAtRespawn` / `waitingOnBg` / `dutyToNudge` · 正文 `bgLostText` · 去重 `reportedBgIds`) · `daemon/bg-lost.ts` (`createBgLostWatch`: `respawned` / `scan` / `waiting`) · `session/ensure-pane.ts` `onRespawned` → `MirrorBridge.onRespawn` · `daemon/peers.ts` `transcriptTail` · `daemon/index.ts` 接线 · `daemon/room-overdue.ts` `bgWaiting` · 测试 `tests/cli-bg-tasks.test.ts` / `tests/bg-lost.test.ts` / `tests/ensure-pane.test.ts`。
