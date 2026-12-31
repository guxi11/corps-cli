# 终句与 chat_reply 的重复：让交付只写一次

> 状态：方案 s + a + c(指标) 已落地（2027-01-01，z 批；落地记录见 §7）。调研稿写于 2026-12-31，`.LeoPrice0`，派活方 `.corps-69`。代码依据是 main@fb42f91d，路径都相对 `src/`。
> 问题（z）：「你注意看你刚才的回复和 cli 里的最终回复，也是存在大量重复的。预期是，希望 llm 学会使用 chat reply 来作为最终回复，final reply 就作为 cli 里的 reasoning 的部分，找到可靠的方法来做。之前就是用 final reply 来当作 chat reply 的，但是感觉在多个任务并行的时候不太好管理。」
> 数据来源：本机 `~/.claude/projects/*/*.jsonl`（2026-11-25 ～ 12-31）和一组离线 A/B（`claude -p` 加模拟的 corps MCP，共 53 次有效运行）。实测做到一半被 earlyoom 杀掉了，没跑完的格子都标成「未测」。脚本放在 scratchpad，是一次性的，口径写在 §1.1 和 §3.1。

## 0. 结论

1. **重复是普遍现象，不是个例。** 我看了 6783 个用过 `chat_reply` / `chat_say` 的轮次。发言之后，终句的中位长度是 **493 字**，p90 是 1586 字，只有 9% 的终句 ≤80 字。终句和本轮交代的 bigram 包含度中位是 0.64。全部终句加起来是交代总字数的 0.6 倍。
2. **根因在优先级。** Claude Code 自己的系统提示要求模型在轮末向「用户」汇报，而且告诉它用户看不到工具调用。宪章写在首条注入的 `<system-reminder>` 里，优先级比系统提示低，离轮末也最远，而且只说了终句「不是什么」，没说该写什么。证据有两条：基线终句的开头固定是「I've … posted … closed … I didn't change any code」，后面跟着把交代再写一遍；还有 25% 的终句是英文，宪章和交代却都是中文，说明终句跟的是 harness 的汇报模板，不是宪章。
3. **实测里只有系统提示这一层是可靠的。** 在 `--append-system-prompt` 里加一句固定规则（方案 s），**9/9** 次的终句都是一行 19 字的「已交代 <id> done」。交代的长度没有缩水（中位 950 字，基线 1074 字）。平均输出 token 从 2382 降到 1554（−35%），每轮耗时从 34s 降到 25s。只改宪章（a）、只改工具回包（b）、只改注入尾巴（t），都是有时灵有时不灵，a+b 也只有 4/6 次达标。
4. **推荐 s：** 一句固定的系统提示，和宪章、会话都无关，所有 claude 系 / codebuddy pane 共用。另外两件配套：宪章里 noRoute 那条改成正面定义（a，几乎零成本），终句长度只记指标、不拦截（c 的 metric 版）。b 不做。d（终句即交付）不做，只保留现在已有的「漏交代 → Stop hook 拦一次」兜底。

## 1. 基线

### 1.1 口径

- **轮**：一条非 tool_result、非 slash / 本地命令的 user 行，到下一条这样的行为止。不算 sidechain（subagent）。
- **发言轮**：轮内调过 `…__chat_reply` / `…__chat_say` / `…__notify` 的轮。**终句**：轮内最后一次工具调用之后的全部 assistant 文本。有 16% 的轮在发言之后还调过别的工具，它们的终句也照这个口径算。
- **重复度**：去掉空白和标点之后，终句的字符 bigram 有多大比例落在本轮全部发言文本的 bigram 里，即 `|B(终句) ∩ B(交代)| / |B(终句)|`。这个口径**跨语言就失效**：英文终句复述中文交代时，包含度很低，但内容其实是重复的。所以包含度只对中文终句统计，英文终句的占比单独列出来。
- **角色**：按这一轮之前最近一份宪章里的标题判断：`## 我是这个 room 的 host` 是管家，`## 我是这件活的 lead` 是 lead，`## 我是执行者` 是执行者。11 月旧宪章没有角色标题，归到「未识别」。

### 1.2 数据

| 角色 | 轮数 | 终句中位 | p90 | ≤80 字占比 | ≥300 字占比 | 包含度中位 (中文终句) | 包含度≥0.5 占比 (中文终句) | 英文终句占比 | 终句/交代 字数比 |
|---|---|---|---|---|---|---|---|---|---|
| 管家 (host) | 2373 | 337 | 712 | 5% | 57% | 0.60 | 67% | 6% | 0.82 |
| lead | 644 | 804 | 2021 | 9% | 83% | 0.42 | 39% | 57% | 1.14 |
| 执行者 | 321 | 708 | 1478 | 12% | 84% | 0.70 | 92% | 14% | 0.42 |
| .me | 80 | 251 | 611 | 28% | 42% | 0.71 | 67% | 0% | 0.76 |
| 旧宪章 / 未识别 | 3365 | 620 | 1847 | 12% | 76% | 0.67 | 78% | 34% | 0.51 |
| 合计 | 6783 | 493 | 1586 | 9% | 70% | 0.64 | 72% | 25% | 0.60 |

终句总字数是 460 万，平均每天大约 12.7 万字的纯输出。按周看几乎没有变化：12 月 W49～W53 的中位在 433～639 字之间，包含度一直在 0.60～0.62。也就是说，宪章这一个月的几轮改写都没碰到这个问题。

读法：
- **执行者**的终句几乎就是交代的翻版：中文终句里 92% 的包含度 ≥0.5。它的终句/交代字数比只有 0.42，是因为它的交代本身就长。
- **lead** 的终句比交代还长（1.14 倍），而且 57% 是英文。它的 chat_reply 多是短 progress，派活、转发写在别的 room，真正的「总结」反而落在了终句里。英文让包含度被低估，实际重复更高。
- **管家**单轮短，但轮数最多，2373 轮占了终句总量的大头之一。

## 2. 根因

| 层 | 现在说了什么 | 对终句的作用 |
|---|---|---|
| Claude Code 系统提示 | 结束时向用户简要汇报做了什么、验证了什么；用户看不到工具调用和工具结果 | **主驱动**：在模型看来，chat_reply 的正文「用户看不见」，于是要在终句里再讲一遍 |
| 宪章 `charter-blocks.ts` `noRoute` | 「终句没有任何路由语义…要谁看见就写成一行」 | 只是否定式，没有给替代写法；而且在首条 user 消息里，长会话里它离轮末越来越远 |
| `hooks/stop.sh` → `POST /room/stop-check` | 只查有没有欠着的 duty，拦一次 | 和终句内容无关。它的提示语「终句不会送到任何人那里」也只是否定式 |
| chat_reply 回包（`index.ts` `/room/reply` → `roomReply`） | `{ok, room, id, seq, woke}` | 什么都没说，模型读完回包就去写汇报 |
| 注入尾巴「你要交代: N … 用 chat_reply 交代」 | 只要求交代 | 没提终句 |

所以，在模型看到的指令里，只有系统提示正面规定了「轮末写什么」。别的层要压过它，要么在**同一层**（系统提示）说话，要么紧挨在轮末之前说（工具回包）。§3 的实测说明，后者也压不稳。

PostToolUse 也能往上下文里加 `additionalContext`，效果和 b 是同一类：都是「最近读到的一句话」。只对 claude 系有效，所以没单测。

## 3. 方案实测

### 3.1 实验台

- `claude -p`（2.1.347，`--model opus --effort high`，和 standard 档一致），cwd 是本仓库。会读 CLAUDE.md 和用户级 SessionStart hook，这一点和真成员一样。另外加 `--strict-mcp-config --no-session-persistence`，并清掉 `CORPS_*` / `TMUX*` env，保证不碰真 daemon 和真 room。
- 模拟的 MCP 服务器名叫 `corps`，工具表是真 daemon 的默认 face（19 个工具，schema 原样）。`chat_reply` / `chat_say` 按真回包的形状回 `{ok, room, id, seq, woke}`；其余工具一律回「测试环境未开放」。
- 首条消息的内容是：从真 transcript 里抠出来的宪章原文（执行者 / 管家各一份），加上 room 头，再加上任务行和「你要交代」尾巴。格式和 daemon 真注入的一样。
- 一共 3 个任务：e1 是执行者调研 `std.ts` 的三个截断函数；e2 是执行者调研 hooks/ 下各脚本；h1 是管家回答群里的人一个简单问题。
- 方案的取值如下：
  - **base**：原样。
  - **a**：宪章里 noRoute 一条换成「终句只是 CLI 里的一行状态，交代完只写一行 `已交代 <id> <status>` + 下一步，不复述，不写总结 / 列表 / 标题」，并给一个反例。
  - **b**：chat_reply 回包加上 `note: "已交付进 room。终句谁也收不到: 只写一行状态 (如「已交代 <id> done」), 别把上面的交代再写一遍。"`。
  - **t**：注入尾巴后面追加「交代即交付, 终句只写一行状态 (谁也收不到), 别复述交代。」。
  - **s**：`--append-system-prompt` 加一句英文规则，原文见 §4.1。
  - **ab / sb**：两两组合。

### 3.2 结果（只算有效运行；53 次全都调了 chat_reply）

| 方案 | 次数 | 终句中位 | 终句均值 | 终句 ≤80 字 | 交代中位 | 输出 token 均值 | 耗时均值 | 花费均值 $ |
|---|---|---|---|---|---|---|---|---|
| base | 8 | 1485 | 1431 | 0/8 | 1074 | 2382 | 34s | 0.50 |
| a | 6 | 415 | 699 | 3/6 | 968 | 2017 | 30s | 0.60 |
| b | 6 | 1070 | 847 | 2/6 | 1271 | 2171 | 33s | 0.33 |
| ab | 6 | 61 | 292 | 4/6 | 949 | 1772 | 27s | 0.32 |
| t | 9 | 677 | 936 | 1/9 | 1040 | 2303 | 32s | 0.56 |
| **s** | 9 | **19** | **19** | **9/9** | 950 | 1554 | 25s | 0.49 |
| sb | 9 | 19 | 19 | 9/9 | 761 | 1600 | 25s | 0.26 |

逐次的终句字数：

| 方案 | e1 | e2 | h1 |
|---|---|---|---|
| base | 2025 / 1606 / 2081 / 1365 | 1952 / 834 | 316 / 1270 |
| a | 1451 / 811 | 19 / 1879 | 19 / 19 |
| b | 47 / 988 | 1662 / 1152 | 61 / 1172 |
| ab | 1368 / 49 | 73 / 19 | 226 / 19 |
| t | 1154 / 420 / 470 | 2102 / 1830 / 1482 | 46 / 251 / 677 |
| s | 19 / 19 / 19 | 19 / 19 / 19 | 19 / 19 / 19 |
| sb | 19 / 19 / 19 | 19 / 19 / 19 | 19 / 19 / 19 |

未测：a / b / ab 在 e1、e2 上的第 3 次重复（earlyoom 杀掉了这几次，rc=143，已剔除）；s 的冷启动开销（§4.3）；codebuddy / codex 后端；交互式 TUI（实验用的是 `-p`）。

读法：
- **a / b / t 不可靠。** 同一个任务、同一个方案，有时出 19 字，有时出 1879 字。没压住的时候，终句的写法和 base 一样：先说「已交代、已关账、没改代码」，再把交代写一遍，经常是英文。这些规则都放在 user 层，压不过系统提示里的汇报模板。
- **s 不靠运气。** 9 次的终句全是「已交代 <id> done」，连格式都是照着规则里的例子写的。交代长度在 base 的同一区间（e2 依然 1457～1684 字），内容是挪到了 chat_reply 里，不是被省掉了。
- s 带来的节省是输出 token −35%、耗时 −26%。花费均值主要受 prompt cache 冷热影响，跨方案没有可比性，不要拿它下结论。
- sb 比 s 没有可测的提升，所以 b 只算可选。

### 3.3 c：Stop hook 拦截（未测，只分析）

Claude Code 的 Stop hook 能从 payload 拿到 `last_assistant_message`（前作 [final-reply-xml-vs-chat-reply.md](../archive/evolve/research/final-reply-xml-vs-chat-reply.md) R1 已经确认过），技术上可以在 daemon 里算出它和本轮 chat_reply 的包含度，再回 `decision:block`。但这样不划算：
- 终句**已经生成完了**，输出 token 和延迟已经花掉。block 之后还要再采样一轮，等于把整段上下文按缓存价再读一遍，只换来一句「好的」。这是为一个**已经发生**的浪费再付一次钱。
- 只有 `STOP_HOOK_BACKENDS`（claude / tclaude）支持。

所以 c 只做**指标**，不拦截，见 §4.4。

### 3.4 d：终句即交付（不推荐）

旧做法是这样的：daemon 从终句解析出 `.name RESULT:` 分段，再按 `settleFinal` / inputIds 覆盖去关账（`router.ts` + `message-events.ts`，`fd4715b8` 删除）。z 说的「多任务并行不好管」，具体难在四处：
1. **归属**：一轮常常同时被多条 duty 唤醒，来自不同 room、不同提问方，还会穿插中途补充。终句是一整段文本，哪句答哪条 duty，只能靠解析或猜。猜错了，就会把 A 的结论投进 B 的群。
2. **状态**：终句里写不出 progress / need / canceled 这样的中间态，而且只能在轮末发出。长活的「中途报 commit」做不到，要么憋到最后，要么被当成停滞。
3. **轮在哪里结束**：只有 claude 有可靠的 Stop hook。codebuddy / codex 上要靠 transcript 推断哪句是终句（`peers.ts` 里那一大段推断就是为此存在的），推断错了就是错投、漏投。
4. **复述的话会被当成交付**：模型在终句里引用、转述别人的话，也会被当成自己的交付。

**有没有折中？** 「本轮恰好被一条 duty 唤醒、轮内没调 chat_reply → 把终句当 done 收」看着安全，但还是有问题：
- 它要的不是「终句当交付」，而是「**漏调**了怎么办」。这件事 Stop hook 已经在同一轮里拦住了（前作实测 2/2 同轮自愈）。
- 它会让模型学到「不调也行」。到了恰好两条 duty 的轮，又会漏。
- 它和 s 正好相反：s 让终句变成一行，d 让终句变成交付，两者不能同时成立。

所以 d 不做。漏调这件事继续交给 Stop hook 加轮终提醒。

## 4. 推荐方案与改动点

### 4.1 s：系统提示追加一句（主方案）

规则文本只有一份，放在 `daemon/charter-blocks.ts`，新加一个常量。实测用的原文如下：

> In this session no human reads your terminal output: people only see what you send through the corps room tools (mcp__corps__chat_reply / chat_say). Your deliverable is the chat_reply text. After it, end the turn with ONE short line (<= 80 chars, e.g. `已交代 <id> done`) — do not summarize or restate the reply; the final message is reasoning, not a report.

上线时建议把首句改成「people read only the room, not your terminal」。`corps takeover` 之后、或者有人 attach 到 pane 时，终端确实有人看，但那一行状态对他们已经够用了。改了措辞，要按 §4.5 再测一次。

| 文件 | 改什么 |
|---|---|
| `daemon/charter-blocks.ts` | 新增 `FINAL_LINE_SYSTEM`，存上面那句。它是固定文本，不带名字和会话，所以 prompt cache 对所有 pane 都一样 |
| `daemon/spawn-tmux.ts` | 启动行组装时，只要 `backend.systemPromptFlag` 存在，就加 `--append-system-prompt <FINAL_LINE_SYSTEM>`。`charterArg` 保持返回 ""，宪章仍走首条注入，**不要**把宪章搬回系统提示（会有 +1.4s 冷启动） |
| `daemon/session/driver-headless.ts` | headless 的 `claude -p --input-format stream-json` 启动参数同样加上 |
| `shared/cli-backends.ts` | 不用改：claude 系和 codebuddy 都已经有 `systemPromptFlag: "--append-system-prompt"`；没有这个 flag 的后端自然不加 |
| codex（`spawn-tmux.ts` `commandFor` 里的 `developer_instructions`） | 把同一句拼进去 |
| 一次性 `--resume -p` 注入路径（`oneShotArgs`） | 同上 |
| `tests/charter-golden.test.ts` 等 | 宪章正文没变就不用动；新增一个断言：spawn 启动行里带 `FINAL_LINE_SYSTEM` |

生效范围：**只对新起的 pane 生效**。已经在跑的 pane 拿的是旧启动行，要等它下次 `--resume` 重生（sleep、legacy 回收、handoff）才会带上。不需要专门去回收 pane。

### 4.2 a：宪章 noRoute 改成正面定义（配套，几乎零成本）

`charter-blocks.ts` `noRoute` 改成实测 a 的那段文字：「终句只是 CLI 里的一行状态…交代完只写一行 `已交代 <id> <status>` + 下一步，不复述；反例…」。单独用它不可靠（3/6），但它让宪章和系统提示说同一件事，也覆盖了没有 `systemPromptFlag` 的后端。改完要同步 `tests/charter-golden.test.ts` 的金样。

### 4.3 冷启动开销（已测，可忽略）

交互 pane 冷启动从启动到 TUI 就绪 (`shift+tab` 提示出现)，在本机串行测了各 3 次：
- 不加：1.90 / 2.77 / 1.48s
- 加这一句 (401 字符)：3.11 / 2.07 / 2.15s

中位差 0.25s，在单次抖动 (1.2～3.1s) 之内。以前那 +1.4s 是整份宪章 (约 10KB) 带来的，和这一句无关。

### 4.4 c 的指标版：记终句长度，不拦截

| 文件 | 改什么 |
|---|---|
| `daemon/detail.ts` `recordTurnClose` | 一轮第一次收口时，按 §1.1 的口径算出终句字数和它对本轮交代的包含度，写进 stats 的 `t` 行（新字段 `fl` / `fc`）。数据来自 transcript，四个后端都能算，不用改 hook |
| `shared/stats.ts` | 聚合 `fl` 的对数直方图，再加一个「发言轮中终句 >80 字」的比例 |
| rolepage 统计视图 | 显示上面这个比例，s 上线前后对比用 |

`hooks/stop.sh` / `POST /room/stop-check` **不改**，不为终句内容做 block。

### 4.5 验收

- 上线前：用 §3.1 的实验台按最终措辞重跑 s。3 个任务 × 3 次重复，外加一个 lead 场景（派活后回 progress），要求 ≥8/9 次终句 ≤80 字，交代中位不低于 base 的 80%。内存紧的时候**只能串行**，一次一个 `claude -p`（这次就是被 earlyoom 杀掉的）。
- 上线后一周：用 §4.4 的指标看，发言轮里「终句 >80 字」的占比要从 91% 降到 ≤20%；同时 Stop hook 的拦截率不能上升，即 s 不会让漏交代变多。

## 5. 不做的事

- **b**（工具回包加 note）：sb 相对 s 没有可测的提升，反而每次 chat_reply 都多几十个 token。只有将来出现一个既不支持系统提示、也没有 developer_instructions 的后端时，才考虑它。
- **t**（注入尾巴）：1/9 次达标，是几种方案里最差的。尾巴离轮末太远，模型做完一长串工具调用之后已经不记得了。
- **d**：理由见 §3.4。

## 6. Claude Code 原有系统提示能不能裁？

z 问：能不能通过设置减少 Claude Code 自己的系统提示。本机 2.1.347，交互 pane，cwd 为本仓库，每种取法各起一个 pane 发一句 `hi`，从 transcript 读首次调用的 prompt 总量 (input + cache 读 + cache 写)，结果如下：

| 取法 | 交互 TUI 认不认 | 首次调用 prompt token |
|---|---|---|
| 原样 | — | 71782 / 71770 |
| `--append-system-prompt <FINAL_LINE_RULE>` | 认 | 70308 / 71903 |
| `--append-system-prompt x` (对照) | 认 | 68100 |
| `--system-prompt <一句话 + FINAL_LINE_RULE>` (全量替换) | 认 | 69195 |
| output style `keep-coding-instructions: false` (`--plugin-dir` 带 `output-styles/`，`--settings {"outputStyle":"flprobe:corps-member"}`) | 能起，没报错；没核实这个 style 是否真的生效 | 71319 |

读法：
- **同一配置单次就有 ±2k 抖动**：开局附带的上下文 (hook 输出、git 状态等) 每次不一样，所以一千左右的差都不能当信号。
- **系统提示正文本身只有 2～3k token**：全量替换成一句话，也只比原样少约 2.5k，和抖动同一量级。开局 7 万 token 的大头是：内建工具 schema、corps MCP 的 19 个工具、CLAUDE.md (本仓库这份很长)、记忆索引、skills 列表、SessionStart hook 的注入。这些不受 `--system-prompt` / output style 影响。
- **裁掉的代价**：`--system-prompt` 全量替换会连带去掉 Claude Code 对工具用法、安全、git 提交流程、计划工具、任务纪律等的说明，成员就是在写代码，这些都是它在用的能力。`keep-coding-instructions: false` 去掉的正好是「软件工程」那一节，同样是成员在用的。能省的上限约 2.5k token (占开局约 3.5%)，而且它在缓存里，按缓存读价计费，实际金额更小。

**结论：不做，也不做成可配。** 收益在噪声以内，代价是能力。真要压开局，应该去量、去压那 7 万里的大头，那是另一件事：CLAUDE.md 分层、skills 列表、MCP 工具描述的长度。

## 7. 落地记录（2027-01-01）

- **常量**：`daemon/charter-blocks.ts` `FINAL_LINE_RULE`，带两个 helper：`finalLineArgs(backend)` (有 `systemPromptFlag` 才加) 和 `withFinalLine(instructions)` (给 codex 用)。
- **启动路径**：
  - `spawn-tmux.ts` 的备用池 argv、`commandFor` (fresh `--session-id` / `--resume` 重生 / `--fork-session` 克隆)、无头驱动 argv
  - `session/cli/claude.ts` 的 `printResumePlan` (claude 系与 codebuddy 的 `-p --resume` 一次性注入)
  - codex：启动行的 `developer_instructions`，加上 `prepareCodexSession` 的 `developerInstructions` (`thread/start` 落盘，`exec resume` 无头注入沿用)
  - 不加的：perceptron 的一次性判决 (不发言、不挂 MCP)
  - claude-internal：沿用 `systemPromptFlag: "--append-system-prompt"`。这个旗标在宪章搬去首条注入之前，就是全部 claude 系 / codebuddy 交互 pane 的宪章通道；没有这个旗标的后端返回 `[]`，退化成只靠宪章 noRoute。本机没有 claude-internal / codebuddy / codex 二进制，这三个后端未实机测。
- **宪章**：`noRoute` 改成正面定义，6 份 golden 同步更新。
- **指标**：`shared/final-text.ts` `finalTextStat`，`detail.ts` `statsOnClose` 往 stats `t` 行写 `fl` / `fc`。只记不拦。
- **验收 (最终措辞，离线实验台，串行)**：e1 / e2 / h1 各 3 次，9/9 终句 ≤80 字，全是 19 字的 `已交代 <id> done`。交代中位 995 字 (base 1074)，输出 token 均值 1742 (base 2382)。
- **生效范围**：只对新起 / 重生的 pane 生效。在跑的 pane 等下次 `--resume` 重生时自然带上，不专门回收。
