# pi backend

> 裸路径 `daemon/x.ts` / `shared/x.ts` 都指 `src/<路径>`; 根文件 [CLAUDE.md](../../../CLAUDE.md) 的硬约束仍以根文件为准。

何时读: 改 `shared/pi.ts` / `shared/pi-approval.ts` / `cli/pi-extension.ts` / `daemon/session/cli/pi.ts` 前读。

## 形状

pi (`@earendil-works/pi-coding-agent`, 实测 1.12.0) 的会话是 `<PI_CODING_AGENT_DIR 缺省 ~/.pi/agent>/sessions/--<cwd 去开头分隔符, / \ : → ->--/<ISO 时间>_<sid>.jsonl`, 每行一个树节点 (`id` / `parentId`), 首行 `{"type":"session", id, cwd}` 是头。**文件名里的时间戳由 pi 起会话时现定, 事先推不出** —— 所以不预测转录路径, 会话身份只认扩展报的映射 (与 codex 同一条原则: 不编造 Claude 式路径)。

pi 没有 hook 配置、没有 `--mcp-config` / `--settings`, 但有扩展 (`-e <file>`, jiti 载入, 跑在 pi 自己的 node 里)。corps 起的每个 pi 进程都带 `-e dist/cli/pi-extension.js` (这个 dist 路径是 load-bearing 的), 扩展只在 `CORPS_MANAGED=1` 时生效, 不往 `~/.pi` 写任何东西:

- **会话身份 + 忙闲**: `session_start` (含 `/new` `/resume` `/fork`) 写 `<stateDir>/pi-panes/<pane 数字>.json` `{sessionId, jsonlPath, cwd, pane, startedAt, pid, busy}`, `agent_start` / `agent_settled` 翻 `busy`。适配器的 `sessionStartOnPane` 读它, `idleFromTranscript` 是硬信号 (只在映射的转录 = 绑定转录且 pid 还活着时作数)。spawn 的就绪判据是本次启动之后写的映射 (`startedAt ≥ t0`), 落地后 sid / 路径从映射取 —— fork 出的新 sid 也是这样拿到 (`forkClaim: "at-launch"`)。
- **审批**: `tool_call` → `POST /approve` (`shared/pi-approval.ts` 把内置工具改成 Claude 词汇, `path` → `file_path`, 让危险规则 / 窗口照用)。allow = 放行, 其余一律 `{ block: true, reason }`: pi 没有原生权限框, `ask` 没有「交回本地 CLI」这条路; daemon 断连按 60s 兜, 再不通就挡 (fail closed, 同 codex)。approval 关 / `corps use cli` = 放行 (pi 本来就不问)。corps 自己的 MCP / CLI 自调用免审 (`codexSelfCallBypass`)。
- **MCP**: 每个会话的第一轮开始前 (`before_agent_start`, 不是 `session_start`) 用 `pi.registerMcpServer` 注册 corps relay (`direct` 暴露, 不经 codemode; env 带 socket / home / `TMUX_PANE` / `PI_SESSION_ID`)。同名重注册即替换, 换会话时 relay 带新 sid 重连。不能在 `session_start` 注册: 那时 daemon 还没 attach 这个 pane, `tools/list` 认不出调用方 (`faceTargetOf`), 受限会话 (引导 / perceptron) 拿到的是默认工具面, pi 会一直缓存它 —— mac 实测引导成员因此看不到 `onboard_bind`。第一条注入一定晚于 attach。

## 启动 (daemon/spawn-tmux.ts)

新会话 `--session-id <uuid>` · 续接 `--session <原文件>` (按 sid 在 `sessions/*/` 里找 `*_<sid>.jsonl`, 找不到 = 不可重试的失败) · 分叉 `--fork <原文件>`; 终句规则走 `--append-system-prompt`, effort → `--thinking` (同名档位)。宪章照 Claude 走首条注入。不带 `--settings` / `--mcp-config` / `--plugin-dir`, `wrc.extraArgs` 里的 `--disallowedTools` 过滤掉 —— pi 遇到未知旗标直接退出。空白备用池、工作区预信任、`corps sync` 都不参与。

## 能力边界

- 原生 `/clear`: 没有 `nativeClear`, 会话层一律拒绝 (清完认不出结果的 `/clear` 是纯破坏)。扩展的映射其实能作证, 以后要做就从这里接。
- 运行中切模型 / effort: `liveModelSwitch: false` (pi 的 `/model` 选择器没有读屏驱动)。新会话照常可指定。
- 输入框: pi 的 TUI 没有被 `parseInputBox` 认出的布局, 注入靠转录证人确认 (`corps-session.ts` `submissionOf` 认 pi 的 user 行); 首条消息要等 pi 第一次落盘 (首个 assistant 消息写完), 在 15s 迟到窗口内。
- 进程识别: pi 把 `process.title` 设成 `pi`, `ps` 的 comm 就是它; 两个字母的名字在会话扫描里按整词认 (子串会认领 `spinner` / `api.ts` 一类进程)。
- 档位: `models.backends.pi` 缺省留空 (pi 用自己 settings.json 的 `defaultProvider` / `defaultModel`), 要点名就写 `provider/id[:thinking]`。
