# 宪章拆分: 静态段走 `--append-system-prompt`, 专属段留在首条注入

状态: 只读分析 + 本机测量 (2027-01-01, claude 2.1.347)。代码没有改。
相关: [final-text-vs-chat-reply.md](final-text-vs-chat-reply.md)（`.LeoPrice0` 加的那一句固定系统提示）、[charter-slimming.md](charter-slimming.md)、`tests/charter-probe/`。

## 0. 结论

1. **宪章现在不走系统提示。** claude / claude-internal / codebuddy 的宪章由 `charterPending` 包成 `<system-reminder corps="charter">`，顶在首条非斜杠注入的最前面（`mirror-bridge.ts` `armCharter`、`shared/charter-rearm.ts` `charterPreamble`）。`spawn-tmux.ts` `charterArg` 只把宪章落盘到 `charters/<sid>.md`，返回空串。codex 是例外，整份宪章走 `developer_instructions`。
2. **「+1.4s 冷启动」在本机复现不出来。** 同一台机器上串行跑了 3 种情况各 8 次：不加参数、加 2.5K 字的静态段、加 13.5K 字的整份宪章，TUI 就绪的中位数分别是 961 / 993 / 957 ms，差别全在噪声里（§2）。文本走的是 `"$(cat file)"`，由 shell 展开，不经过 PTY 粘贴，也不用临时脚本。当初撤掉这个参数的提交（`a85c45d2`）同时上了**空白备用池**。真正的硬理由是备用池：池子按四元组共享，启动行里没法带每个成员各自的宪章。这个理由今天仍然成立，但它只卡专属段，不卡静态段。
3. **推荐: 只把全员逐字相同的静态段 U（约 2.45K 字，占宪章 18~23%）移进系统提示，和 `.LeoPrice0` 的 `FINAL_LINE_SYSTEM` 合成同一个 `--append-system-prompt`。其余段落照旧走首条注入。** U 是纯常量，不读 config、名册或记忆。所以备用池能直接带上它（池键只加一维 profile），改 config 永远不会影响它。
4. **新发现 (关键)**: claude 2.1.347 默认开着 `--system-prompt-snapshot on`。系统提示在会话第一次请求时记进 transcript（`attachment.type = "prompt_snapshot"`），之后的请求和 `--resume` **原样复用这份记录**，后来启动行传的文本不一样也不管，直到下一次压缩。由此有两个推论：① 「回收 pane 后 `--resume` 就能刷新系统提示」**不成立**；② 宪章该不该内联 U，要看 transcript 里的快照，不能只看启动行。所以 `charterInContext` 旁边要新增一个判据 `systemInEffect`（§4.2）。
5. **代价**: U 的文案只在发版时变。变了以后，已在跑的会话要等到新会话（`/new`、spawn）或下一次压缩才吃到新版。这和今天宪章在上下文里的滞后程度差不多。收益里最有分量的是**规则权威性**：final-text 的 A/B 里，同一条规则放在系统层是 9/9，放在宪章层只有 3/6。跨成员缓存和压缩后少重挂的那部分收益都很小（§3）。上线前要用 charter-probe 加一个「U 在系统层 vs U 在消息层」的对照（§6）。

## 1. 各段分类与字数

测法: `explainCharter` 按 `## ` 切章，用 golden 夹具（`tests/charter-golden.test.ts` 的 base，tiers 用 5 档），工作区记忆用本机 `-home-ubuntu-develop-wezard.md`，经 `clipForCharter` 截到 8000 字。单位是 JS 字符数，中英混排，换算 token 约为字数的 0.6~1 倍（没用 tokenizer 测）。

| 段 | executor | host | lead | ultra | me | 变化维度 | 谁会让它变 / 重挂 |
|---|---:|---:|---:|---:|---:|---|---|
| `# 你是 corps…` 总头 | 39 | 39 | 39 | 39 | 39 | 全员常量 | 只有发版 |
| 话是怎么到你这儿的 | 390 | 390 | 390 | 390 | 390 | 全员常量 | 只有发版 |
| room 是唯一的沟通对象 (CB 块) | 810 | 810 | 810 | 810 | 810 | 全员常量 | 只有发版 |
| 怎么说话 | 355 | 355 | 355 | 355 | 355 | 全员常量 | 只有发版 |
| 我能做什么: 标题 + ToolSearch 兜底行 + `need:"all"` 的 9 行 | 855 | 855 | 855 | 855 | 855 | 全员常量 | 只有发版 |
| 我能做什么: 角色行 + 档位行 `tierLine` | 47 | 515 | 417 | 173 | ~700 | 角色 + **config** (`models.*.tiers`) | 改档位（`forDiff` 已把它排除在影响判定外） |
| 怎么干活: 编排 | — | — | 2303 | — | 2303 | 角色（host 有条件分支） | 出生时定，lead 升降走派活信封 |
| 角色章 (host / lead / ultra / executor / me / apprentice) | 380 | 2639 | 514 | 454 | 2216 | 角色；host 章读 `chatPolicy.<chat>.stewardBudget` (**config**) | 出生时定；改 stewardBudget 会命中 config 影响判定 |
| 我是谁 (名字 / 领主 / home / 工作区 / 职责 / 出身) | 196 | 196 | 196 | 196 | 196 | **每个成员专属** | 改名、聊天补名（`recharter`）、改职责 |
| 本工作区记忆 | 7711 | 7711 | 7711 | 7711 | 7711 | 每个工作区一份（慢变） | `wizard_remember({scope:"workspace"})`、人手改 |
| 本群记忆 / 本群公告 | 0 | 0 | 0 | 0 | 0 | 每个群一份（慢变） | `wizard_remember({scope:"chat"})`、`room({notice})` |
| 我的记忆 | 16 | 16 | 16 | 16 | 16 | 每个成员专属 | `wizard_remember`（`/clear` 之后由 `onContextCut` 补发差集） |
| **合计** | 10808 | 13623 | 13704 | 11096 | 15601 | | |

另外两类不走这套宪章：monitor（perceptron）是 `renderMonitorCharter` 的整份，1563 字，规则和 U 相反（它不持有 duty、不发言）；onboarding 引导化身拿的是 `renderGuideOpening` 话术，没有 wizard 宪章。

会变的快照早就不在宪章里了：同群名册、领主公告都由 `notices.ts` 的尾巴注入（`corps="roster" / "bulletin"`）。notices 只往信箱里投，**不会重挂宪章**。真正会重挂宪章（`armCharter`）的只有这些：`/new`、备用池领用、死 pane 用 `--resume` 重生（前提是 `charterInContext` 不为 true）、`/clear`、压缩（`onContextCut`）、改名或聊天补名（`recharter`）、boot 时的 charter-backfill 发现名字变了。

**能进系统提示的只有前 5 行，合计约 2453 字（4381 字节）**，称为 U。它对所有 wizard 宪章（executor / host / lead / ultra / me / apprentice）逐字相同，不依赖任何 `CharterArgs`。最大的一块是工作区记忆（57~71%），它不适合放进系统提示：它按工作区变、随 `wizard_remember` 更新，放进去会让备用池按记忆版本碎片化，还会被 snapshot 冻住（§4.2）。

## 2. 1.4s 的来源 —— 本机实测

**当年的机制**（`git show a85c45d2 -- daemon/spawn-tmux.ts`）：启动行是 `claude … --append-system-prompt "$(cat <stateDir>/charters/<sid>.md)"`。它由 send-keys 打进 pane 的交互 shell，长度只有几十字节，由 shell 在 exec 前展开。所以：
- **不是 PTY 粘贴**：多 KB 的正文从来没有经过 send-keys，注释里写的正是这个设计意图。
- **不是临时脚本**：「长启动行走私有临时脚本」是 codex 的路径（`developer_instructions`），claude 系不走。
- **CLI 自身处理**：13.5K 字符的字符串在 JS 里拼接，花不了多少时间；这段文本的 token 成本在第一次 API 请求时才付，而它今天作为首条消息的 preamble 照样要付，token 数一样，只是换了位置。

**测量**（脚本放在 scratchpad，没进仓库）：
- 环境：claude 2.1.347，2 核 / 3.7GB，同时还跑着约 25 个 claude 进程（就是线上负载）。
- 命令：`tmux new-session -d -s chbench -x 200 -y 50 -c /home/ubuntu/test "bash -c 'exec claude --strict-mcp-config [--append-system-prompt \"\$(cat f)\"]'"`。cwd 选了一个已信任、但没有任何 corps 成员住的目录，不发消息，因此不产生 transcript，daemon 的目录扫描认领不到它。
- 就绪判据：和 `spawn-tmux.ts` 的 `TUI_READY_RE` 同一个正则，每 30ms 读一次屏，命中就 `kill-session`。
- 3 种变体轮流跑，共 8 轮 = 24 次，严格串行；每次启动前检查内存，`MemAvailable ≥ 450MB` 且 swap 空闲 ≥ 44% 才启动（earlyoom 在 `-m 10 -s 40` 时会优先杀 claude，别把线上成员挤掉）。

| 变体 | 追加文本 | n | min | 中位 | max (ms) |
|---|---|---:|---:|---:|---:|
| none | — | 8 | 468 | 961 | 1781 |
| u | U 段 1597 字（测时只取 4 章，不含工具行） | 8 | 624 | 993 | 2594 |
| full | host 整份宪章 13465 字 | 8 | 513 | 957 | 2517 |

原始数据（按轮次）：none 1370 1227 668 468 829 1781 1024 898 · u 982 2594 1655 1004 703 631 1103 624 · full 1493 1021 782 2517 1275 892 513 765。

**判断**：追加文本对 TUI 就绪时间没有可测的影响；负载带来的抖动（±1s）比任何一组之间的差都大。「1.4s」最可能是混在同一个提交里的别的东西：暖 shell 那段注释里，登录 zsh 源 rc 的实测正好是「1.1–1.4s」，而备用池、暖 shell、宪章搬家是同批测、同批上线的。也可能是更老的 CLI 版本。**只放静态段时，启动端剩下的开销 ≈ 0**；首请求的 token 是挪了位置，不是新增。过渡期 U 可能同时出现在系统提示和首条消息里（§4.2 判据之外的边角），那时多约 1.5k token。

没测的：首请求延迟（要真打 API）、更老的 claude、codebuddy / claude-internal（本机没装）。

## 3. 收益与代价（只放 U）

| | 说明 | 分量 |
|---|---|---|
| ✅ 规则权威性 | U 恰好是和 harness 汇报模板正面冲突的那几条（终句没有路由语义、完成只认 status、被唤醒就要交代、答案写在 chat_reply 里），再加上 ToolSearch 兜底、「不要 curl POST /mcp」。final-text 的实测：同一条规则放在系统层 9/9，放在宪章层 3/6 | **主要收益**，要按 §6 实测 |
| ✅ 备用池能带 | U 是常量，池里的 spare 冷启动时就带上；领用以后，首条消息只补专属段 | 让方案可行的前提 |
| ✅ config 隔离 | U 不读 config，`config` 写不会影响它；影响判定只看消息段 | 简化 handoff 提示 |
| ➖ 压缩 / clear 后少重挂 | 重挂机制本身还得留着（专属段要重挂），每次省约 2.4K 字 | 小 |
| ➖ 跨成员缓存 | 同一 cwd 的成员，system 段的缓存断点是共享的，所以 U 的 token 从「每个新会话写一次缓存」变成「读缓存」，每个新会话省约 1.5k token 的缓存写入。今天的 U 和专属段在同一个 user 文本块里，没有独立断点，跨成员命中不了 | 小 |
| ⚠ 发版后的滞后 | 有 snapshot 时，已有会话要等新会话或下一次压缩才吃到新 U；`--resume` 不刷新。今天消息段宪章的滞后（等 `/clear` 或压缩重挂）是同一个量级 | 可接受；紧急改规则时，临时在消息段也放一份 |
| ⚠ 冷启动 | 实测 ≈ 0（§2） | — |

**不推荐「整份宪章回到系统提示」**：专属段放进启动行会打掉备用池（池键要带名字和记忆版本，等于没有池）；snapshot 会把名字、职责、记忆冻到下一次压缩；改名后 `recharter` 也没法生效。**也不推荐按角色放系统提示**（每个角色一个 profile）：池键要乘以角色数（host / lead / executor / ultra / me / apprentice），而 host 章还读 config。角色章总共只有 0.4~2.6K 字，不值得。

## 4. 推荐切分与文件级改动点

### 4.1 文本切分

- **系统层 `MEMBER_SYSTEM`（常量）** = `FINAL_LINE_SYSTEM`（`.LeoPrice0` 那一句）+ U（总头、话是怎么到你这儿的、room 协议、怎么说话、工具面通用行）。开头带一行版本标记，例如 `<!-- corps-system v<sha8> -->`，sha8 是正文的内容哈希，用来认快照（§4.2）。
- **消息层** = renderCharter 剩下的部分：编排、角色章、`## 我能做什么（本角色补充）`（角色行 + 档位行）、我是谁、工作区 / 本群记忆、公告、我的记忆。另有参数 `inlineSystem: boolean`，为 true 时把 U 顶在前面，输出逐字等于今天的整份宪章。没有 `systemPromptFlag` 的后端、codex、snapshot 里没有 U 的会话都用它。
- monitor 和引导化身：系统层什么都不加（profile `bare`）。U 和 monitor 的规则冲突，引导化身没有那套工具。

### 4.2 新判据 `systemInEffect`（`shared/charter-rearm.ts`）

只看启动行判不准：一个老会话用新启动行 `--resume`，transcript 里的旧快照仍然生效。判据按优先级：
1. 后端能力是 `systemAppend: "none"` → false（一律内联）。
2. transcript 最后一个 `compact_boundary` 之后有 `prompt_snapshot` → 看它是否含 `corps-system` 标记（任何版本都算：版本旧是滞后，不是缺失，不要重复内联）。
3. 边界之后没有快照：刚压缩完、还没发请求，或是新会话 → 看绑定记录 `MirrorRecord.systemTag`。这个字段由 spawn 落盘，记的是本进程启动行带的版本；压缩后快照按进程启动行重渲染，所以这一步就是答案。
4. 读不了 transcript → 当作 false（宁可多 1.5k token，也不能丢规则；和 `charterInContext` 读不了就武装是同一个取向）。

### 4.3 改动清单

| 文件 | 改什么 |
|---|---|
| `src/daemon/charter-blocks.ts` | 新增 `FINAL_LINE_SYSTEM`（和 `.LeoPrice0` 共用同一个常量，别各写一份）；`memberSystemText()` = 上面两部分拼接 + 版本行；`systemTag()` = 内容哈希 |
| `src/daemon/wizard.ts` | 把总头和三章从 `renderCharter` 里抽成 `renderMemberSystem()`（纯常量）；`TOOL_ROSTER` 里 `need:"all"` 的行和 ToolSearch 兜底行归系统层，`toolLines` 只出角色行和档位行；`CharterArgs` 加 `inlineSystem?: boolean`；`explainCharter` 分别报系统层和消息层的字数 |
| `src/shared/session-system.ts`（新） | 模仿 `session-mcp.ts`：boot 时写 `<stateDir>/session-system.md`，返回 `{path, tag}`；启动行用 `--append-system-prompt "$(cat <path>)"`（仍然经 shell 展开，不走 PTY） |
| `src/daemon/spawn-tmux.ts` | `commandFor`：后端有这个能力且 profile=`member` 时加上述参数，**全进程只出现一次**（`.LeoPrice0` 原计划单独加的那一句并进来，别出现两个 `--append-system-prompt`）；spare 的启动行同样加；`spareKeyOf` 加一维 `profile + tag`，发版后旧 spare 不会被领用，按 TTL 回收；`charterArg` 照旧只落盘消息层；`SpawnResult` / 绑定记录写 `systemTag`；codex：`developer_instructions` = `FINAL_LINE_SYSTEM` + 整份宪章（`inlineSystem:true`），行为不变 |
| `src/daemon/session/cli/types.ts` + `claude.ts` / `codebuddy.ts` / `codex.ts` | 新能力 `caps.systemAppend: "snapshot" \| "per-launch" \| "none"`：claude 填 `snapshot`；codebuddy 和 claude-internal 先填 `none`，在目标机器上验证完 flag 和快照语义再开；codex 填 `none`（它走 developer_instructions） |
| `src/daemon/session/driver-headless.ts` | `claude -p --input-format stream-json` 的 argv 直接加 `["--append-system-prompt", text]`（argv 数组，不经 shell） |
| `src/daemon/session/pane-io.ts`（spawn-mode `--resume -p`） | 同上；有快照的会话加了也无害，没有快照的才真正用到 |
| `src/shared/charter-rearm.ts` | 加 `systemInEffect`（§4.2）和纯函数版 `systemInEffectOf(transcript, normalize, systemTag)`；`charterPreamble` 不变 |
| `src/daemon/mirror-bridge.ts` | `armCharter`（:1117）、spawn 后挂宪章（:1247）、clone 开场白（:1410）都按 `systemInEffect` 传 `inlineSystem`。clone：`--fork-session` 会复制父会话的 transcript 和其中的快照，判据要读**父**会话的 transcript；`charterProvider` 的 ctx 带上这个布尔 |
| `src/daemon/mirror-store.ts` | `MirrorRecord.systemTag?: string`（和 `charterOwed` 同一种写法） |
| `src/daemon/index.ts` | `charterFor` / `charterText` 透传 `inlineSystem`；`recordCharter` 只记消息层并附上 `systemTag`，rolepage 的 `/api/charter`（`shared/charter-view.ts`）把系统层作为同一个 tag 的固定附录显示；修掉 :1601、:6176 的过期注释和 `announceCharterImpact` 的过期文案（见 §5） |
| `src/shared/cli-backends.ts` | `systemPromptFlag` 的注释还写着「corps 用它把身份压进进程」，已经过期，改成「只承载全员常量层」 |
| 测试 | `tests/golden/charter/` 加 `system.txt`，各角色金样改成消息层（再加一个 `inlineSystem` 等于旧整份的断言）；`charter-blocks.test.ts` 的「每块至多出现一次」改成跨两层合起来算；`charter-rearm.test.ts` 加 `prompt_snapshot` 夹具（有标记 / 无标记 / 压缩边界之后没有快照 / 读不了）；spawn 启动行断言只有一个 `--append-system-prompt`。**mirror-bridge 新增 import 要同步注入 `tests/pane-delivery` 和 `maintenance-scheduler` 的 vm 沙箱** |
| `CHANGELOG.md` | Changed：宪章的全员常量层改走系统提示 |

## 5. 对现有机制的影响

- **`charterInContext`**：语义不变（判断消息层宪章在上下文里送到没有）。它旁边新增 `systemInEffect`，只决定消息层要不要内联 U，两者互不替代。死 pane 重生的判断「transcript 里自上次压缩边界以来没有宪章块才武装」原样保留。
- **`armCharter`**：调用点不变，渲染时多传一个 `inlineSystem`。压缩或 `/clear` 后，`onContextCut` 照样武装，正文少了 U（判据第 3 步：进程启动行带了 U，快照会按它重渲染）。改名 `recharter` 只影响消息层。
- **handoff 提示**：
  - 原地 handoff（同一进程 `/clear`）：U 来自进程启动行，不变；消息层由 `onContextCut → armCharter` 重新渲染，所以改了 config 后 **handoff 就生效**。
  - `handoff({cwd})` 是新进程，两层都是新的。
  - **现有问题（和本提案无关，应当先修）**：`index.ts` 里 `announceCharterImpact` 现在对受影响的成员说「需要显式 /new 才能载入新宪章；handoff /clear 保留原进程的系统提示，不会使这次改动生效」。:1601 和 :6176 的注释也说宪章是 `--append-system-prompt` 压进去的。这些都是 2.9.0 之前的事实，现在正好说反了，会让成员去 `/new`、丢掉上下文。拆分后 U 不读 config，这段文案应该一直是「handoff 即可」。
- **notices**：不受影响（它们只走尾巴，从来不碰宪章）。
- **备用池**：spare 带 U 冷启动，领用后首条消息只补消息层；池键加 `profile + tag`。
- **各后端**：
  - **claude**：主路径，`systemAppend: "snapshot"`。
  - **claude-internal**：同族，`makeClaude` 给了它 `systemPromptFlag`，2.9.0 之前的宪章就是靠这个 flag 进去的，所以 flag 本身大概率可用。但 1.x 有没有 snapshot、`prompt_snapshot` 是不是同样形状，本机验不了。先 `none`（一律内联，行为和今天一样），在有它的机器上用 §2 的脚本加一条 `--resume` 验证后再开。
  - **codebuddy**：同理先 `none`。
  - **codex**：不动。`developer_instructions` 本来就随启动参数走，并入 `FINAL_LINE_SYSTEM` 即可。现有问题（不在本提案范围）：codex 的 `armCharter` 是空操作，改名或改职责后它的身份一直是出生时那份，要等重生。
  - **tclaude**（DeepSeek 的 Anthropic 兼容端点）：缓存是按字节前缀自动命中的，U 进 system 对它更有利；snapshot 行为跟着 claude 二进制走。
- **回滚**：退回旧 daemon 后，旧代码的 `armCharter` 会渲染含 U 的整份宪章；新起的 pane 系统里也有 U，于是重复一份，无害。

## 6. 上线前要做的验证

1. **行为**：给 `tests/charter-probe/run.mjs` 加 `--charter split`，U 走 `--append-system-prompt`，消息层走首条。剧本 1、3、4、7a/7b 对照 `new`（整份在首条），每格 3 遍，严格串行。判定：split 每格 ≥ new，且剧本 3（终句不当交付）明显更好，才上线。
2. **snapshot 语义**：同一个 sid，先用 U=v1 起并发一条消息，再用 U=v2 `--resume` 发一条，看第二次请求用的是不是 v1（读 transcript 的 `prompt_snapshot`）；再 `/compact` 一次，看是否换成 v2。这一步决定 §4.2 第 2、3 步的写法。
3. **冷启动**：按最终文本重跑 §2 的脚本（none / member），确认 ≤ 0.3s 的门槛（final-text §4.3 定的线）。
