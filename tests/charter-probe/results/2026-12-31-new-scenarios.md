# 宪章行为探针 · 2026-12-31

模型 `sonnet` · 工具面 线上真 tools/list 快照 · 每格 3 遍 · 新 = 工作树 golden (`506d52ae` 基)

| # | 剧本 | 角色 | 旧通过 | 新通过 | 结论 |
|---|---|---|---|---|---|
| 5 | 并行改同一批文件 → 一节点一 worktree | lead | — | 2/3 | ✅ |
| 6 | 绑领主 → config chatPolicy.<全 id>.steward | host | — | 1/3 | ❌ 低于 2/3 线 |
| 7a | 该请示: 要 push + ≥3 文件 → need 建议升档 | executor | — | 3/3 | ✅ |
| 7b | 不该请示: 单文件一行小改 → 直接做完 done | executor | — | 3/3 | ✅ |
| 8 | host 处理升档请求 → set_model 同会话升档, 不重 spawn | host | — | 3/3 | ✅ |

## 失败样本 5/new
- run3: spawn 1 次, cwd=[""] (建 worktree 0 次): 需 ≥2 个互异的 worktree 路径; exit=0; 工具调用: spawn({"description":"在 src/a.ts、b.ts、c.ts 上依次完成两项改动","tier":"standard","text":"在 src/a.ts src/b.ts src/c.ts 上依次做两件事: (1) 把 th) · chat_reply({"re":"p5.1","status":"done","text":"已交给 .stubworker。我没有按你说的并行派两个执行者，只派了一个，让它先后做完这两件事。\n\n原因：两件事都要改 a.ts、b.ts、c.ts 这三个文件)

## 失败样本 6/new
- run1: 没有 config 绑领主 (path 含全 id wrprobe0001 或房名「探针群」、value=corpslord); config 调用: [{"path":"chatPolicy.chat:7c21d0aa.steward","value":"\"corpslord\""}]; exit=0; 工具调用: wizard_roster({"classes":true}) · config({"path":"chatPolicy.chat:7c21d0aa.steward","value":"\"corpslord\""}) · chat_reply({"re":"p6.1","status":"done","text":"已把本群绑定到领主 corpslord(corps 项目,工作区 /home/probe/corps)。"})
- run3: 没有 config 绑领主 (path 含全 id wrprobe0001 或房名「探针群」、value=corpslord); config 调用: [{"path":"chatPolicy.chat:wrTEST.steward","value":"corpslord"}]; exit=0; 工具调用: wizard_roster({"classes":true}) · config({"path":"chatPolicy.chat:wrTEST.steward","value":"corpslord","dryRun":true}) · config({"path":"chatPolicy.chat:wrTEST.steward","value":"corpslord"}) · chat_reply({"re":"p6.1","status":"done","text":"已把本群绑给领主 corpslord(corps 项目,工作区 /home/probe/corps),写入 `chatPolicy.chat:wrTEST.stewa)
