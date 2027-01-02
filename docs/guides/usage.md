# 使用指南

> 从 README 拆出的详细说明：镜像、定时任务、配置、文件、外部 agent、多 CLI、运行与部署、命令速查、常见问题。

## 群聊与 CLI 双向镜像

**你得到**：群里说的话就像你在 CLI 里亲手敲的；切回终端，一切都在原地。

```
飞书 / Slack                      daemon                           tmux 里的 Agent CLI
 你: 改成异步的  ──────────►  记进 room 账本  ──paste-buffer──►  输入框里出现这一句, 回车
                                                                  │ 干活: 读文件 / 改代码 / 跑命令
 群里出现成员的话  ◄──────  room 工具写账本、镜像进群  ◄───────┤ 调 chat_reply / chat_say
 审批卡 / 提问卡        ◄──────  PreToolUse hook 长轮询  ◄─────────┘ 要跑 Bash / Edit 了
```

- **IM → CLI**：消息由守护进程 `tmux paste-buffer` 进 CLI 的输入框——这是唯一能让群里的消息出现在你本机窗口里的通路。图片随消息一起贴进去；尾巴上那段 `<system-reminder>` 是守护进程顺手捎给成员的群况（谁在、忙不忙），不占一轮对话。
- **CLI → IM**：成员在群里说话只通过 room 工具；你一发消息，群里先挂一个「处理中」气泡，第一条回复把它覆盖。每一轮的工具调用与思考过程记进 [chat](rolepage.md)，不刷群。审批卡、投票卡和 `[mirror]` 通知由守护进程直接推。
- **随时接管**：`tmux ls` 找到会话、`tmux attach -t <会话名>` 回到那个 pane 接着干（会话名 = `wrc.tmuxPrefix` + `-<短 id>`）。所有成员住在同一个 tmux session 的不同窗口里。
- **重启即续**：电脑重启 / tmux 关了 / daemon 崩了都不掉档：下一条消息自动 `--resume` 把会话拉起来，欠着的话与交代按游标接着投。

---

## 定时任务与跨群通知

**你得到**：到点自己干，没事不吵你。

到点把一句话说给成员听，它就真的去干活，结果照常发回群里。任务常驻后台，CLI 重启、`/clear`、会话结束都不受影响。

| 对它说 | 效果 |
| --- | --- |
| 每个工作日晚上 9:30 跑一遍回归 | 排一个定时任务，到点新起一个成员去干，干完收掉 |
| 每天早上 8 点在 .daily 里继续整理日报 | 到点把这句话发给已有的 `.daily`；它正忙就等这一轮结束再说（最多 30 分钟，仍忙才另起一个） |
| 每小时看一眼 CI，挂了再告诉我 | 「有事才说」：到点不预告、私下跑，没事只回一行 `QUIET`，群里什么也不出现 |
| 我设了什么定时 | 列出任务、时间和下次触发时刻 |
| 取消那个定时 | 删掉任务 |

认得的说法：`每天 8:00`、`每个工作日晚上9:30`、`每周三下午3点`、`每隔两小时`、`每 30 分钟`、`20 分钟后`、`明早 9 点`、`白天每小时`。每个成员排的任务列在它 chat 页的「日程」里。

**任务就是一个文件**：`~/.corps/tasks/<id>.task.mjs`，导出 `when`（何时）/ `gate`（放枪前的检查，可以跑命令，返回 `false` 这一轮就不放，既不花一个 pane 也不出气泡）/ `prompt` / `target`、`fresh` / `quiet`。成员直接编辑它，存盘即生效；gate 在带超时的子进程里跑，卡死不会拖住别的日程。原理见[技术说明](../design/architecture.md#定时任务)。

**跨群通知**：让成员把一段话贴进另一个群给人看，比如一个长活在 `build` 群跑完，把「🔴 回归挂了 3 例」送到 `ops` 群（`notify`）。

---

## 说人话改配置

**你得到**：不用打开 `config.jsonc`。

| 对它说 | 效果 |
| --- | --- |
| 现在模型档位是怎么配的 | 逐层列出这一节的每一项：类型、当前值、默认值、说明，标出哪些要人确认、哪些要 reload；`models` 下附各档本周 / 今日用量 |
| 把这个群的领主换成 .docs | 改 `chatPolicy.<群>.steward`，即时生效 |
| hard 档换成 opus·max | 先预演给你看改前改后的 diff，再落盘，注释原样保留 |
| 只审危险操作 | 改 `approval.mode`——这类**放权**改动由守护进程推一张确认卡，你点了才写 |

- 改动经 zod 整份校验才落盘；热生效的项写完即生效，其余提示 `corps reload`。
- **放权项**（`approval.*`、`wrc.allowFrom`、CLI 后端与启动参数、监听地址、`weixin.enabled`、`external` 等）一律推卡确认，`skip_all` 也压不过；`bot.*` 与 secrets 里的字段读写都不行。
- 改动若影响到成员的宪章（比如领主绑定、手闸次数），受影响的成员会在下一条消息里收到「交接一下才按新规矩办」的提醒。

---

## 图片与文件

- **收**：在 IM 里发给机器人的图片随消息贴进 CLI 输入框；文件、视频解密后落进 `wrc.mirror.inboxDir`（默认 `~/.corps/inbox`，超 7 天自动清理），以一行 `[文件: <路径> (<大小>)]` 交给 Agent；语音由平台给转写文字（企业微信）。
- **发**：对 Agent 说「把截图发给我」，它调 `chat_say({file, text?, room?})`（类型按扩展名定），默认发到本轮所在的聊天。飞书侧上限：图片 ≤10MB、文件 ≤30MB；企业微信侧上限：图片 png / jpg / gif ≤10MB、视频 mp4 ≤10MB、语音 amr ≤2MB、其余文件 ≤20MB；超限直接报错并给出改法。

---

## 外部 agent 接入

**你得到**：本机之外的 agent 也能向你的某个成员提问、取回答案，但碰不到你的机器。

外部 agent 只用本机 CLI `corps ext` 经 daemon 的 unix socket 说话：

```bash
corps ext --as foo ask --wait 60 "帮我看下这个报错…"   # 首次连接: 自动登记 + 发一条请求, 不需要人点卡; --re <id> 续问
corps ext enroll --as foo                   # 只登记不发请求 (幂等, 平时用不到)
corps ext wait <req> · inbox · ack <req…> · cancel <req>
corps ext status · rotate <名字>              # 诊断 / 换口令 (需要 daemon 口令)
```

`corps start` 之后外部 agent 就能连：首次连接（带 `--as <名字>`）CLI 自动登记——凭本机的 daemon 口令，不推卡、不需要人点。登记时 daemon 自建一个专属的**接待成员**（`ext-<名>`），外部请求只在它名下开 duty，再由它自己 `chat_ask` / `spawn` 派出去；每个调用方的请求落进它自己的一间 room，接待成员和这间 room 在 chat 上可见。接待成员被收紧：除 corps 自家工具外的每个调用都单次发审批卡；改配置、绑 room、排日程、停别的成员等一律拒绝；交还给外部的答案会抹掉口令、密钥形态的字符串；每个调用方有每分钟 / 每天 / 同时未结的额度（缺省 10 / 50 / 5）。配置在 `external.*`（缺省开；在 `principals` 里手写某个调用方 `enabled: false` 即停用它）。设计与安全模型见[技术说明](../design/architecture.md#外部-agent-接入corps-ext)。

---

## 多 CLI 后端

支持 `claude` / `claude-internal` / `tclaude` / `codebuddy` / `codex`。daemon 可同时读取不同后端的现有会话；新 pane 的 CLI 统一由 `wrc.defaultCli` 决定（缺省 `claude`），`/new [model] [第一句]` 可选择模型并开始新会话。各后端读自己的 `models.backends.<backend>.tiers`；原生 clone 按父会话实际后端处理 fork。

**按档位换后端（可选，缺省不启用）**：档位可带 `route: {cli, model, effort?}`，让这一档的**白板成员**（不带 `from` 的 `spawn`）改用另一个 CLI 后端起，`wrc.defaultCli` 不变；不写 = 行为不变。本档自己的 `model` / `effort` 仍是默认后端的原生值，领主 / monitor（`models.router` 的档位）、带上下文的 clone（fork 必须同后端）、已在跑的 pane 和其余档位都不受影响。例如让 light 档的白板成员走 tclaude 接 DeepSeek（`scripts/tclaude-deepseek.sh` 装成 `~/.local/bin/tclaude`，密钥只读 `DEEPSEEK_API_KEY` 或 `secrets.json` 的 `deepseek.apiKey`，不进仓库）：

```jsonc
"models": { "backends": { "claude": { "tiers": {
  "light": { "model": "sonnet", "effort": "medium",
             "route": { "cli": "tclaude", "model": "deepseek-flash[1m]" } }
} } } }
```

密钥走环境变量 `DEEPSEEK_API_KEY`: pane 继承的是 tmux server 的环境而不是 daemon 的 shell。systemd 部署把它放进 0600 的 `~/.corps/deepseek.env`，用 drop-in `corps.service.d/deepseek.conf` 的 `EnvironmentFile=-%h/.corps/deepseek.env` 注入 daemon（`daemon-reload` + `corps reload`；之后由 daemon 新起的 tmux server 继承）；已在跑的 tmux server 要另用 `source-file` 执行一行 `set-environment -g DEEPSEEK_API_KEY …`（值不要写进命令行参数）。注意: 这样所有 pane 里的成员（含它们的 Bash 工具）都读得到这个变量。

热生效，撤掉 `route` 即回退。看是否生效: 成员的 `wizard_whoami` / 名册里的模型是 `deepseek-flash[1m]`，转录落在 `~/.tclaude/projects/`；失败信号是首轮报「issue with the selected model」、pane 停在 onboarding、或退出码 78（没密钥）。

未实测：DeepSeek 端点对多文件改动 / 长链工具调用的稳定性；路由成员之后 `/new` 会回到默认后端。

**Codex**：安装 Codex CLI，先在终端完成 `codex login` 和工作目录信任确认，再设置 `~/.corps/config.jsonc`：

```jsonc
{
  "wrc": {
    "defaultCli": "codex",
    "cliBackends": { "codex": { "disableSandbox": false } }
  }
}
```

执行 `corps reload` 后，`/new` 起的就是 Codex。会话从 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` 发现（支持 `CODEX_HOME`）；新会话由 Codex 自带的临时 `app-server` 创建 / 恢复 / 克隆，不发初始化消息、不产生模型请求，随后立即开 tmux pane 跑 `codex resume <id>`。镜像支持用户消息、助手回复、工具调用与结果、公开的思考摘要。corps 启动的 Codex 会话自动带上 corps MCP 与宪章（`developer_instructions`），不写全局 TOML；Codex 的缺省档位模型留空交给 CLI，effort 是 low / medium / medium / high / xhigh。

**Codex 审批**：`PreToolUse` 走 corps 的审批策略，`PermissionRequest`（沙箱 / 网络权限请求）转成单独的确认卡，不沿用普通工具的窗口或跳过开关，`denyRules` 仍生效。daemon / 机器人断线或超时后，普通工具请求被拒绝，沙箱权限请求回到 Codex 自己的本地审批界面；Codex 的交互提问仍需在终端处理。

手工启动 Codex 时，在配置里加同步目标并执行 `corps sync`：

```jsonc
"sync": { "targets": [ { "kind": "codex", "settingsPath": "~/.codex/hooks.json", "scope": "user" } ] }
```

（用 `CODEX_HOME` 时改成该目录的 `hooks.json`。）`sync` 只写 corps 自己的那几条 hook 与 `config.toml` 里的精确信任哈希，保留第三方 hook；`corps unsync` 移除。运行中的模型 / 推理强度切换请用 Codex 终端的 `/model`。CLI 参数参考 [OpenAI 官方文档](https://developers.openai.com/codex/cli/reference)，审批协议参考 [Codex hooks](https://learn.chatgpt.com/docs/hooks)。

---

## 多台机器接入（节点）

一个 bot 的 daemon 当**中枢**，别的机器（你自己的 mac、同事的电脑）当**节点**：节点上的成员坐进中枢的群，和中枢本机的成员一样被点名、说话、交代；审批卡仍推给节点的主人本人。谁签发入网码，节点就归谁（主人）。不需要 tailnet / VPN / 域名 / 证书：链路在应用层加密（握手派生会话密钥、逐帧 AES-GCM、入网码里带中枢公钥指纹），承载走明文 http / ws 也安全。设计见 [多部署协作](../design/multi-deploy-cochannel.md) §8.10 与附录 A.5。

**公网接入**（中枢主人做一次）：

1. 中枢机器上起 svr（`corps svr`，或 `scripts/install.sh svr` 装成服务），在云安全组 / 防火墙里放通 svr 端口（缺省 `17891`）。
2. 打开对外开关：对中枢的管家说「把 `svr.nodeLink.public` 打开」（或改配置 `svr.nodeLink.public: true`；热生效，不用重启 svr）。缺省关着时只收本机。想收窄来源可另填 `svr.nodeLink.allowFrom`（CIDR，可选加固）。
3. 让中枢知道自己的对外地址：`daemon.detailPublicBase`（没有就用 `daemon.detailRemoteBase`）写 svr 的对外根 URL，如 `http://<公网 IP>:17891`，入网回执里的命令才会带对地址。

**每个要接入的人**：

1. 在 bot **单聊**里发 `/attach`，拿到一行命令（码 10 分钟内有效、只能用一次，群里不发）：`corps attach http://<中枢地址>:17891 XXXXX-XXXXX.<指纹>`。
2. 在自己的机器上装好 corps、跑起 daemon，原样执行这行命令。看到「已接入 …」「链路已连通」就好了。
3. 之后在中枢的群里点名自己节点上的成员（`.foo`）它就自动入座（节点开关 `daemon.nodeLink.autoSeat`，缺省开）；也可以在节点上 `corps seat <成员> <room>`。

- **撤销**：中枢上 `corps node ls` / `corps node revoke <节点>`；节点上 `corps detach`（链路通着时顺带通知中枢）。撤销即时生效，节点上的远端成员离座、名下的事项落 canceled。
- **状态**：节点 `corps status` 的 `nodeLink`（`state` / `linkV` / `hubKeyPinned` / `lastError`）；中枢 `corps status` 的 `nodes`。
- **指纹对不上**（`corps attach` 报「指纹不符」）：说明你拨到的不是签发这个码的中枢（地址写错，或路上有人冒充），别绕过。码里没有指纹的老回执对非本机中枢会被拒，确认风险后才加 `--tofu`。
- **经 frp / ssh -R 之类的 TCP 隧道对外**：svr 会把这类连接看成本机，务必打开 `public`（开着时不收任何明文链路）。

---

## 运行与部署

- **三个进程**：常驻 **daemon**（唯一持有各 IM 的长连接；macOS launchd / Linux `systemd --user`）、**hook**（`pre-tool-use.sh`，每次工具调用阻塞式长轮询）、每个 pane 一个小的 **MCP relay**（只用 node 内建模块，几 MB）。hook 与 MCP 都是**按会话注入**的，全机的 CLI settings 里不留 corps 任何东西；`corps sync` 只负责清理老版本写下的注册（codex 目标例外）。
- **控制面是 unix socket**（缺省 `<stateDir>/run/daemon.sock`，目录 0700、socket 0600）：别的用户连不上，daemon 重启的空隙里也没有可被抢占的端口。**浏览器视图口**（`daemon.host` / `daemon.port`，缺省 `127.0.0.1:17890`）只读、只挂 chat 与详情页；被占就从 `port` 起逐个 +1，实际端口写进 `<stateDir>/run/ports.json`，链接以它为准；`daemon.port: 0` 关掉视图口。详见[技术说明](../design/architecture.md#控制面unix-socket-与浏览器视图口)。
- **独立 svr（可选）**：`corps svr` 起一个只读的详情 / chat 服务（svr 上不能说话；要在 web 里说话请用 daemon 自己的视图口，见 [chat](rolepage.md#在-web-里说话)），部署在大家都够得着的机器上，daemon 用 `daemon.detailRemoteBase` 把记录推过去。同一台机器上的多个 daemon 可以共用一个 svr，票据只看自己那个 daemon 的记录。
- **小内存机的护栏**：空闲超过 `wrc.mirror.idleReapMin`（60 分钟）的 pane 自动收起（保留绑定，下一条消息 `--resume`）；名下没有任何未办结事项的成员（只在等别人交代，或什么事都没有）更短：空闲超过 `wrc.mirror.idleReapWaitingMin`（5 分钟，`0` 关闭，热生效）就收，有定时任务、挂着审批、有人正看着或正忙的都不收；活 pane 超过 `wrc.mirror.maxPanes`（20）从最久没动的收；Linux 上新建成员前看一眼可用内存（`wrc.memoryGuard`），不够就明说，不把整机推进抖动。**失控重生的熔断**（`wrc.spawnGuard`）：CLI 起不来 / 一起来就退时，同一个成员在 `windowMin`（10 分钟）内重生满 `maxRespawns`（4）次就暂停，群里提示一次，窗口滑出后自动恢复（`/new` 重新计数）；旧 pane 只剩 shell 壳时随重生收掉；tmux 全机 pane 到 `hardMaxPanes`（120）不再新建；都设 `0` 即不设防。详见[技术说明](../design/architecture.md#pane-护栏小内存机与失控的重生循环)。**备用池**（`wrc.sparePool`）提前冷启动好空白 CLI，新会话直接领用，省掉 2~3 秒的冷启动。
- **fd 与重启**：launchd plist 必须带 `SoftResourceLimits.NumberOfFiles`（模板已设 65536）；Linux 上 `loginctl enable-linger <用户>` 保证 ssh 断开后 daemon 不被停掉（`scripts/install.sh` 会检查）。

---

## 命令速查

**IM 里**（发 `/help` 拉完整表）：

```
/new · /clear · /stop · /n · /kill    会话控制（/kill 连 pane 一起收掉）
/sessions [emoji|id]                  列出 / 切换 live 会话
[.name] /new [model] [第一句]         重开 / 挑模型 / 叫出新成员
/model                                只读看当前模型 / effort（换模型让成员用 set_model）
/reveal                               把终端的 tmux 窗口切到本会话
/peers · /wizards                     本聊天的成员：名字、职责、忙闲、家谱
/notice [文字|clear]                  本群公告（≤500 字，群里成员都知道）
/wx · /wx bind|code|unbind            微信 ClawBot：状态 / 扫码绑定 / 解绑（审批人）
/id · /pwd · /usage · /cost           信息查询（免授权）
/audit [名字]                         本会话 token / 成本明细（含 subagent）
/cfgsync [apply]                      预演 / 执行跨 CLI 项目配置同步
/use [cli|wecom]                      审批交给本地 CLI 弹框 / 交回 IM 卡片（无参 = 看当前）
/help · /h                            全部命令
.me …                                 你的个人克隆（只进你和它的私有对话）
```

**本机 shell**：

```bash
corps init                # 交互式初始化
corps status              # daemon 健康、控制面 socket、各端点（企微 / 飞书 / Slack / 微信，含命名账号）连接状态（摘要在 stderr，stdout 仍是 JSON）
corps reconnect           # 重建 IM 连接，保留运行中的会话与审批
corps logs -f             # 实时日志
corps reload              # 重启 daemon（改了配置后用）；start / stop / restart 同理
corps send <chat> <text>  # 主动推消息
corps pending             # 未处理的审批
corps use [cli|wecom]     # 审批交给本地 CLI / 交回 IM（无参 = 看当前）
corps wx [list|bind|unbind]   # 微信 ClawBot：终端扫码绑定 / 查看 / 解绑
corps ext <enroll|ask|wait|inbox|ack|cancel|status|rotate>   # 外部 agent 接入
corps skills [list|install|remove|pin|unpin|update]           # 内置 skill 的落地状态
corps audit               # 当前会话 token / 成本明细（含 subagent）
corps audit errors [--since 7d] [--member <名字>] [--self] [--all] [--json]   # tool call 错误审计：按 corps 相关类型汇总次数 / 出处 / 样例
corps svr                 # 起独立的详情 / chat 服务（只读）；也是节点链路的入口
corps attach <中枢> <码>.<指纹>   # （节点）接入中枢；corps seat / detach 见「多台机器接入」
corps node [ls|revoke <节点>]     # （中枢）已登记的节点 / 撤销
corps config-path         # 当前使用的配置文件
corps sync / unsync       # 清掉老版本写进全机的 hook / MCP / env（现在都按会话注入）；codex 目标会写 / 移除它的 hook
corps update              # 升级：npm 装新版 + 重指 daemon + 清理旧注册
corps uninstall [--purge] # 完整卸载（先于 npm uninstall）；--purge 连 ~/.corps 一起删
corps version
```

> ⬆️ **升级**：`corps update`。升级前就在跑的会话要 respawn 才会带上按会话注入的 hook 与 MCP——空闲的会被 daemon 自动回收，下一句话 `--resume` 重起。
>
> ⚠️ **卸载顺序**：先 `corps uninstall` 再 `npm uninstall -g corps-cli`。否则 launchd / systemd 会一直尝试拉起已删除的二进制。`~/.corps/` 下的 config / secrets 默认不会被清，二次安装可无缝复用。

---

## 常见问题

**Q: hook 不触发？**
审批 hook 与 corps MCP 都是按会话注入的：看那个 CLI 进程的启动行有没有 `--settings …/session-hooks.json` / `--mcp-config …/session-mcp-sock.json`（`ps -o command= -p <pid>`）。没有（或还是 `session-mcp.json` / `session-mcp-http.json`）就是升级前起的老 pane，空闲时 daemon 会自动回收、下一句话 `--resume` 重起；全机 settings 里本来就不该有 corps。

**Q: 卡片点了没反应？**
卡片就地刷新有时间窗口（企业微信 5 秒），超时不刷新是正常的，决策本身仍然生效。

**Q: 明明开了审批，为什么很少收到卡？**
缺省 `approval.mode` 是 `danger`，只有危险操作才发卡。要每次都问：对 AI 说「每次调用都要我确认」，或把 `approval.mode` 设为 `all`。

**Q: daemon 起不来 / 连不上？**
`corps logs -f` 看；常见是凭据写错卡在长连接鉴权（飞书 App ID / App Secret，企业微信 `botId` / `secret`），或飞书应用没开「机器人」能力。`corps status` 显示 `down` 但进程还在，多半是控制面 socket 没起来，同样看日志。

**Q: daemon 反复崩溃重启？**
`~/.corps/daemon.stderr.log` 里出现 `spawn EBADF` 就是 fd 软上限被几百个会话吃光了。别去改 `~/Library/LaunchAgents` 下那份 plist——`install.sh` 会从模板重新生成它，改 `deploy/launchd/com.corps.daemon.plist.template`。

**Q: Linux 上 ssh 一断 daemon 就停了？**
没开 linger：`loginctl enable-linger <用户>`。

**Q: chatlink 打不开 / 端口不对？**
视图口被占会自动换端口，实际端口在 `<stateDir>/run/ports.json`，卡片里的链接已经跟着换；手动拼 URL 时以它为准。

**Q: 企业微信审批日志出现 `93006 invalid chatid`？**
连接认证成功不代表收件人有效。检查 `defaultChat` 或本轮镜像频道的用户 / 群 ID，并在对应机器人会话里发条消息确认可用；不要用放行配置绕过发送失败。

**Q: 多机部署？**
`config.jsonc` 可以纳入 dotfiles；`secrets.json` 每台机器独立填。第二台机器跑 `corps init` 会跳过覆盖提示，但仍要重新走暗号认领步骤拿本机 IM principal（见 [docs/guides/claim.md](claim.md)）。

