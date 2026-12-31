# 转发而不是复述：上层 agent 怎么不重写下层的结果

> 状态：调研稿（2026-12-31，`.FrankJones0`），只出报告，未改代码。代码依据：main@d7f5ac42，路径相对 `src/`。
> 问题（z）：「现在管家和 lead 都会总结和转发消息，其实会造成很多浪费。调研下 a2a、crewai 等怎么处理这个问题的。我的思路是转发聊天，也就是让 ai 可以选择去读，完全避免重复写。在 im 接入点，具体的做法就是先转发，再总结。」
> 数据：本机 `~/.corps/state/rooms/` 825 个账本，17396 条 msg 行（2026-11-20 ～ 12-31）。脚本是一次性的，口径写在 §2.2。**不是 Mac 生产侧的数据。**

## 0. 结论

1. **业界的主流做法是「传引用 / 透传」，不让上层重写。** 共有四种手法：
   - 结果和对话分开存，靠 id 引用（A2A 的 Artifact 加 `referenceTaskIds`；Anthropic 的做法是子 agent 写进文件系统，只把引用交回协调者）。
   - 透传工具（LangGraph supervisor 的 `forward_message`）。
   - 共享线程或消息池，大家都直接读原话，不需要谁转述（AutoGen GroupChat / Swarm、MetaGPT）。
   - 直接移交控制权，由下层自己对用户说话（OpenAI Agents SDK 的 handoff）。

   只有「把 agent 当工具」（as_tool、CrewAI 的 hierarchical manager）这一类保留了上层叙述，它们的应对办法是限制返回什么，比如 `custom_output_extractor` 或结构化输出。
2. **corps 的浪费集中在「子件在 dm 里交代 → 管家在绑定 room 里向人重写」这一跳。** 41 天里有 710 次这样的转述。子件 done 正文中位 1495 字，管家转述中位 510 字，合计重写了 44 万字。转述与原文的字符二元组包含度中位 **0.46**，随机配对的基线只有 0.16；330 次（46%）包含度 ≥ 0.5，基线是 3/743。另有 318 次是 lead 向它的提问方（dm/adhoc）再转一跳，合计 44 万字。
   **根因是结构上的，不是模型不听话。** 「派活默认落 dm」（人 2026-12-26 定）让 96% 的子件 done（681/710）人看不见，管家只能重写。宪章里「它那条 done 人已在群里看到，别复述」这条前提，在 dm 缺省下基本不成立。
3. **z 的思路是对的，而且比「总结得更短」更根本。** 推荐分两步落地：
   - **P1 引用转发**：`chat_reply` / `chat_say` 加 `forward: [msgId]`，账本只存引用。IM 侧先发被转发那条（daemon 确定性渲染：作者头、首段或 brief、全文链接，不经模型），再发管家的增量。模型只写增量。
   - **P2 直通交代**：派活时声明 `relay:"forward"`，子件 done 由 daemon 直接转进人的 room，并代管家关掉人那条 duty，**整轮不唤醒管家**。只有 need / error / canceled 才叫醒它。

   P1 省的是写（输出 token、复述失真）。真正的大头是转述轮本身：一轮输入 p50 约 37 万 token，多为缓存读，要靠 P2 去掉。

## 1. 业界怎么做（带出处）

| 框架 | 上层拿到下层结果的方式 | 避免复述的手段 | 可信度 |
|---|---|---|---|
| **Google A2A** | Task 是工作单元，产出放在 **Artifact**（由 Part 组成：text / raw / url / data）。规范要求 Message **不应**用来交付任务产出，结果**应**作为挂在 Task 上的 Artifact 返回。追问或返工用 `taskId` / `contextId`，Message 上的 `referenceTaskIds` 引用已有 task。大文件用 `url` 指针，不内联。Artifact 可以流式追加（`TaskArtifactUpdateEvent` 的 `append` / `lastChunk`）。 | **结果与对话分离，靠 id 引用。** 上层要的是 Artifact 本身，不是一段叙述。 | 规范页较长，只核到前 4 万字原文，Part / Artifact / 流式部分来自摘要 |
| **LangGraph supervisor** | `create_forward_message_tool(supervisor_name)` 生成 `forward_message(from_agent)`，把某个 worker 的最后一条消息**直接送到图的最终输出**。原文说它「saves tokens for the supervisor and avoids potential misrepresentation of the worker's response through paraphrasing」。另有 `output_mode="last_message"`（只把 worker 最后一条放回 supervisor 上下文）和 `full_history`。 | **透传工具**，和 z 的「转发」一模一样。注意该库现在建议多数场景改用 tool-calling 方式实现 supervisor。 | 原文 |
| **OpenAI Agents SDK** | 有两种模式。**handoff**：「it's as though the new agent takes over the conversation」，接手方看完整历史，直接面对用户，不回到上层；`input_filter`（如 `handoff_filters.remove_all_tools`）裁剪它继承的历史。**as_tool**：manager 保持控制，专家的结果作为工具返回值，`custom_output_extractor` 决定 manager 收到什么。 | handoff 让下层自己说话，上层不复述；as_tool 限制回传的内容。 | 原文为主，tools 页部分是摘要 |
| **AutoGen / AG2** | RoundRobin / SelectorGroupChat：「all agents share the same context」，每个发言都广播给所有成员；selector 只选下一个发言人。Swarm 也共享同一条消息上下文，用 `HandoffMessage` 交棒，各 agent 把工作直接追加到共享线程，而不是回报给 planner。 | **共享线程**：谁都读原话，没有转述这一层。代价是每个成员的上下文随线程增长。 | 原文；「selector 不改写消息」是推断，文档只说它选人 |
| **MetaGPT** | 论文 §3.2：「a shared message pool that allows all agents to exchange messages directly」，按角色订阅（`_watch`），前置消息齐了才动作。agent 之间交换文档和图（结构化产出），「rather than dialogue」。 | **共享黑板 + 订阅**，交换的是结构化产物，不是聊天总结。 | 论文原文 |
| **CrewAI** | `context=[task…]` 把前序任务的输出「automatically relayed」给后序任务。`TaskOutput` 有 `raw` / `pydantic` / `json_dict`；`summary` 只是描述的前 10 个词，不是模型总结。`output_file` 落盘。crew 的最终输出就是最后一个 task 的输出。hierarchical 的 manager 负责委派、审核、判定完成，文档没说它会改写 worker 的产出。 | 产出直接传给下游，最终输出取最后一个 task 原文；manager 负责审核，不负责转述。是否原样内联进 prompt，文档没写。 | 原文 |
| **Anthropic Research（多 agent 研究系统）** | 「Subagents call tools to store their work in external systems, then pass lightweight references back to the coordinator」，原文认为这样能减少「copying large outputs through conversation history」的 token 开销，并把这一节命名为 minimize the "game of telephone"。同文给出的数字：多 agent 约是普通聊天 token 的 15 倍。 | **产物外置 + 轻引用**，协调者不经手全文。 | 原文 |

**共识**：凡是在意成本和保真的系统，上层都**不**负责把下层的话再写一遍。下层的结果有一个可寻址的位置（Artifact id、消息 id、文件、共享线程），上层传引用或直接透传，自己只补决策。保留上层叙述的设计都把叙述当成可选项，并且会限制回传内容。

出处：
- A2A 规范 https://a2a-protocol.org/latest/specification/
- langgraph-supervisor https://pypi.org/project/langgraph-supervisor/ · https://reference.langchain.com/python/langgraph-supervisor/handoff/create_forward_message_tool
- OpenAI Agents SDK https://openai.github.io/openai-agents-python/handoffs/ · https://openai.github.io/openai-agents-python/multi_agent/ · https://openai.github.io/openai-agents-python/tools/
- AutoGen https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/teams.html · …/selector-group-chat.html · …/swarm.html
- MetaGPT https://arxiv.org/html/2308.00352v7 （§3.2）· https://docs.deepwisdom.ai/main/en/guide/tutorials/multi_agent_101.html
- CrewAI https://docs.crewai.com/en/concepts/tasks · https://docs.crewai.com/en/learn/hierarchical-process
- Anthropic https://www.anthropic.com/engineering/multi-agent-research-system

corps 已经有的对应物：消息 id 全机唯一、可跨 room 寻址（相当于 A2A 的 id 引用）；`redo` 字段就是 `referenceTaskIds`（`shared/room.ts` MsgRow 注释里写明了）；`ARTIFACT:` 行加 rolepage brief（相当于 Artifact）；绑定 room 本身就是共享线程（相当于 AutoGen）。**缺的只有一个：「把一条已有的行转进另一个 room 给人看」的原语。** 所以管家只能重写。

## 2. corps 的浪费发生在哪几跳

### 2.1 链路

```
人 ──(绑定 room)──► 管家(host)
                     │ chat_ask / spawn → 默认落 dm:<管家>|<执行者>     (人 2026-12-26: 别把 agent 往来暴露进群)
                     ▼
                  执行者 / lead ──(lead 再派)──► 子件 …
                     │ chat_reply done（dm，人看不见）
  ① 读：wake 把 done 全文贴进管家（trigger 行不截断，room-hub.ts render: 100_000）
  ② 写：管家 chat_reply 人那条 —— 宪章「交代回来」要求「人还不知道的」，
        但因为 done 在 dm 里，「人还不知道的」= 几乎全部 → 重写一遍
  ③ lead 情形再多一跳：子件 done → lead 读 + 重写给管家（dm）→ 管家再读 + 再写给人
```

浪费有三种，代价各不相同：

| 跳 | 读（输入） | 写（输出） | 其它 |
|---|---|---|---|
| ① 子件 done → 管家 wake | done 全文，必要（管家要验收） | — | 一次**完整的唤醒轮**：p50 每轮输入约 37 万 token（多为缓存读，`duty-collab-review.md` §3） |
| ② 管家 → 人 | — | 重写，中位 510 字 | 中位延迟 67s；复述会失真（LangGraph 文档点名的 misrepresentation） |
| ③ lead → 管家 → 人 | 每层各读一次 | 每层各写一次 | 每多一层，多一个唤醒轮 |

### 2.2 数据（脚本口径）

口径：子件写了带 status=done、有 wake 的 reply 行 C。对 C 唤醒的每个成员 A，找 A 在 30 分钟内、**另一个 room** 里写的第一条 done reply R，记一次「转述」。包含度 = R 的字符二元组中出现在 C 里的比例。基线 = R 对随机一条子件 done 的包含度。

| | 次数 | 子件原文中位 | 转述中位 | 转述合计 | 包含度中位 | 包含度 ≥0.5 | 子件在绑定 room |
|---|---|---|---|---|---|---|---|
| → 绑定 room（管家向人） | 710 | 1495 字 | 510 字 | 43.9 万字 | **0.46**（基线 0.16） | 330（基线 3/743） | 29（4%） |
| → dm/adhoc（lead 向提问方） | 318 | 1789 字 | 1196 字 | 44.4 万字 | 0.35 | 107 | 3 |

全部成员 reply 正文 802 万字。上表两类转述合计约 88 万字，占 11%。按 1 字 ≈ 0.7～1 token 算，约 0.6～0.9M 输出 token。这只是**写**的那部分。

转述轮本身是 1028 轮。以每轮输入 p50 约 37 万 token 粗算，约 3.8 亿输入 token（多为缓存读）。按缓存读约 0.1 倍价格折算，也明显大于上面的输出部分，所以**省轮比省字更值钱**。

已有的缓解措施都假设子件和人在同一个绑定 room：
- `room-hub.ts` render 的 `humanHint`：「人已经在群里看过 … 的发言」，只对绑定 room 里出站的行生效。
- 宪章「交代回来」：「它那条 done 人已在群里看到，别复述」（`daemon/wizard.ts:1102`）。
- 派活回包的 `said`：省的是派活确认，不是交代。

这三条和「派活默认落 dm」冲突。数据里 96% 的转述，它们都管不到。

## 3. 评估 z 的思路：「转发代替重写；IM 接入点先转发，再总结」

### 3.1 落地形态

**P1：引用转发原语（`forward`）**

- `chat_reply` / `chat_say` 加参数 `forward: string | string[]`，填消息 id，可跨 room。账本行 `MsgRow` 加 `fwd?: string[]`，**只存 id，不复制正文**（同 `redo` 的做法）。
- **账本 / rolepage**：这一行渲染成「↪ 转发 .执行者 [id]」加管家的增量。rolepage 内嵌被转发的那一行，可以点进原 room。
- **IM 出站（先转发，再总结）**：`roomMirror` 遇到 `fwd` 时先发被转发的行，再发增量。
  - 头用 `🫡 .执行者：`（`BRAND_EMOJI`），前面加一个「↪ 由 .管家 转发」标记。
  - 正文由 daemon 确定性截取：取 `duty-enrich` 已有的 brief（首句、`commit <sha>`、`ARTIFACT:` 路径），或者首段，超过阈值（建议 600 字）就截断，附 rolepage 全文链接（沿用审批卡 `detailUrl` 的票据和 web session 门禁）。
  - 不经过模型。增量为空时只发转发那条。
  - 如果原行本来就在同一个绑定 room（人已经看过），就不再重发，改为 `quote` 引用（`OutMsg.quote`，企微渲染成 blockquote，`transport.ts:77`）。
  - 飞书 / Slack 的 `replyToId` 只能引用平台上真实存在的消息，dm 行没有平台 id，所以一律由 bot 重发。
- **模型侧**：宪章「交代回来」改成：子件 done 在 dm 里时 `chat_reply({re: 人那条, forward: 它那条, text: 只写增量})`，没有增量就不写 text。
- **读侧（「让 AI 可以选择去读」）**：wake 渲染里，`fwd` 行只显示引用和 brief，不展开全文；要全文时 `room_read` 那个 id。这样再上一层（比如 lead 转给管家，管家再转给人）可以**原样传引用**，不用各层都读全文。

**P2：直通交代（`relay:"forward"`）**

- `chat_ask` / `spawn` 加 `relay:"forward"`，只对 `for` 指向人名下 duty 的派活有效。子件以 done 关掉这条 task 时，daemon 在 hub 的 `onClosed` 里直接写一行：`author=管家, re=人那条, fwd=[子件那条], status=done, text=""`。这一行走正常的 judge（权限按「管家代写」放一个窄口子：只许 fwd、不许正文），同时关掉人那条 duty。**管家不被唤醒**，只在 seen 游标上记为已读。
- 子件交代 need / error / canceled，或者它的 done 带了 `unverified` 证据警告时，按现状唤醒管家。直通只走顺路。
- 对 lead 链同样适用：子件 → lead 直通，lead → 管家直通，人看到的是最底层的原话，中间层零轮。

### 3.2 取舍与风险

| 风险 | 说明 | 对策 |
|---|---|---|
| **IM 可读性** | 子件 done 中位 1495 字，比管家转述（510 字）长约 3 倍，原样转进群会刷屏，而且是写给成员看的（commit、路径、测试输出）。 | 转发体用 daemon 截取的 brief 加全文链接，不发全文；同时把宪章执行者段的「答案写在 chat_reply 里」补一句「**首段写给人看的结论**」——这一条要求不增加 token，却让转发天然可读。 |
| **隐私 / 可见性（dm → 群）** | 2026-12-26 的规矩是「别暴露 agent 间往来」。转发是**显式发布**，不是自动镜像，没有违背这条规矩，但要防止转出不该转的东西。 | v1 只允许转发：① 转发者是源 room 成员；② 被转行的作者是成员或 daemon，不转别的 room 里人说的话；③ 被转行是对转发者**派出去的活**的交代（`re` 链指向转发者开的 duty），这覆盖了 96% 的场景。跨传输（企微 ↔ 飞书）的群不转。`owners.enforce` 打开时，被转行的作者 owner 必须等于目标 room 的 owner 或与其不冲突（走 `driveRefusal` 的同一判据）。附件不随转发外发，只给链接。 |
| **失去验收** | 宪章要求管家「你写计划、验收标准并验收」。P2 跳过了管家这一轮，等于免检。 | P2 只能按单开启（派活时声明），缺省关闭；`unverified` 有警告、或 status 不是 done，都回落到唤醒。适用于 light / mini 的明确小活。管家要验收的活就不开 P2，走 P1（仍然读一遍，但只写增量）。 |
| **人看不懂上下文** | 子件的话是对管家说的（「按你说的改了 X」），人看到会摸不着头脑。 | 转发体头部带上原派活的题（`duty-title` 的首句），比如「↪ .执行者 交代『修复 X』：…」。 |
| **语义漂移** | 现在「绑定 room 每行都进聊天」是硬规则；转发行在 IM 里出现了别人的名字，人可能以为那个成员在群里。 | 「↪ 由 .管家 转发」标记是必须的，并且不把转发者加进 room 成员。 |
| **兼容** | 正在跑的 pane 缓存了旧 schema，看不到 `forward`。 | 新参数只在 tools/list 上出现；旧 pane 照旧重写（退化为现状）。需要重生或 handoff 后才生效（见工作区记忆「MCP 工具面改动后要重生 pane」）。 |

### 3.3 节省估算（数量级）

- **P1**：转述正文约 88 万字 / 41 天，保守按一半是复述算（包含度中位 0.46），省约 0.3～0.45M 输出 token / 41 天。主要价值是**保真**和**人看到原话**，token 不多。
- **P2**：每免掉一个转述轮，省约 37 万输入 token（缓存读为主）、约 67s 延迟和一次复述。假设 1028 个转述轮里有 1/3 适合直通（明确的小活、done、无警告），约 340 轮，折合约 1.3 亿输入 token / 41 天。这是 P1 的一到两个数量级以上。
- 注意：「无账本行的唤醒轮」占 27.7%（`duty-collab-review.md`）。P2 也会顺带减少「被叫醒只为说一句已转达」的空转。

## 4. 推荐方案与最小改动点

**推荐**：先做 P1（原语 + IM 先转后补 + 宪章一句）。上线后用同一个脚本复测包含度和转述字数。再做 P2，缺省关闭、按单开启，先只给 `tier: light|mini` 的白板 spawn 用。

不推荐把派活改回「默认落绑定 room」来让人直接看见子件原话（相当于 AutoGen 共享线程那条路）：这会推翻 2026-12-26 的规矩，人会看到全部往来。转发是**挑着发布**，正好卡在中间。

**P1 改动点（文件级）**

| 文件 | 改动 |
|---|---|
| `shared/room.ts` | `MsgRow.fwd?: string[]`。`judge`：校验 fwd（存在、转发者可见、§3.2 的三条约束）。`mirrors()`：正文为空但带 fwd 的行照样出站。`renderMsgLine`：fwd 行显示「↪ .x [id] brief」，不展开全文。 |
| `daemon/room-hub.ts` | append 时经 `store.roomOfMsg` 解析 fwd 行，传给 `p.mirror`（签名加一个 `fwd?: MsgRow[]`）。render 时 fwd 行不展开。 |
| `daemon/index.ts` `roomMirror`（约 1804 行）| 先发转发体（作者头、派活题、brief / 首段截断、全文链接；同 room 已出站的改用 `quote`），再发增量。都走 `registry.send`，不绕开中间件。 |
| `shared/duty-enrich.ts` / `shared/duty-title.ts` | 复用 brief / title 生成转发体（纯函数，加一个 `forwardBody(row, ask)`）。 |
| `mcp/tools.ts` | `chat_reply` / `chat_say` 加 `forward` 参数及说明（机制写在工具描述里）。 |
| `daemon/index.ts` `POST /room/reply` · `/room/say` | 把 `forward` 透传进 hub append。 |
| `daemon/wizard.ts` 「交代回来」（约 1100 行）及执行者段 | 一句话说明何时用：子件 done 在 dm 里 → `forward` 加增量。执行者段加「首段写给人看的结论」。 |
| `shared/role-render.ts` / `shared/room-view.ts` / `web/chat.js` | rolepage 内嵌被转发的行，可以跳回源 room。 |
| `tests/` | judge 的 fwd 约束（越权转人话、非成员、跨传输都要拒）、mirrors 空正文加 fwd、roomMirror 先转后补的顺序、同 room 走 quote。 |
| `docs/design/room/contract.md` | §3a 镜像规则加 fwd 一条。 |

**P2 增量**：`mcp/tools.ts`（`chat_ask` / `spawn` 的 `relay`）；`shared/room.ts`（MsgRow 上记 `relay:"forward"`，judge 放「代写只许 fwd」的窄口子）；`daemon/room-hub.ts` `onClosed`（直通判定：status=done 且无 `unverified` 且 `for` 指向人名下的 duty → 代写关账行、给管家推进 seen、不唤醒）；`shared/stats-events.ts`（记一类「直通」事件，供复测）。

## 5. 遗留

- 包含度是字符二元组的粗口径，能证明「大量复述」，但不能精确算出复述了多少。要精确就得抽样人工标注。
- 37 万 token / 轮引自 `duty-collab-review.md` 的全体唤醒轮 p50，转述轮单独的分布没有另算。
- A2A 规范里 Part / Artifact / 流式的细节只核到了摘要，落地时不依赖它们。
