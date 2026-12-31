# 管家档位对照试验: 设计与度量口径

状态: 设计稿, 未改代码、未改线上配置。2026-12-31, 来源: 对管家分派的评估 (「判断步用 standard, 机械转发保持轻档; 用误派率、amend 次数比较, 别凭感觉改」)。
试验结果回报后由人决定是否改默认。

标记: **[测]** 本机实测 · **[读]** 读代码得到 · **[推]** 推断, 未验证。

## 0. 结论先行

- **能做的只有「按时段交替」的 A/B** [读]: 管家档位只有一个全局键 `models.router`, 没有按聊天的档位; 按聊天手动 `set_model` 在管家下次重生 / 交接 / 冷恢复时会被 router 压回去 (§1.1), 频道帖子管家按 room 连续新生, 也拿不到稳定的按聊天分组。
- **本机 A 与 B 同模型, 只差 effort** [测]: light = opus·medium, standard = opus·high。包里 Claude 缺省档位表 light 与 standard 都是 sonnet·medium, 缺省安装上 A ≡ B, 这个试验没有意义。所以各臂要写成**解析后的 (model, effort)**, 不能只写档位名。
- **主指标定为误派率** (§4.2), amend / redo 太稀不能当主指标 [测: 近 7 天全机 amend 6 次 (其中改派 `to` 0 次), redo 1 次]。
- C 臂 (只给判断步升档) 在现有能力内只有「判断步交给一个 standard 参谋成员」这一条可做, 而且有代价; 建议 A/B 有结论后再定要不要做 (§2)。

## 1. 现状

### 1.1 管家档位从哪读 [读]

| 项 | 位置 | 值 |
|---|---|---|
| 档位键 | `models.router` (`src/shared/config.ts` `Models`), `hot` | 缺省 `standard` |
| 本机实际 | `~/.corps/config.jsonc` `models.router` | `"light"` |
| 本机档位表 | `models.backends.claude.tiers` | light = `opus`·`medium`, standard = `opus`·`high`, ultra = `claude-fable-5-2` (mini / hard 缺省) [测] |
| 谁套这档 | `stewardTierOf` (`src/daemon/chat-name.ts`): 无 slot 的默认会话、`guide` 化身、内部 key | 普通 slot 成员不套 |
| 何时生效 | `newStewardSpec` / `resumedStewardSpec` (`src/daemon/steward-model.ts`), 调用点 `mirror-bridge.ts` 新会话处 | 首建、`/new`、交接、冷恢复、死 pane 重生**都重读 router 并压过显式模型和绑定里记下的值**; 已在跑的 pane 不自动切换 |
| 空 model 兜底 | `withLightFallback` | 档位 model 为空就落该后端 light 档 |
| 档位路由 | `tiers.<档>.route` | 只作用于白板 spawn, **管家不跟路由** (照读本档原生 model) |

`steward-guard.ts` 头注释里写的 `models.steward` 已不存在, 现行键是 `models.router`; 宪章与 `docs/guides/members.md`「领主与分派」都按 router 写。名册里管家记录 `kind: steward | global-steward`, 本机近百条都是 `tier: light` [测]。

### 1.2 管家一轮里的「判断步」与「机械转发」[读]

依据 `src/daemon/wizard.ts` `renderStewardRules` 与 `src/daemon/charter-blocks.ts` (`fourQuestions`, `ultraPairing`, `verifyEvidence`):

| 判断步 (决定对错) | 机械转发 (照章办事) |
|---|---|
| 检查单分流: 自己答 / 一条状态命令 / 派出去 | 问进度: `pending_items` / `peek_peer` / `room_read` 后转述 |
| 续篇还是新活 (写集冲突、会不会阻塞对方) | 按人那条消息 id 写派活正文 (不复述原话) |
| 拆不拆: 简单直派、复杂交 `hard` lead | 收到 done 后 `chat_reply` 向人收口 |
| 选人: 复用已有成员还是 `spawn`、`from` 谁 | 执行者请示升档时照做 `set_model` |
| 定档: 四问判 light / mini / hard, ultra 配 standard | 给 room 起名、拉人、发公告 |
| 验收: 核 commit、diff、自验输出是否覆盖验收标准 | 被手闸拒后改道 `spawn` / `chat_ask` |

要注意: 判断步和机械步混在**同一轮**里 (读完人话才知道是哪类), 这一点决定了 C 臂很难做 (§2)。

## 2. 试验臂

| 臂 | 内容 | 本机解析 | 现有能力内可做吗 |
|---|---|---|---|
| **A** | 现状: `models.router: "light"` | opus·medium | 是 (现状) |
| **B** | 全程 `models.router: "standard"` | opus·high | 是: 改一个 hot 键, 再让在跑的管家换上 (§3.3) |
| **C1** | 判断步按轮 `set_model` 升档 | — | **否**。① 切换是在 pane 里打开 TUI `/model` 选择器 (`selectModel`), 管家自己这一轮还在跑, 新档最早下一轮才生效, 判断步已经过去了; ② 「这一轮是不是判断步」要在注入前判定, 得在 daemon 里加一个分类器, 那就是自动派发, 本稿不做; ③ 跨模型切换会让提示缓存整份重读 [推: 同模型只换 effort 可能保住缓存, 未测] |
| **C2** | 管家只做机械步; 判断步 `chat_ask` 给本聊天一个常驻 standard「参谋」成员, 由它定拆分 / 人选 / 档位 / 验收 | 管家 opus·medium + 参谋 opus·high | **能, 但不干净**: 不改代码, 靠一条 `wizard_remember({scope:"chat"})` 规矩加一次 `spawn`。代价: 多一跳 (派出→首个回话要多一个参谋轮, [推] 30~90s); 参谋要另读一份聊天上下文 (token 翻倍的一部分); 「该不该交参谋」这一步本身还是轻档在判; 改了管家的行为文本, 算第二个变量 |
| C3 | 按聊天给管家定档 (如 `chatPolicy.<聊天>.tier`) | — | 否, 要改代码 (`stewardTierOf` 读它)。只有当结论是「只有部分聊天需要升档」时才值得做 |

建议: **先只跑 A/B**。B 在误派率上明显更好, 但成本超出 §5 的上限时, 再单独设计 C2 的单聊天试点。

## 3. 分组、时长与切换

### 3.1 分组: 按时段整机交替, 不按聊天 [读]

- 原因见 §0。另外 `s` 行的 `so` / `sb` 是全体管家的合计, 不分聊天 (`src/daemon/stats-sampler.ts`), 整机同一臂正好能用这个指标。
- 排法: **ABAB, 每块 3.5 天** (周一 00:00 / 周四 12:00 UTC+8 切换), 两周为一轮。交替能抵消「这周活特别难」这类时段混杂; 每块开头 6 小时算磨合期, 不计入 (切换前派出的活会在这时收尾)。
- 别在节假日开块: 2027-01-01 前后人话稀少, 算预期外样本, 从 01-04 开始。
- 对人盲: 回复头是统一的 `BRAND_EMOJI`, 不随档位变 [读], 不宣布当前是哪一臂; 只有 rolepage 的档位形状看得出, 可以接受。

### 3.2 样本量与时长 [测 + 推]

- 量 [测]: 近 7 天管家开出的非自派 ask / task 合计 963 条, 多数日子 91~209 条 (12-24 只有 16 条、12-25 只有 59 条), 557 条来自飞书帖子管家。
- 主指标 (误派率) 的估算: 设 A 的基线 10%, 要看出降到 5% (α = 0.05, 功效 0.8, 双比例检验) 每臂约 430 条; 派活按聊天 / 人 / 任务成串, 设计效应按 2 计, 每臂约 860 条 ≈ **每臂 7 天**, 所以**最少一轮 ABAB, 共 2 周**。基线低于 5% 时延长到两轮 (4 周)。
- 第 0 步 (不碰线上): 先用 §4.2 的脚本算过去 14 天 (全是 A) 的误派率, 用真实基线重算样本量, 再决定 2 周还是 4 周。

### 3.3 怎么切换 (每块边界做一次, 记进试验日志)

1. `config` 写 `models.router` (hot, 写入后新出生 / 重生 / 交接 / 冷恢复的管家就按新档起)。
2. 在跑的管家不会自己切 (§1.1)。挑**空闲**的管家逐个 `set_model({name, model, effort})` 切到本臂的 (model, effort): 不丢上下文; 驱动别人的成员要过 `driveRefusal`, 管家无主时放行 [读]。正忙的等它这一轮结束再切; `set_model` 失败的 (没有活 pane = 冷管家, 下次醒来本来就按新 router 起, 不用管) 照实记下。不用 `/new` 批量重生: 会丢上下文, 那又成了一个变量。
3. 试验日志 (`~/.corps/notes/steward-tier-exp.log`, 不进仓库): 每块一行 `块号 · 臂 · 起止时刻 · router 解析出的 (model, effort)`, 外加每个管家的切换结果 (成功 / 冷 / 失败) —— 分析时按日志把调用归到对应的臂, 不按名册里的 `tier` 猜。
4. 回滚就是同一套动作把 router 改回 `light`。

## 4. 度量口径

所有指标都按**块**算, 磨合期剔除。「管家」的判据统一用 `isStewardTarget` (`src/daemon/steward.ts`); 离线脚本没法调 daemon 时, 退到名册 `wizards.json` 的 `kind ∈ {steward, global-steward}` (两者在本机一致 [推])。

### 4.1 已上线的「分派」四项 (`GET /api/stats` → `dispatch`, `src/shared/stats.ts` `dispatchTotalsOf`)

rolepage 的窗口只有 6h / 24h / 7d / 30d, 跟块的边界对不上, 所以**分块数从原始日文件重算** (`<stateDir>/stats/<UTC 日>.jsonl` + `.bf.jsonl`, 按 `t` 切块), 口径与 `dispatchTotalsOf` 相同:

| 指标 | 原始行 / 字段 | 说明 |
|---|---|---|
| 管家忙时占比 | `k:"s"` 行的 `sb` / `so` 求和比 | 老行没字段的不计入; 停在审批卡上不算忙 |
| 派出→首个回话 p50 / p90 | `k:"r", e:"first-reply"` 的 `ms`; `src` = duty 消息 id, `room` | 全机的 ask / task 都在里面; **只取管家派的**: 用 `src` 回账本查那条 ask / task 的作者是不是管家 |
| amend | `e:"amend"` (`src` = 被改的 duty) | 太稀, 只当辅证; 是不是改派要看账本 `op:"amend"` 有没有 `to` |
| 返工 / 合并冲突 | `e:"redo"` (`src` = 被返工的 duty); `e:"merge"` 的 `n` | redo 同样太稀; merge 跟档位关系弱, 只当背景 |

提醒: 新的 `r` 事件是 Unreleased 才加的, 过去的日子要先跑 `cli/stats-backfill.ts` 回填才有数 (见 CHANGELOG `[Unreleased]`)。

### 4.2 误派率 (主指标)

**分母**: 块内管家写的非自派 ask / task 行 (`rooms/*.jsonl` 里 `op:"msg"`, `kind ∈ {ask, task}`, 没有 `self`, `author` 是管家的 uid)。spawn 开出的那条 task 也算。

**分子**: 满足下面任一条就算这条 duty D「误派」(一条只计一次):

1. **改派**: 有 `op:"amend"` 改了 D 的 `to`, 或有 `op:"move"` 把 D 挪走 (目前只有 onboarding 和退座会写 move, 要剔掉 `by` 是 daemon / guide 的)。
2. **撤回重派**: D 被 `canceled` 关账, 写这条 canceled 的是管家或人 (剔掉 `stale-gc`、`human-timeout`、看门狗、级联取消这些 daemon 写的行), 而且 2 小时内同一个管家又开了一条 ask / task 给**另一个**处理人, 两者 `for` 相同; `for` 为空时退一步, 认「同一 room、`re` 的是同一条人话」。
3. **返工**: 之后有 ask / task 的 `redo` = D。
4. (另计, 不进分子) **档位误判**: D 的处理人回了 `need`, 正文含「建议升档」。这一项单独出一个「升档请示率」, 它测的是管家定档准不准。

**怎么算 (思路, 不写代码)**: 一个只读脚本, 输入块的起止时刻。① 读 `wizards.json`, 建「uid → target、kind」; ② 逐个扫 `<stateDir>/rooms/*.jsonl` (`roomsDirOf` 那个目录), 在内存里建 `id → 行` 和 `duty → 后续行 (re / amend / move / redo)` 两张索引, 不用完整 fold (amend 不落在行里, 要单独收 `op:"amend"`); ③ 按上面四条给每条 D 打标签; ④ 输出每块的分子 / 分母, 外加按日分组的列表, 供做按日自助法 (bootstrap) 的置信区间。规模 [测]: 近 7 天扫完全部 room 文件只要几秒, 脚本参照本稿准备时用的统计脚本。

### 4.3 延迟与成本 (护栏)

| 指标 | 数据来源 | 算法 |
|---|---|---|
| 人话→管家首句 | `rooms/*.jsonl`: 人写的行 (`origin:"inbound"`, `wake` 含管家 uid) → 同一 room 里该管家写的第一行 | p50 / p90; 统计里没有这一项, 只能离线从账本算; B 臂更慢时会先在这里显出来 |
| 管家自身用量 | `k:"c"` 行, `w` ∈ 管家 target; 字段 `i` / `o` / `cr` / `cw` / `m` | 按 token 种类分开加; 换成钱时用分析当天的模型价格表 |
| 整体用量 / 每条人话 | 全部 `k:"c"` 行的 token ÷ 块内人话行数 | 误派会推高下游执行者的用量, 所以护栏看**整体**, 不只看管家 |
| 管家轮次 / 并发 | `k:"t"` 行, `w` ∈ 管家 target, `e − s` | 辅助解释忙时占比 |

注意 `c` 行的 `w` 只有实时记录才有, 回填行没有 [读] —— 成本只能用试验期间的实时数据, 不能回补。

### 4.4 人的主观反馈

- **主动问, 每块结束问一次**: 由分析者 (不是管家) 在主群发一行: 「这几天管家分派 1~5 分 + 一句最不满意的」。不说当前是哪一臂。只问参与的人, 一块一条, 不追问。
- **被动信号** (从账本算, 只当辅证): 人写的 amend / canceled 落在管家派的 duty 上; 人绕开管家直接 `.name` 点执行者的占比 (平时也有, 只看两臂的差)。

## 5. 判定规则

先定好, 跑完照着判, 不按结果改口径:

| 结果 | 决定 |
|---|---|
| B 的误派率比 A **相对降 ≥ 30%**, 且按日自助法的 95% 区间不含 0; 每条人话的整体 token **涨 ≤ 25%**; 人话→管家首句 p50 **慢 ≤ 30%**; 人的平均分不低于 A | 建议把本机 `models.router` 改为 `standard`; 同步改 `steward-guard.ts` 头注释与 members.md 的「轻模型」说法 |
| 误派率差异在区间内 (看不出来) | 保持 `light`, 这个问题先放下 |
| 误派降得明显, 但成本或延迟超出上限 | 保持 `light`, 另起 C2 单聊天试点的设计 |
| B 的误派率反而更高, 或人的评分明显更差 | 保持 `light`, 记一条结论进工作区记忆 |

包里缺省值本来就是 `standard`, 而且缺省档位表里 light = standard, 所以无论结果如何**都不涉及改包的缺省**。可能要改的只有本机配置, 以及文档 / 档位表里「管家用哪个 (model, effort)」的建议。

**风险与回滚**

- B 更慢 → 管家忙时更多, 没点名的人话排队 (看忙时占比和人话→首句)。任何一块里人话→首句 p90 超过 A 的两倍, 或人明确抱怨, 就提前回滚, 这一块作废。
- 同模型 opus, B 不多占内存; token 上涨是主要成本。
- `set_model` 有的管家没切成 → 按试验日志剔除, 或按它实际的档位归臂, 不混进去。
- 回滚 = §3.3 同一套动作改回 `light`; 不涉及代码, 随时可做。

## 6. 不做

- 不改线上缺省 (包的 `models.router` 缺省值、档位表都不动), 也不改本机 `models.router`: 第 0 步只读; 真开始试验时, 每次切换都由人点头。
- 不加自动派发, 不加注入前的「判断步分类器」(C1 的前提)。
- 不实现 C2 / C3; 不加任何新统计字段 (§4 全用已有数据或离线脚本)。
