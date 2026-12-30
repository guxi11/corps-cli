# 计划即 duty：一个原语统一「派活」与「计划」

> 状态：已落地（CHANGELOG [Unreleased]「plan 并入 duty」S1–S4）。本文说明设计、好处，以及与几类常见做法的取舍对比。
> 事实依据：[architecture.md「编排」](architecture.md)、[room 契约](room/contract.md)、`src/shared/duty-steps.ts`、`src/daemon/plan-retire.ts`。

## 1. 问题

以前 corps 里有两套「还欠着什么」的账：

- **duty**：`chat_ask` 开给某个成员的一条账，只有处理人 `chat_reply done / passed / canceled` 才能关；逾期有提醒、僵尸账有 GC。
- **plan**：独立的 plan 记录（任务 DAG、`paused` 状态、专属提醒、`planId` 挂在消息上、「未结束 plan 阻止退役」）。

两套账各有一份状态机，要保持一致：plan 的任务做完了 duty 没关、duty 取消了 plan 还以为在跑、重载时两边各自恢复……每次改一边都要问另一边怎么办，rolepage 也要画两种视图。

## 2. 设计

**一个原语：duty。计划 = 成员开给自己的一组 duty（自派步骤）。**

| 概念 | 落在哪 |
| --- | --- |
| 计划 | `plan_create({steps:[{key,text,after?,to?,oracle?}]})`：一次落 N 条自派 duty（`POST /room/steps`，`shared/duty-steps.ts` 校验，一次最多 50 步） |
| 步骤 | 一条 duty，行上带 `MsgRow.self`；`to` 缺省 = 自己，也可以直接指给别的成员 |
| 步骤状态 | duty 的开 / 关，**没有第二份状态**；做完 `chat_reply done`，不做了提问方 `canceled` |
| 顺序 / 依赖 | `after`：前置全部关账之前该步不唤醒，关齐后 daemon 恰唤醒处理人一次 |
| 编辑 | `chat_ask({amend})`：原位改 text / after / to（asker、host、处理人的直属 parent、人可改；`after` 整份替换且必须无环） |
| 放弃 | 提问方对该步 `chat_reply canceled` |
| 进度 | `pending_items` / rolepage 事项栏：自派步骤折叠进根 duty 的「↓依赖」 |
| 血缘 | `for` 记「这条是为哪条 duty 派的」；步骤默认挂在唤醒本轮的那条 duty 下，依赖树因此接得上 |

几条保持简单的规则：

- **账本是单一事实源**。room 账本（append-only、每次追加 fsync）里的行 + 折叠规则就是全部状态；daemon 不另存计划。
- **`after` 只许指前面的步骤**（或已有 duty 的完整消息 id），写成时就排除自指 / 前向引用，依赖天然无环；`amend` 改 `after` 时同样校验无环。
- **daemon 只落账和唤醒，不代替 owner 推进**：拆分、派发、验收仍由 owner 显式做（`chat_ask` / `spawn` 派子件，带 `for`）。
- **自派行只记账**：不镜像进企微、不算回合末欠账，排队中（前置未满足）的步骤不算逾期。
- **overdue 与 stale GC 自动覆盖步骤**：步骤就是 duty，所以逾期提醒、僵尸账标注、stale GC（见 [architecture.md](architecture.md)）不用为计划再写一遍；叶子优先——有未关子件时先提醒子件的处理人。

### 已退役与迁移

plan 记录（`shared/plan.ts` · `daemon/plans.ts` · `plan-http.ts` · `plan-reminders.ts` · `plan-shape.ts`）、plan 提醒、DAG 视图、`planId` 写入、「未结束 plan 阻止退役」均已删除。`plan_get` / `plan_list` / `plan_update` 与旧写法 `plan_create({title,tasks})` 只剩返回「已退役」的桩（HTTP 410），因为在跑 pane 的 MCP schema 在出生时就缓存了。启动时一次性迁移（`daemon/plan-retire.ts`）：旧 `plans.jsonl` 里未结束的 plan 各给 owner 一条 trigger，让它用 `plan_create({steps})` 重开或放弃；账本随后改名 `plans.jsonl.retired`（不删，幂等）。旧账本行里的 `planId` 字段仍被宽容读取。

## 3. 好处

1. **少一套状态机，少一类一致性问题。** 「计划与 duty 对不上」这类 bug 没有了存在的前提。
2. **崩溃 / 重载靠账本重算。** 谁欠什么、哪一步轮到谁，每一轮从账本重新算（与唤醒泵同一套逻辑），不需要恢复专门的计划状态。
3. **可观测直接复用 rolepage。** 事项栏的 duty 树、duty 卡片的「派 → 做 → 交代」三段、turn 摘要全部适用于步骤，不再维护单独的计划页。
4. **提醒与僵尸治理复用。** 逾期提醒、群内可见的逾期行、疑似僵尸账、stale GC、成员消失时的 `canceled` 都按 duty 规则覆盖步骤。
5. **没有额外工具面。** 工具名册里只多一个 `plan_create` 语法糖；编辑用 `chat_ask`、放弃用 `chat_reply`、查看用 `pending_items`——模型要记的东西更少，上下文成本更低。
6. **没有「暂停 / 退休拦截」这类特例。** 结束一个带未完成自派步骤的成员，按 duty 规则撤账即可。

## 4. 与相关做法对比

下面只写凭公开资料能确定的大意，不涉及具体版本或细节；「取舍」一栏是 duty 方案相对该做法的得失。

| 做法 | 大意 | duty 方案的取舍 |
| --- | --- | --- |
| **显式 workflow / DAG 引擎**（LangGraph、Temporal 等） | 流程是预先定义的图或代码，引擎负责执行、重试、超时、持久化与重放 | 得：不需要预先定义流程，计划可由模型运行时开、改、放弃；不引入引擎与图 DSL；状态就是账本。失：**没有全局 DAG 的静态校验**（只有「after 指前面的步骤 / 无环」），**依赖只有 `after` 一种**（无条件分支、循环、动态扇入扇出的一等表达）；重试、补偿、超时等语义没有内建，由 owner 自己安排（逾期提醒只提醒，不自动重试） |
| **易失清单**（Claude Code 的 TodoWrite 式待办） | 一份写在会话里的清单，随上下文存在，无独立持久化 | 得：步骤有归属人、有依赖、跨会话 / 跨成员、重载不丢，能被别人看到并被提醒。失：比一行待办重——要 `key`、要落账本，写一份清单的成本更高；账本里会留下步骤行 |
| **Issue 任务追踪树**（GitHub Issues 的子任务 / 依赖） | 人维护的持久任务树，评论即讨论 | 思路最接近（持久、可追溯、树状）。得：账与对话在同一份账本里，派活即唤醒对方，状态变化自动触发下一步；失：没有 issue 那样面向人的标签 / 里程碑 / 看板与跨仓库检索 |
| **Planner 任务列表**（AutoGen、CrewAI 等框架里由 planner 产出任务列表） | 一个规划者生成任务序列，由框架在进程内按序调度 | 得：任务列表不依附某个进程，进程重启不丢；不要求集中式规划者，任何成员都能给自己开计划。失：没有集中式调度器，**并行怎么排、验收怎么推进都靠 owner 自己做**；不保证全局最优 |
| **事件溯源 / 账本**（event sourcing、append-only ledger） | 状态 = 对事件日志的折叠 | 这就是本方案的底层思想：计划没有自己的存储，只是对账本行的一种读法。得：审计、重放、重算都是自然的；失：读状态要对账本折叠（有成本）；账本只追加，不适合当可随意改写的草稿 |

### duty 方案弱在哪（如实）

- **没有全局 DAG 静态校验**：只保证无环与「after 只指前面」；不检查「这张图合不合理」，也没有并行度分析。
- **依赖只有 `after`**：没有条件边、没有失败分支；某步 `canceled` 后下游怎么办由 owner 判断。
- **没有内建的重试 / 超时 / 补偿**：逾期只触发提醒与 GC，不替人重做。
- **成本落在人 / 模型身上**：owner 必须自己推进计划；daemon 刻意不「代替 owner 推进」（同样的原则见 [worktree-parallel.md](worktree-parallel.md)）。
- **一次最多 50 步**，更大的编排应拆成多个计划或交给专门的工作流工具。

这是有意的取舍：corps 的场景是「一群有判断力的成员协作」，流程多变、中途常改，引擎式的强约束会成为负担；而账本 + 提醒 + 可视化已经覆盖「别忘了、别丢、看得见」这三件事。

## 5. 相关

- 操作面：[成员与编排指南](../guides/members.md)（自派步骤记账）、[rolepage](../guides/rolepage.md)（事项栏）。
- 架构：[architecture.md「编排」](architecture.md)；账本与 duty 规则：[room/contract.md](room/contract.md)。
