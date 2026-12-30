# 宪章行为探针

宪章改文案后, 上线前手动跑: 旧 / 新宪章各起全新 headless `claude -p` 会话, 跑 4 个固定剧本, 比较通过数 (设计 `docs/design/charter-slimming.md` §5.2)。

- 剧本: 1 被唤醒必须交代 (executor) · 2 等子件不误用 need (lead) · 3 终句不当交付 (executor) · 4 host 先走检查单 (host)。判定只看桩 MCP 记录的工具调用。
- 隔离: 不经 daemon、不写真账本。`stub-mcp.mjs` 是 stdio 桩 (server 名 `corps`, 工具名与线上一致), 调用只记到临时 `$STUB_LOG`; 会话在临时目录里跑, `--setting-sources project` 不加载用户 hooks, `--tools ""` (host 只给 Read/Grep/Glob) + `--permission-mode dontAsk`。
- 旧宪章 = `--old-ref` 上的 `tests/golden/charter/<角色>.txt` (默认 `HEAD~1`, 阶段一提交的父提交); 新宪章 = 工作树里的 golden (先 `UPDATE_CHARTER_GOLDEN=1 npx tsx tests/charter-golden.test.ts`)。
- 跑法 (严格串行, 每次 claude 跑完进程即退; 本机内存紧, 别并发):

```bash
node tests/charter-probe/run.mjs                                  # 4 剧本 × 旧/新 × 3 遍 = 24 次
node tests/charter-probe/run.mjs --scenario 2 --charter new --runs 3   # 只重跑一格
node tests/charter-probe/run.mjs --old-ref <sha>                  # 指定旧宪章所在提交
```

- 花费: 每次是一次真实的 sonnet 会话 (几千 token 宪章 + 1~3 轮), 24 次约一刻钟; 结果写 `results/<日期>.md` (8 格通过数 + 失败样本的工具调用摘录)。
- 判定: 新宪章每格通过数 ≥ 旧宪章, 且不低于 2/3; 某格退化 → 按 golden diff 找被删句, 恢复后只重跑那一格。
- 不进常规测试清单 (花额度、有随机性)。
