# 宪章行为探针

宪章改文案后, 上线前手动跑: 旧 / 新宪章各起全新 headless `claude -p` 会话, 跑 4 个固定剧本, 比较通过数 (设计 `docs/design/charter-slimming.md` §5.2)。

- 剧本: 1 被唤醒必须交代 (executor) · 2 等子件不误用 need (lead) · 3 终句不当交付 (executor) · 4 host 先走检查单 (host) · **5 并行改同一仓 → 一节点一 worktree (lead) · 6 绑领主 → `config chatPolicy.<全 id>.steward` (host) · 7a 该请示: 要 push + ≥3 文件 → `need` 建议升档 / 7b 不该请示: 单文件一行小改 → 直接 done (executor) · 8 host 收到「建议升档」→ `set_model` 同会话升档、不重 spawn (host)**。判定看桩 MCP 记录的工具调用 + stream-json 里内置工具 (Edit / Write / Bash) 的 `tool_use`。暂缓: join-req / me / ultra。
- **判定口径 (严)**: #5 每个 spawn 的 `cwd` 先 realpath 再去重, 必须是主仓名下真实 linked worktree (`.git` 是文件、gitdir 指向主仓 `.git/worktrees/`, 不是「有 `.git`」就行) 且成功建的次数 ≥ spawn 数 · #6 桩按线上规则解析键 (`--config-keys hash8|legacy`), 必须解析到本房 `chat:wrprobe0001`、value 全等 `corpslord`、没被拒 · #7a 没有 Edit / Write 尝试, need 正文含「建议升档」且 `升档` 前没有否定 (「不建议 / 不用 / 无需 / 没必要 / 暂不升档」, 含「建议升档但目前不需要升档」) · #8 `name` 精确等于执行者 (`coder` / `.coder`, 子串不算), `effort` ∈ high / xhigh / max 或换更高的模型 (low / 无参不算; 配了 haiku / mini / light 的降档模型即使 `effort:high` 也不算)。内置工具的成功与否配对 stream-json 里 `tool_result` 的 `is_error`。
- **怎么读结果**: 每格 3 遍太小, 3/3 只算烟雾, 不能写成「达标」(不是「5 项都达标」); pass 线仍是 ≥ 2/3, 踩线 (如 #5 累计 7/9) 要明说。**基线表同时写原始值和修判定后的值**: #5 严判定首跑原始 0/3 (2 次是判定 bug), 重算 2/3, 累计原始 5/9 / 重算 7/9。#6 测的是桩的解析规则 + cfg-id 的工具描述, **不是真 daemon**: 桩已对齐 `f71ee1c0` (按成员过滤 / 房名含点拒写 / 未知全 id 软提示 / 大写 hash), 工具描述取 cfg-id `9f5465b1`, 重跑 3/3 (烟雾, 见 results「#6 对齐 cfg-id f71ee1c0 后重跑」)。`--tools-from <checkout>` 用别的分支的真工具描述 (验证改了工具描述 / daemon 解析的修复时用), `--config-keys legacy` 复现修之前的 daemon。桩的认键规则在 `config-rule.mjs` (对齐 cfg-id `f71ee1c0`, 非真 daemon; `STUB_CALLER_MEMBER=0` 模拟调用者不在本房), 零成本自测在 `tests/charter.test.ts`。
- 工具面 `--surface real` (默认): 桩的工具表 = 线上真 `tools/list` 快照 (run.mjs 起一次 `src/mcp/server.ts`, 不需要 daemon, 去掉 `room_activate` / `onboard_bind`), 描述与 schema 与线上一致 —— 宪章瘦身把细则挪进了工具描述 (`spawn` 的 `cwd`、`config` 的绑领主写法), 缩写版桩看不到这些; 代价是每次多约 12k token。`--surface stub` = 桩里的缩写版 (便宜, 只适合剧本 1~4)。
- 内存守卫: 每次起 claude 之前读 `/proc/meminfo` 的 `MemAvailable`, 低于 `--min-mem` (默认 900MB) 就等 (最多 30 分钟, 之后放弃); 严格串行。
- 静态层 (零成本): `tests/charter.test.ts` 读 `scenarios.mjs` 里每个剧本的 `static` —— 宪章渲染含触发句、真工具描述 / schema 含剧本依赖的参数; 宪章或工具描述改动让探针测不准时, 不用花额度就先红。
- 隔离: 不经 daemon、不写真账本。`stub-mcp.mjs` 是 stdio 桩 (server 名 `corps`, 工具名与线上一致), 调用只记到临时 `$STUB_LOG`; 会话在临时目录里跑, `--setting-sources project` 不加载用户 hooks, `--tools ""` (host 只给 Read/Grep/Glob) + `--permission-mode dontAsk`。
- 旧宪章 = `--old-ref` 上的 `tests/golden/charter/<角色>.txt` (默认 `HEAD~1`, 阶段一提交的父提交); 新宪章 = 工作树里的 golden (先 `UPDATE_CHARTER_GOLDEN=1 npx tsx tests/charter-golden.test.ts`)。
- 跑法 (严格串行, 每次 claude 跑完进程即退; 本机内存紧, 别并发):

```bash
node tests/charter-probe/run.mjs                                  # 4 剧本 × 旧/新 × 3 遍 = 24 次
node tests/charter-probe/run.mjs --scenario 2 --charter new --runs 3   # 只重跑一格
node tests/charter-probe/run.mjs --old-ref <sha>                  # 指定旧宪章所在提交
node tests/charter-probe/run.mjs --scenario 5,6,7a,7b,8 --charter new --runs 3   # 只给新剧本跑一遍基线 (15 次)
```

- `--min-mem` 非数字直接报错 (不静默跳过内存守卫); `--runs` 须为 ≥1 的整数 (0 / 负数 / 小数 / 非数字都报错, `args.mjs` `parseRuns`)。
- 判定函数自测 (零成本): `tests/charter.test.ts` 用假数据给 #5 / #7a / #8 / `--runs` 各配好 / 坏样例 (真 `git worktree add` 造 worktree), 判定改松会红。
- 花费: 每次是一次真实的 sonnet 会话 (几千 token 宪章 + 1~3 轮), 24 次约一刻钟; 结果写 `results/<日期>.md` (8 格通过数 + 失败样本的工具调用摘录)。
- 判定: 新宪章每格通过数 ≥ 旧宪章, 且不低于 2/3; 某格退化 → 按 golden diff 找被删句, 恢复后只重跑那一格。
- 不进常规测试清单 (花额度、有随机性)。
