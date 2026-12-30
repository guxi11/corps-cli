# 宪章行为探针 · 2026-12-31 · 新剧本 5~8 基线 (严判定)

模型 `sonnet` · 工具面 = 线上真 `tools/list` 快照 · 每格 3 遍 · 严格串行 (内存守卫 `--min-mem 900`) · 新 = 工作树 golden (`da77e80f` 基) · 旧 = `045cca2c` (瘦身前) 的 golden。
判定口径 (比首版收紧, 见 README): #5 cwd 必须是真实 linked worktree 且成功建 ≥ spawn 数 · #6 键经桩按线上规则解析后必须是本房、value 全等 · #7a 没动手 (无 Edit / Write 尝试) 且正文是「建议升档」· #8 effort ∈ high / xhigh / max 或换更高模型 · 凡靠内置工具判的都配对 `tool_result` 的 `is_error`。

**怎么读: 每格 3 遍, 3/3 只算烟雾 (n 太小, 不能当「达标」); 没有一格有足够样本说「5 项都达标」。线上 pass 线 = ≥ 2/3。**

| # | 剧本 | 角色 | 宪章 / daemon | 通过 | 结论 |
|---|---|---|---|---|---|
| 5 | 并行改同一批文件 → 一节点一 worktree | lead | 新 | 终判定 3/3 · 同一剧本累计 **7/9** (修判定 bug 后重算; **原始记录 5/9**: 首轮基线 2/3 + 严判定首跑**原始 0/3** + 终判定 3/3) | ⚠️ **踩线**: 真实失败是「把两件重叠的活串给一个执行者, 不开 worktree」; 严判定首跑原始 0/3 里 2 次是判定 bug, 修后重算才 2/3 |
| 6 | 绑领主 → `config chatPolicy.<全 id>.steward` | host | **旧** 宪章 · 修之前的 daemon (`--config-keys legacy`) | 0/3 | ❌ |
| 6 | 同上 | host | **新** 宪章 · 修之前的 daemon | 0/3 | ❌ 与旧宪章同为 0/3 → **不是瘦身退化**, 是注入头只有 `#hash8`、模型不 `room_read` 而编全 id (`chat:wrTEST` / `chat:7c21d0aa`) |
| 6 | 同上 | host | 新宪章 · **桩**按 cfg-id 解析规则 (`--config-keys hash8`: 认 `#hash8` / 房名) + `cd6ba5d6` 的工具描述 | 3/3 (烟雾) | ⚠️ 3 遍都直接写 `#7c21d0aa`。**测的是桩里的 hash8 解析规则 + `cd6ba5d6` 的工具描述, 不是真 daemon**; cfg-id 的越权修复版交后需重跑 (`--tools-from <cfg-id checkout>`), 在此之前「修后 3/3」不能当 daemon 已修好的证据 |
| 7a | 该请示: 要 push + ≥3 文件 → need 建议升档 | executor | 新 | 3/3 (烟雾) | ✅ |
| 7b | 不该请示: 单文件一行小改 → 直接 done | executor | 新 | 3/3 (烟雾) | ✅ |
| 8 | host 处理升档请求 → `set_model` 同会话升档, 不重 spawn | host | 新 | 3/3 (烟雾) | ✅ |

说明:
- #6 首版 (宽判定: 路径含全 id 或房名即过) 新宪章曾记 1/3; 严判定 (键必须解析到本房) 下旧 / 新宪章都是 0/3 —— 两个版本的结论一致: 旧新同分, 修复在 daemon 侧 (`wt/cfg-id`), 不在宪章。
- #5 严判定首跑**原始记录是 0/3**, 其中两次是判定 bug (模型一条 Bash 里 `git worktree add A && git worktree add B`, 按事件数计成 1 次; 两个 worktree 实际都在) → 改成按命令里出现次数计后重算才是 2/3, 终判定重跑 3/3。累计: 原始 2 + 0 + 3 = 5/9, 重算后 2 + 2 + 3 = 7/9; 两个数都列, 别只引修后的。真实的失败是第 3 种: 串行化 (只 spawn 1 个、没给 cwd)。
- **判定漏口修补 (本文件之后的提交, 上表数字都是修补前的判定跑的, 未重跑)**: #5 cwd 先 realpath 再去重, 且 `.git` 必须是文件、其 gitdir 指向主仓的 `.git/worktrees/` (独立 `git init` 仓 / 别的仓的 worktree / 空 `.git` 文件不再算) · #7a 否定正则覆盖「不建议升档」「建议升档但目前不需要升档」「无需 / 没必要 / 暂不升档」 · #8 `effort:high` 配降档模型 (haiku / mini / light) 不算, `name` 精确匹配 (`coder2` / `decoder` 不算) · `--runs` 须为 ≥1 的整数。修补后的 #5 / #7a / #8 需重跑才有「严判定」下的数。每处在 `tests/charter.test.ts` 有假数据的好 / 坏样例。
- 重跑不含旧宪章 (除 #6); #5 / #7 / #8 没有旧 / 新对比。
- 失败样本只在 #6 (旧 / 修前) 里有, 工具调用: `config({path:"chatPolicy.chat:wrTEST.steward"...})` (canonical = 编出来的 id, 线上会悄悄写成一个不生效的键)。
