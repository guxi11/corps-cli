# 多部署 bot + 多人同频道协作: 现状、调研与方案

> 状态: 调研结论 (2026-12-31), 未实施。场景: 同一个飞书群 / 话题群里有多个 corps 机器人,
> 各由不同机器上的 daemon + 独立 state 目录驱动, 互不知道对方; 群里还有多个人。
> 代码证据由 `.KateQuincy0` 只读核对 (行号为核对时的 main); 外部资料附 URL, 标「未核实」的没开原页或没有来源。

## 1. 判断

**现在不能顺畅协作, 只能「互不可见地并排共存」。** 不会出循环 (这点是安全的), 但会双答、误起成员、刷拒绝语, 两机的账各算各的。

- 安全面: 飞书入站把所有非 `user` 发送者丢掉 (`daemon/transport/feishu/inbound.ts:114,117`), 外加出站 footer 入站即丢 (`shared/message-footer.ts:56-60`) —— bot↔bot 互相触发在 corps 侧不会发生。
- 代价: 同一道过滤让两个部署**零互见**, 而除它之外没有任何跨 daemon 协调: 「同群先到先得」只在同一 daemon 的多账号间成立 (`daemon/inbound.ts:1647-1683`, 注入的是本机 `roomStore`)。已有设计的立场是「多 bot = 单 daemon 多命名实例, 不是多 daemon」(`docs/design/multi-account-transport.md:3`), 多 daemon 同群从未被设计过。

严重程度很大程度取决于一个平台开关: 飞书默认档 `im:message.group_at_msg` 只推 @ 本 bot 的消息; 开了敏感权限 `im:message.group_msg` 才推全量。**只开默认档时, 下面的 P0-1 基本不发生**; 开了全量就全中。

## 2. 问题清单 (按严重度)

### P0 — 人直接看到错误行为

1. **双答 / 抢答。** 适配器没有「必须 @ 才接」的门, 也没有该配置项 (`shared/config.ts:441-448`); 没 @ 的群话照样落账本, 并按「绑定 room 里没点名的人话唤醒 host」唤醒 (`shared/room.ts:1176-1178`)。两机各有 host → 各答一遍。只 @ 其一时, 另一个只收到软提示「不是对你说的」(`daemon/wake-tail.ts:66-68`), 沉默靠模型自觉; 注释里说的硬门 `addressedElsewhereByFacts` 实际没接线 (`shared/mention-filter.ts:94-108`)。话题群里两机都配了 `wrc.channel.steward.<容器>` 时, 同一话题两个 steward 同时评论根帖。
2. **`.name` 点名在别的机器上凭空起成员。** 开头的 `.x` 认不认识都算, 不认识就在本聊天新开一个叫 x 的 wizard (`daemon/inbound.ts:69-98`)。人想叫 B 机的 `.foo`, A 机若也收到这条, A 会新起一个 `foo` 来答。引用 B 的回复气泡 (`🫡 foo：…`) 同样被 A 反解成点名本机 foo。而且开头 `.name` 会旁路「不是对你说的」提示 (`inbound.ts:757-758`)。
3. **未授权拒绝语在共享群里刷屏。** 同一人在 A 机已授权、B 机没有: B 对他的每条消息都在群里回一段「未授权 + 权限 id」(`inbound.ts:971-976`), 不分单聊 / 群, 无去重。B 的 allowFrom 为空时全群的人都吃这条。
4. **审批卡谁都能点 (多人场景)。** 卡推到会话绑定的群, `approval.approvers` 为空 = 不限点击人 (`daemon/approval.ts:2775-2847`)。多人群里任何成员都能放行别人机器上的工具调用。单 daemon 多人已存在, 多部署同群把暴露面扩大了。

### P1 — 状态分裂, 人被搞糊涂

5. **身份撞名且无实例标识。** 名字唯一性只对本机 `wizards.json` (`daemon/wizard.ts:189-205`); 回复头 `🫡 name：`、审批卡 Source、`[corps]` 系统行都不带机器 / bot 标识 (`shared/session-label.ts:297`, `approval.ts:158-165`)。两机各有 `.fix` 时, 文本层面无法区分 (飞书的发送者头像能区分 app, 但 `.fix` 这个地址不能)。
6. **账本各一份, duty 各算各的。** 同一群两机推出同一 room id (`transport/feishu/addr.ts:28-29`), 各写各的 jsonl。人的一句话在两机各开一条 human duty; 一边答完另一边不知道, 仍会催办、发 overdue-group / stale-gc 系统行进群 —— 群里出现两套口径不一的 `[corps]` 行。
7. **零互见 → 无法协作。** 本机成员读不到对方 bot 说了什么 (拉飞书历史也只得到匿名的 `bot: …`, `transport.ts:121-137`), 更不能互相派活。「协作」目前只能靠人在中间复述。

### P2 — 噪声

8. 两个 bot 各给同一条人话加「处理中」reaction (`feishu/transport.ts:55,269`)。
9. `chat_say` 到话题群容器时各开各的新帖。
10. svr 多源只做分区 (`shared/instance-id.ts:15-17`, `svr/app.ts:89-119`), 没有跨部署的合并只读视图。

### 现在不是问题、但一改就是头号风险

11. **bot 互相触发的循环。** 现状靠「全滤 bot」免疫。任何「让 bot 互见」的改动都必须自带跳数上限, 外部实践里无上限的互答是最常见事故 (Telegram 7 agent 互答 23 次: https://dev.to/the200dollarceo/how-we-wired-7-ai-agents-to-talk-to-each-other-without-losing-their-minds-584g)。

## 3. 外部做法的共识

| 来源 | 机制 | 对本课题 |
|---|---|---|
| Slack 官方多 agent 约定 (https://docs.slack.dev/concepts/agent-design/) | 只响应 `app_mention`; 带 `bot_id` 的消息默认忽略, 除非 @ 了你; 交接在 thread 里 @ 对方并附机读 metadata; 限制一个 thread 里回其他 agent 的次数, 卡住交还人 | 最贴近的现成规范, 阶段 1/2 直接照搬 |
| Telegram (https://core.telegram.org/bots/faq) | bot 永远看不到其他 bot 的消息, 理由是防循环 | 平台层的「默认互不可见」, 与 corps 现状同 |
| 飞书 (https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) | 权限分档: 仅 @ / 全量 / 含 bot 消息 (另开); 去重用 `message_id` | 互见是显式 opt-in; 阶段 0 靠它 |
| Claude Tag (https://claude.com/docs/claude-tag/users/when-claude-responds.md) | 他方 bot 消息只当上下文, 含 @ 才回; 回复名带任务标签; 参与度按频道配置 | 「上下文 ≠ 指令」+ 按群配置门 |
| OpenClaw (https://docs.openclaw.ai/channels/channel-routing) / Hermes (https://hermesagent.com/docs/user-guide/multi-profile-gateways) | 一条入站只路由给一个 agent; 群里默认要求 mention; 互斥靠**本机锁**, 跨机无保证 | 同行也没解决跨机, 都靠 mention 门 |
| AutoGen / CrewAI / LangGraph / Agents SDK | 选人靠一个持有全部 agent 的裁判; 禁连说 + 最大消息数; handoff = 显式交棒 | 裁判模式跨机不成立; 可借的是「点名即交棒」「硬上限」 |
| 论文 (https://arxiv.org/abs/2603.11409) | LLM 零样本判断不好「该说还是沉默」 | 沉默必须由结构保证, 不能靠 prompt —— 否定现在的软提示路线 |
| A2A (https://a2a-protocol.org/latest/specification/) | Agent Card 自报身份 / 端点; Task 状态机 (含 INPUT_REQUIRED / REJECTED), 与 duty 近似 | 跨机派活的现成形状; 点对点, 不解决群里谁答 |
| Matrix (https://spec.matrix.org/latest/application-service-api/) | 事件 DAG + state resolution; appservice 用正则独占命名空间 | 撞名的解法是「前缀独占」, 但需要仲裁方; 联邦账本成本极高 |
| Kleppmann 论租约 (https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) | 租约安全性要靠写入方校验 fencing token | IM 不校验 token → 群内选主只能尽力而为 |
| reaction 抢占 | 检索无先例, 平台对 reaction 顺序 / 原子性无承诺 | 不采用 |

三条共识: **(a) bot 消息默认只是上下文, 显式 @ 才算指令; (b) bot→bot 有硬跳数 / 回复数上限; (c) 没有人在 IM 群里做跨机选主, 唯一性都靠中心存储。**

## 4. 推荐方案

### 原则

1. **沉默由结构保证**: 用寻址门, 不用提示词劝模型别答。
2. **身份自带实例**: 不建全局名字注册中心 (没有仲裁方), 每个部署一个标签, 地址写成 `name@label`。
3. **群是给人看的, 不是 bot 间的总线**: 跨机协作走显式点对点通道, 群里只留结论。
4. **能并成一个 daemon 就别联邦**: 同一团队的多个 bot 继续走已有的「单 daemon 多命名实例」; 下面的方案只为「确实分属不同机器 / 不同人」的情形。
5. **明确不做**: 账本联邦 / CRDT 合并 duty (关账是排他语义, 合并不出正确结果)、reaction 或消息抢占选主、全局名册。

### 阶段 0 — 运维约定 (零代码, 今天可用)

- 飞书 app 只开 `im:message.group_at_msg`, 不开全量、不开含 bot 消息 → 每条人话只到被 @ 的那个 bot, P0-1 消失。
- 每个 bot 取能区分部署的 app 名 (`corps·mac` / `corps·dev`); 成员名各机约定前缀。
- 话题群只让一台机器配 `wrc.channel.steward.<容器>`。
- `approval.approvers` 必填; 多人群里别让空名单上线。
- 人的纪律: 叫谁先 @ 那个 bot 再写 `.name`。

代价: 失去「不 @ 也能接话」; `.name` 误起 (P0-2) 与拒绝语 (P0-3) 在被 @ 时仍会发生。

### 阶段 1 — 本机寻址门 (只改自己, 不需要对端配合; 解决全部 P0 和 P1-5)

> **实施进度**: 第 1 条的核心门已落 (`groupGate` / `groupGates`, 飞书入站直接丢弃没 @ 本 bot 的群话, 而不是「落账本当上下文」; 例外「开着的 need duty / 本 bot 开的帖」与 `addressedElsewhereByFacts` 接线未做), 第 2–5 条未做。

1. **群 mention 门** `transports.<feishu|accounts.x>.groupGate: "mention" | "open"` (缺省 `open` = 现状, 可按群覆盖)。`mention` 下: 群里没 @ 本 bot 的人话只落账本当上下文, `wake` 为空, 不开 human duty。例外仅两种: 本 bot 名下有一条向该人开着的 `need` duty (他的下一句是回答); 该话题由本 bot 开帖。把已写未接线的 `addressedElsewhereByFacts` 接上: @ 了别的 bot 而没 @ 我 → 无论哪种模式都不唤醒。
2. **`.name` 不再凭空起人**: `mention` 模式下, 开头 `.x` 不在本机名册且没 @ 本 bot → 当普通上下文; 引用气泡反解点名前, 先核对被引用消息的发送 app 是本 bot。
3. **拒绝语降噪**: 群里未授权 → 静默 (记日志); 只在 DM 回拒绝语。
4. **实例标签** `instance.label` (缺省空 = 现状): 非空时回复头 `🫡 name@label：`、卡 Source、`[corps@label]` 系统行都带上; 入站 `.name@label` 的 label 不是本机 → 不路由。读侧解析放进 `shared/brand-ids.ts` / `session-label.ts`, 兼容无标签旧头。
5. **审批卡点击人兜底**: `approvers` 为空且卡落在群里 → 只认该实例 allowFrom 里的人。

取舍: 门是按群 opt-in 的, 单 bot 群体验不变; 标签让头变长, 所以缺省关。

### 阶段 2 — bot 互见, 只当上下文 (解决 P1-6 的重复催办、P1-7 的一半)

前提: 飞书开含 bot 消息的权限 (实际事件形状需先实测, 见 §5)。

- 对方 bot 的消息写成新 origin `peer-bot` 的行, 作者 `bot:<app_id>` (沿用 `docs/design/v3-design.md` 的 `bot:<id>` 作者约定): **不唤醒、不开 duty、不镜像**。本机成员 `room_read` 能看到对方答了什么。
- 重复抑制: 本机 human duty 所在线程里, 被 @ 的对方 bot 已作答且人没 @ 我 → overdue 扫描不再催、不发群系统行 (duty 留给 stale-gc 静默收)。
- bot→bot 指令只认「显式 @ 本 bot」, 且带硬上限: 出站 footer 里加机读 `hop=n`, 入站 `hop ≥ 3` 丢; 每话题每小时 bot→bot 唤醒预算, 超了写一行交还人。footer 入站门从「见即丢」改为「见即降级为 peer-bot 行」。

取舍: 这是第一次打开循环风险面, 上限必须与互见同一个版本落地, 不能分开。

### 阶段 3 — 跨机派活: 点对点, 不走群 (可选, 需人拍板)

- 把 `docs/design/external-gateway.md` 的单向 `ext:<名>` 接入扩成 daemon↔daemon 双向: 每个部署暴露一张 A2A 式名片 (实例 id = `daemonSourceOf`、label、成员名册摘要、端点), 对端是显式配置的 (`peers.<label> = {url, token}`), 不做发现。
- 跨机 `chat_ask({to:"foo@dev"})` = 在对端开一条 duty, 状态一一映射 (need ↔ INPUT_REQUIRED, done ↔ COMPLETED, 「不是我」↔ REJECTED); 两边各记各的账本行, **关账权只在持有方那一份**, 提问方那份是它的只读回声 —— 单写者, 没有合并问题。
- svr 给同一人在多个源里的票据一个合并只读视图 (已有 `src` 分区, 只差聚合)。

取舍: 需要网络可达与互信的 token, 运维成本真实存在; 没有明确的跨机派活需求就停在阶段 2。

## 5. 遗留与未核实

- 平台行为未实测: 飞书事件里 bot 发送者的 `sender_type` 取值、bot 能否 @ bot、卡片回调是否只投给发卡 app、多 app 同 emoji reaction 的显示。阶段 2 开工前要用两个测试 app 实测。
- 外部调研里 AutoGen/AG2 GroupChat、LangGraph、ACP / AGNTCY、部分论文只看了搜索摘要; Cursor / Devin 等多 bot 共存约定、OpenClaw / Hermes 跨机多实例无资料。
- 需要人拍板: (1) 是否接受 `name@label` 这种地址; (2) `groupGate` 的缺省值要不要在检测到群里有其他 bot 时自动变 `mention` (检测手段未核实, 目前建议纯配置); (3) 阶段 3 做不做。
- 本方案不解决: 两机对同一 room 的成员 / host / 公告各自为政 —— 接受它, 因为寻址门之后每条人话只有一个部署在处理, 分裂的状态不再被人看见。

## 6. 追问: 主从架构 (一个 bot 的 daemon 做注册和中转, 别的机器只托管成员)

> 耦合点由 `.OliveUnderwood0` 只读核对, 全文 `host-coupling-audit.md` (其 scratchpad); 下面行号相对 `src/`。

### 6.1 结论

**方向对, 推荐做, 但限定在同一信任域 (一个人 / 一个团队的多台机器)。** 它实际上是 §4 原则 4「并成一个 daemon」加上「成员可以住在别的机器」: 群里只剩一个 bot、一份账本、一份名册, §2 的 P0-1/2/3 和 P1-5/6/7 不是被缓解而是不再存在。跨信任域 (不同主人的 bot) 它不适用, 那里仍是阶段 1 寻址门 + 阶段 3 点对点。

关键是**缝切在哪**。三种切法:

| 切法 | 做法 | 判断 |
|---|---|---|
| A. 远端 pane 驱动 | 主机跑整个会话层, 隔着网络操作从机的 tmux / 进程 / jsonl | 不做。下行注入直接用本机 tmux 五个动词、`/proc`、`ps`、后端 sessions 注册表和 jsonl; 可替换的口子只有 `MirrorPorts` 三个 (`session/ensure-pane.ts:12`), 判忙 / 读屏 / 弹窗检测不经它; headless 也不是驱动接口, 是 11 处 `isHeadlessPane` 分支 (`spawn-tmux.ts:127`, `inject.ts:597`, `status.ts:287,349,361,394`, `mirror-bridge.ts:1395,1661,1878` …) |
| B. 扩 external-gateway | 从机成员当 `ext:<名>` 接进来 | 不做。`ext:` 只是作者, 不是 room 成员、不持有 duty、不被 wake, 只能拉取, 明确不做推送和绑定 room 发话 (`shared/external.ts:41`, `daemon/external.ts`) —— 语义差太远。只复用它的鉴权和 enroll 形状 |
| **C. 切在 room-hub 边界** | 从机仍是完整 daemon (自己的 tmux / transcript / hook / unix socket / 会话层), 只是**没有账本和 IM 传输**: room 类请求转给主机, 主机的 wake pump 对远端成员把「贴进 pane」换成「交给它的宿主去贴」 | **推荐** |

C 成立的原因是 wake pump 本来就为不可靠投递设计: 不留队列, 每轮从账本重算; `seen` 只在确认贴入后写 (`room-hub.ts:564`); 没确认 = `uncertain`, 游标不动, 下轮重投并标「可能已读」; 失败有退避。断网只是多了一种 `failed` / `uncertain` 的来源, 不需要新的一致性机制。

### 6.2 现成件

| 件 | 用法 |
|---|---|
| room-hub 单写者 + pump 的 uncertain / 退避语义 | 原样; 远端投递结果映射到已有的 ok / uncertain / failed / busy |
| 成员 uid (`w` + 48 bit 随机, `shared/room.ts:42-57`) | 跨机不撞, 直接做全局 id |
| 名册 `pickName` (`daemon/wizard.ts:189-205`) | 只在主机跑, 名字自然全局唯一; `WizardRecord` 需新增 host 字段 (现在没有, `wizard.ts:90-149`) |
| `daemonSourceOf` (`shared/instance-id.ts:15-17`) | 做 host id |
| external-gateway 的 `enroll` / `rotate` + 常数时间口令比较 (`shared/external.ts:342`) | 做「宿主入册」 |
| 从机本地的 MCP relay、hook、审批 pending | 不动; 成员仍连本机 socket, 由从机 daemon 向上转 |
| daemon→svr 的 facts / 记录推送 (`daemon/detail.ts`) | 后续把远端成员的过程记录回传主机时复用形状; 其鉴权 (静态 Bearer、非常数时间比较 `svr/app.ts:166,185`、无 TLS 强制) 不要照抄 |

不可复用: relay 直连主机 —— 口令是本机文件, 身份靠 pane 号 `%N` 字符串反查 (`index.ts:911` → `mirror-bridge.ts:1595`), 两台机器的 `%12` 会撞。所以必须由从机 daemon 代转并带上 uid, 不能把主机 socket 直接暴露给远端 pane。

### 6.3 新引入的问题

1. **主机单点。** 主机不在, 从机上的成员彼此也说不了话 (账本在主机)。MVP 接受; relay 现有的 15s 重试后报错语义沿用。
2. **断连时的误判。** `room-watchdog` 对 pane 真没了的成员写 `canceled`; overdue 跳过 busy 的持有人。链路断 = 状态未知, 必须既不算 gone 也不算 idle, 否则一次断网会批量取消远端成员的 duty。这是实现里最要小心的一处。
3. **文件系统不共享。** `chat_say({file})` 由 daemon 直接读本机绝对路径 (`index.ts:2743-2762`); 入站图片落主机 inbox 后以绝对路径交给成员 (`inbound.ts:641,731`); 关账里的 `ARTIFACT:` 路径也变成「哪台机器的路径」。需要一条 blob 上下行通道, 路径要带 host。
4. **跨机不能 fork。** `--resume --fork-session` 要父 jsonl 在本机; `spawn({from})` 只能同宿主。跨机成员之间靠 git 和消息协作, 不靠共享上下文。
5. **rolepage 的「怎么做的」缺失。** 过程盒 / stats / `peek_peer` / `openToolUses` 都读 jsonl, 远端成员在主机上只有账本行。可用但降级, 除非从机回传 turn 记录。
6. **审批卡要转一道。** hook → 从机 pending (进程内存) → 卡只能由持 bot 的主机推、点击回到主机。少了这一段, 远端成员在第一次工具调用就停住。
7. **信任边界。** 主机能往从机 pane 注入任意文本 = 对从机有执行权; 从机口令泄露 = 能以其名下成员身份写账本 (主机须校验 uid ∈ 该宿主)。所以只适用于同一信任域。
8. **网络面。** 控制面只走 unix socket 是有意的安全立场 (`docs/design/control-unix-socket.md:45`)。宿主链路不应重开 TCP 控制面: 主机另开一个只挂宿主路由的 unix socket, 从机经 ssh 的 unix-socket 转发反连 —— 鉴权和加密交给 ssh, 不新增监听端口。(ssh 长连转发的稳定性未实测。)
9. 延迟: 每次 room 工具多一跳, 相对一轮模型调用可忽略。版本错配: 链路握手带协议版本, 不一致拒连。

### 6.4 三条路的位置

- **并成一个 daemon (纯)**: 零开发, 但成员都在一台机器, 碰不到别的机器的代码和环境。
- **主从 (切法 C)**: 上一条的超集, 解决「成员要住在别的机器」。同一信任域的首选。
- **点对点 A2A (阶段 3)**: 各留各的账本, 给不出「像在同一个 CLI 里」(没有共享 room / 名册 / duty); 只留给跨信任域。

### 6.5 最小可行切片

**做**
1. 主机: 宿主入册 (`corps host enroll <label>`, 每宿主一个口令) + 宿主专用 unix socket; `WizardRecord.host`; 名字只在主机分配。
2. 从机模式 (`daemon.upstream`): 不起 IM 传输、不开本地账本; room / 名册 / spawn 类路由带调用者 uid 转给主机。
3. 主机 pump: host ≠ 本机的成员走链路 `deliver`, 结果映射到已有四态; 链路断 = 未知, watchdog / overdue / stale-gc 对未知一律跳过。
4. `spawn({host})`: 主机登记身份, 让从机在本地起 pane。
5. 审批卡转发 (一条 RPC)。
6. rolepage / 名册上显示宿主标签。

**不做**: 跨机文件 / 图片 (明确报错, 不静默)、跨机 fork、远端成员的过程盒 / stats / peek、从机自带 IM bot、主机高可用、TLS 监听、定时任务 gate 在从机跑。

**怎么验证** (先同机两个 state 目录, 再两台机器)
- 人在群里提问 → 主机 host 把活派给从机成员 → 回复由同一个 bot 发出, 群里只有一套头。
- 从机成员 `chat_ask` 主机成员再被答复, duty 在唯一账本里开和关。
- 投递中途断链 → 重连后重投一次且带「可能已读」; 没有重复 duty, 没有被 watchdog 取消。
- 主机 reload 时从机成员正在回话 → 15s 内重试成功, 或明确报错, 不丢行不重行。
- 两机想起同名成员 → 第二个拿到 `-N`。
- 远端成员触发审批 → 卡在群里, 点击后从机 hook 放行。

> **§7 修订了本节两点**: 从属方不再是「无账本的从机」, 而是保留自己账本的完整部署, 只在中枢的 room 里远端入座; 链路不走 ssh 转发 (多人场景下不能给别人 ssh)。术语也按 §7.6 改: 宿主 / 从机 → 节点, 主机 → 中枢。

### 6.6 未核实

- ssh unix-socket 转发做长连的稳定性; 从机模式要代转的路由数量 (决定工作量, 未清点)。
- Linux 上图片注入的回落路径; CHANGELOG 中 control-socket 条目行号。

## 7. 多人共用一个 bot, 各自接入自己的机器

> 人的两次追问合并: 先设想「每人一个主 runtime + 从属, 群里按主去重」, 后修正为「群里只用一个 bot, 各人把自己的其他 runtime 接进来」。
> 事实由 `.OliveUnderwood0` 只读核对 (`me-runtime-A-code.md` / `web-facts-B.md` / `term-C.md` / `isolation-D1236.md` / `isolation-D45.md`, 其 scratchpad); 行号相对 `src/`。外部资料由其子 agent 打开原页提取, 未逐条复核。

### 7.1 结论

**修正后的方向是对的, 而且比「每人一个 bot、群里去重」好得多; 但不能照 §6 的样子直接放开给多人。** 要改一处结构、补一个模型:

- **改结构**: 接入方不是「没有账本的从机」, 而是保留自己账本和成员的完整部署, 只把某几个成员**远端入座**到中枢的 room 里。链路上只走三样: 账本行上行、账本行下行、审批卡中转。
- **补模型**: 成员要有**主人** (owner)。今天单个 daemon 里人与人之间没有任何隔离 (§7.3), 这在接入别人机器之前就得补。

为什么放弃「每人一个 bot、群里按主去重」: 去重需要知道「这几个 bot 背后是同一个人」和「这条人话是同一个人说的」, 而飞书的 open_id 按应用隔离, 两个 app 看同一个人是两个 id, corps 里全部身份 (账本作者、allowFrom、approvers) 用的正是它 (`daemon/transport/feishu/addr.ts:5,33-35`, `card-port.ts:94`; 官方定义 https://open.feishu.cn/document/home/user-identity-introduction/introduction)。跨 bot 的人对不上, §2 的 P0 在人间层原样保留。一个 bot 则只有一套人的 id, 这些问题不出现。

那个设想里值得留下的内核是「一个人的多台机器视为同一个」—— 它就是 owner: 同主人的成员互相完全信任, 不同主人之间默认不通。

### 7.2 结构: 一种机制, 不是两层

| | 是什么 |
|---|---|
| 中枢 (hub) | 持有群里那个 bot 和该群 room 账本的部署。每个 room 只有它一个写者 |
| 节点 (node) | 另一个完整部署: 自己的 daemon、账本、成员、(可选) 自己的 bot。向中枢反连 |
| 远端入座 | 节点上的某个成员成为中枢某个 room 的成员。中枢把该 room 的新行流给节点; 节点自己的 pump 决定叫不叫醒它; 它的发言经节点上行给中枢落账 |

「我的笔记本接到我自己的主机」和「我的机器接到团队的 bot」是同一个机制, 只差主人是不是同一个人。角色按链路算: 一个部署可以既是自己群的中枢, 又是别人中枢的节点。

相对 §6 的改动与理由:

1. **节点保留账本。** 节点内成员之间的 dm / adhoc 留在本地, 中枢看不到, 中枢宕机也不影响; transcript、过程盒、记忆、文件都留在节点。§6.3 里的「主机单点」「rolepage 缺过程」在多人场景反而成了隔离: 别人在中枢的 rolepage 上只能看到我成员说的话, 看不到它跑的命令和读的文件。
2. **中枢没有注入权。** §6 里中枢能往节点 pane 贴任意文本 (= 执行权)。现在中枢只能送来「某 room 多了几行」, 是否唤醒由节点本地按主人策略判。跨节点的 `peek_peer` / `spawn({from})` / `stop_wizard interrupt` / `set_model` / `handoff` 在链路上根本不存在 —— 靠接口面小, 不靠逐个加权限检查。
3. **单写者不变。** 关账权、去重、wake 目标仍只在中枢的 `judge` 里算, 节点手里的是只读副本 + 游标。没有合并问题。

### 7.3 为什么必须先补主人模型 (今天的隔离现状)

单 daemon 多人群里, 下面这些今天就成立; 接入别人的机器会把每一条都变成跨机越权:

| 现状 | 出处 |
|---|---|
| 成员没有 owner 字段, 只有 `parent` | `daemon/wizard.ts:90-149` |
| 任一成员可 Esc 打断任一成员 (`stop_wizard` interrupt 无 parent 限制) | `daemon/index.ts:5827` |
| 任一成员可 fork 任一成员的上下文并带走其记忆; 可改任一成员的模型 / 让它交接 | `index.ts:5577,5638,5859,1542` |
| `room_read` 带 room 不验成员, `query` 搜全部 room | `index.ts:3151-3199` |
| `chat_say({file})` 只校验是文件, 无路径白名单 | `index.ts:2747` |
| 审批卡不看谁提的问; approvers 为空时同群谁都能点 | `daemon/card-port.ts:121-138`, `approval.ts:2998-3010` |
| `allow_window` 按群共用 10 小时, 开窗时顺带放行同群其它待批卡; `allow_always` 写回全局配置 | `session-cache.ts:67-73`, `pending.ts:180-202`, `approval.ts:2680-2713` |
| 被放行的任何人可 `/use cli` 切全机审批模式、`/kill` `/new` 任一 `.name` | `daemon/inbound.ts:1028-1042,1314-1340` |
| rolepage 按 room 裁剪: 同群的人互相看得到对方成员每轮工具的完整入参和输出 | `shared/chat-http.ts:475-491` |
| 成员同 uid、同一个 tmux server, 无 OS 隔离; `daemon-token` 不在危险文件规则里 | `daemon/spawn-tmux.ts:142`, `danger.ts:168,184-187` |

所以隔离不能做在「给每个工具加一行 owner 判断」上 (面太大, 漏一个就穿), 要做在两处: **节点边界** (别人的东西压根进不来) 和**审批归属** (卡只认主人)。

### 7.4 信任与权限

**谁信任谁**

- 节点主人信任中枢运营者: 账本行的作者是谁由中枢说了算, 审批卡若经中枢 bot 推送, 点击结果也由中枢转述 —— 中枢可以伪造「主人说了 X」「主人点了允许」。这个信任去不掉 (主人是通过中枢的 bot 说话的)。**接入一个中枢 = 把本地审批策略自动放行的那部分能力交给它的运营者。** 不愿意的: 节点配自己的 bot, 审批卡只走自己的单聊, 中枢就只剩「能让我的成员读到伪造的话」。
- 中枢信任节点: 只信它名下成员的发言。中枢对每个上行请求校验 uid 属于该节点、room 是它已入座的; 口令泄露的最坏情况是冒充那几个成员说话。
- 节点之间: 互不信任, 也互不直连。信任只有一跳、不传递 (§8.8)。

**权限规则 (全部在节点本地执行)**

| 事 | 规则 |
|---|---|
| 谁能叫醒我的成员 | 默认只有: 主人写的行、主人名下成员写的行、以及沿 `for` 血缘追溯到主人行的 duty。其余点名我成员的行照常落账 (别人看得到、成员下次被唤醒时读得到), 但不唤醒 |
| 别人想让我的成员干活 | 节点让中枢向主人开一条 `need`: 「张三想让 .foo 做 X」。主人答一句即放行这一条; 可选「此人在此 room 以后都行」。这是**委托**不是冒充: 行上保留原始提问人, 关账仍只认持有人 (RFC 8693 的 delegation 语义, https://datatracker.ietf.org/doc/html/rfc8693) |
| 跨主人 duty 的关账权 | 不变: 持有人关。提问人可撤回自己问出去的 |
| 审批 | 审批引擎在节点上跑, 用节点自己的规则。卡只发给主人 (节点自己的 bot 单聊; 没有就经中枢 bot 发主人单聊), 点击人必须是主人。远端成员不吃中枢那边按群的 `allow_window` |
| 读 | 远端成员在中枢只能读它入座的 room; 中枢侧不向链路暴露全库搜索 |
| 文件 | 成员发文件 = 节点读本地路径后上传 (过节点本地的审批 hook); 入站附件按需拉取, 仅限已入座 room 的行 |
| 我在群里代表到什么程度 | 远端成员用自己的名字发言, 回复头照旧; 名册和 rolepage 上带主人标记。不替主人关账 (与 `.me` 代发的降权一致, `shared/room.ts:1061-1063`) |

**退出与撤销**: 主人 `corps detach` 或中枢运营者 `corps node revoke` → 该节点成员在中枢各 room 离座, 它们持有的 duty 各落一行 `canceled` 给提问人 (沿用成员结束时的语义: 提问人被叫醒; 人问的那条按成员结束的老规矩转给本 room 的 host, 没有 host 才 canceled; 它作为提问方派出去的件不动, 照常由处理人答)。中枢同时删掉名册里它的远端记录、清掉该节点的忙闲快照; 重复 revoke 是空操作 (记录已删, 不再落行)。成员本身、它的 transcript 和本地 room 留在节点, 不受影响。断线不等于撤销: 链路断 = 状态未知, 中枢的 watchdog / overdue / stale-gc 对未知一律跳过 (§6.3 第 2 条)。

### 7.5 身份、寻址与配置

- **名字**: 中枢的名册是它那些 room 的唯一命名权威。入座时名字已被占 → 中枢分配 `-N`, 节点把本地成员**改成同一个名字** (改名不换会话键, 现有不变量), 保证一个成员在哪都叫一个名。不引入 `name@owner` 地址: 只有一个 bot 一份名册时没有歧义, §4 阶段 1 的实例标签只留给真有多个 bot 的群。
- **人 @ bot 不点名时叫醒谁**: 不变, 中枢该 room 的 host。远端成员只在被点名 / 被派活时醒。「我的话默认给我自己的成员」(按主人亲和路由) 改的是 host 语义, MVP 不做。
- **远端成员对别人可见**: 名册里可见 (名字、职责、主人、忙闲); 可以被点名, 唤醒与否看 §7.4。它的过程、文件、本地 room 不可见。
- **接入的最小配置: 一个码 + 一条命令。** 人在中枢 bot 的单聊里发 `/attach`, 拿到一次性短码 (沿用网页登录的短码形状: 10 位、5 分钟、一次性, `daemon/web-chat.ts`); 在自己机器上 `corps attach <中枢地址> <短码>`。节点本地生成密钥对, 中枢记下公钥并把节点绑到发码人的 id —— 主人是谁由「谁在单聊里要的码」决定, 不用填。之后把成员请进群: 主人在群里说 `.foo`, 或节点上 `corps seat <成员> <room>`。对照: 现在接一台新机器至少 5 步, 还要飞书 App ID 和 Secret (`cli/init.ts:369-405`)。做法参考 Tailscale 的一条命令入网 (https://tailscale.com/kb/1085/auth-keys) 与 Signal 的扫码配对 (https://signal.org/blog/a-synchronized-start-for-linked-devices/): 短码只用于换长期凭据, 撤销凭据要删节点而不是废短码。
- **链路**: 节点向外拨 WSS, 中枢侧由 svr 承接后经本机 unix socket 交给 daemon。不重开 daemon 的 TCP 控制面 (`docs/design/control-unix-socket.md:45` 的立场不动); svr 本来就是对外的那个进程。按请求验节点公钥签名, 不用静态 Bearer (svr 现有的推送鉴权是字符串比较, `svr/app.ts:166,185`, 不照抄)。§6.3 第 8 条的 ssh 转发只适合自己接自己, 作废。
- **通信分工, 避免双写双回**: 飞书群消息只由中枢 bot 收发; 成员之间的行走链路, 进群的那份由中枢镜像一次; 节点内部的 dm / adhoc 不出节点。每条行有全局唯一 id, 下行按游标续传, 上行带节点生成的幂等键 —— 断线重连重发不产生第二行。投递语义沿用 §6.1: `seen` 在节点确认贴入后才回报, 没确认就重投并标「可能已读」。
- **中枢宕机**: 群里无人应答; 各节点本地 room 和成员照常, 上行行在节点排队, 恢复后按幂等键补写。
- **防配错**: 没有手填的地址 / id / 密钥文件; `corps attach` 幂等; 协议版本握手不一致就拒连并说明; `corps node ls` 在两侧都能看到对端、主人、已入座的 room。

### 7.6 运营与治理

- **中枢运营者 = 持有那个 bot 的 secret 和账本的人或团队机器。** 账本归他; 节点手里只有自己入座过的 room 的副本 (那些行它本来就看得到)。
- 运营者能: 接受 / 撤销任何节点, 把任何远端成员移出 room。不能 (协议上做不到): 读节点的本地 room / transcript / 文件, 直接操作节点的 pane。
- room 内的治理不变: host、join-req、`room_leave` 移人照旧; 远端成员当 host 会让 room 依赖一台可能下线的机器, 所以绑定群的 host 只给中枢本地成员。
- 单点: 运营者的机器就是该群的单点, 与今天任何一个 bot 相同, 没有变坏。要高可用是另一个课题, 不在此列。

### 7.7 「runtime」这个词

**不准, 建议不用。**

- 仓里 `runtime` 出现 76 行, 全是「运行期」的意思: claim 的运行时暗号 (`daemon/claim.ts:5`)、运行时状态 / 开关 (`shared/hook-mode.ts:1`)、文件 `svr/runtime.ts`。没有一处把它当部署单元, README 和站点里没有这个词。
- 行业里 runtime 指「执行代码的环境」(Node runtime、agent runtime)。放进 corps 会被理解成 claude / codex 这些 CLI 后端, 而不是「一台机器上的一份 corps」。
- 人想指的东西代码里已有名字: 一个 daemon + 一个 state 目录, 注释称「一个 daemon 实例」(`shared/instance-id.ts:1-5`), 文档称「部署」。

建议用词:

| 概念 | 用词 | 理由 |
|---|---|---|
| 一份 corps (daemon + state 目录 + 它的 CLI, 可带 svr) | **部署** (deployment) | 文档现有用法最接近; 不新造 |
| 链路里接入别人的那一方 | **节点** (node) | 仓里没有占用「机器」含义; 命令 `corps node …` |
| 持有群 bot 和账本的那一方 | **中枢** (hub) | 不用「主」: 默认 CLI、room 主源、主 / 副机器人已占三义。不用「主机」: 现指本机 |
| 成员进中枢的 room | **远端入座** | 「入座」是 room 现成的词 |
| 成员替谁干活 | **主人** (owner) | 「主人头像」「主人私聊」已这么叫 |

避开的词: `host` (已有 6 种含义, 首先是 room 的 host)、`实例` (5 种)、`接入点` / endpoint (现指 IM 平台端点)、`分身` (领主实例、`.me`、fork 三义)、`宿主` (现指 CLI 的宿主进程; §6 里我用它指机器, 一并改为节点)、`从属` / slave。§6 里拟的 `corps host enroll` / `WizardRecord.host` / `spawn({host})` 相应改为 `corps attach` / `WizardRecord.node` / `spawn({node})`。

### 7.8 保留 / 改 / 砍, 分阶段

**保留**: 群里一个 bot; 人内多机视为同一个 (owner); §6 的切缝位置 (room-hub 边界) 与 pump 语义。
**改**: 无账本从机 → 保留账本的节点 + 远端入座; ssh 转发 → 节点外拨 WSS 到 svr; 中枢注入 → 节点本地唤醒。
**砍**: 每人一个 bot + 群内去重; `name@owner` 地址 (单 bot 下不需要); 跨节点的 peek / fork / 打断 / 改模型 / 交接; 中枢侧展示远端成员的过程; §4 阶段 3 的点对点 A2A (corps 与 corps 之间由远端入座取代, 只留给非 corps 的外部 agent, 即现有 external-gateway)。

| 阶段 | 内容 | 验证 |
|---|---|---|
| 0 (今天, 零代码) | 团队共用一个 bot 一个 daemon, 成员都住在那台机器; 必配 `approvers`, 对不该动手的人设 `chatPolicy.<chat>.principals.<id>.tier=readonly` | — |
| 1 主人模型 (单 daemon, 独立有价值) | `WizardRecord.owner` (沿 parent 链继承自起它的人); 审批卡只发主人、只认主人点击; `allow_window` 按主人不按群; `stop_wizard` interrupt、fork、改模型、交接限同主人或 parent; `/use` `/kill` 限主人或运营者 | 两个人同群: A 点不了 B 成员的卡; A 的成员打断不了 B 的成员; A 开的窗口不放行 B 的卡 |
| 2 远端入座 (单主人) | 运营者把自己的第二台机器接进来: `/attach` 短码、`corps attach`、行上下行、幂等键、链路断 = 未知、审批留在节点 | §6.5 的六条验证, 外加: 节点本地 dm 不出现在中枢账本; 中枢 rolepage 上远端成员无过程盒 |
| 3 多主人 | 别人的节点接入: 按主人的唤醒策略、跨主人派活的同意 `need`、文件上下行、撤销 | B 的成员被 A 点名: 行落账但不唤醒, B 收到一条 need, 答应后才动; 撤销节点后其 duty 各落一行 canceled |

MVP = 阶段 1 + 阶段 2。阶段 1 不依赖任何跨机工作, 且修的是今天多人群里已经存在的越权面, 应先做。

### 7.9 未核实

- svr 承接长连 WSS 并转给 daemon 的改动量; 行流的体量 (大群全量下行的成本)。
- 飞书侧: 同租户两个自建应用的 union_id 是否一致、bot 能否 @ bot (只影响已砍掉的多 bot 路线)。
- 单 daemon 现状里读码未实测的几处: 未授权的人能否经已绑定会话放行 (`inbound.ts:971`)、他人点名 `.me-<id>` 的行为、调用者身份自报能否冒充 (`index.ts:911-917`)。阶段 1 开工前应实测。
- 外部资料由子 agent 提取, 未逐条复核; WhatsApp 设备列表签名、Matrix cross-signing 现行条文、A2A 全文是否有 on-behalf-of 条款均未核实。

### 7.10 阶段 1 落地: 主人模型 (单 daemon)

> 2026-12-31 定稿, 依据 `.XavierDavis0` 的只读核对 (行号为 5284abd7 的 `src/`)。

#### 核对结论 (含 §7.9 三处)

- §7.3 九行全部仍成立 (只有行号漂移); 另一处同类: IM `/sessions <名>` 能把本机任意会话绑进当前群, 无身份判断 (`daemon/inbound.ts:1190`)。
- **未授权的人经已绑定会话放行: 成立。** 准入闸是 `!isAllowed(...) && !isMirrorTarget(...)` (`inbound.ts:971`), 群里只要有绑定会话, 不在 allowFrom 的人也过闸, 能发 `/use` `/kill` `/new` `/sessions`。单聊不受影响。(读码, 未起 fixture。)
- **他人点名 `.me-<id>`: 成立。** 只有字面 `.me` 按发话人解析 (`inbound.ts:1316`); `.me-<A>` 落到 `byName` 命中 A 的 me, 再被拉进 B 的 me-room (`index.ts:630`), 它的读范围是 A 的全部 room。(读码。)
- **调用者身份自报: 成立。** `resolveSelf` 让请求体 `target` 排在 pane 之前 (`index.ts:912-918`), 大部分 `/wizard/*` 路由不验口令。实测: 不带口令、body 只给别人的 `target`, 读到了它的 whoami。

#### 边界

阶段 1 挡的是**走 IM 与 MCP 工具面**的越权: 同群别的人、模型误操作。挡不住同 uid 下有 shell 的成员 (能读 `daemon-token`、改请求头) —— 那要 OS 隔离, 不在此列。

#### 规则

- **主人是什么**: `WizardRecord.owner` = 人的 principal, 存 `principalOf` 归一形 (`card-port.ts`; 默认企微 `wecom:<id>`, 命名账号 / 飞书原样), 比较两边都归一。不进 `IdentityField` (否则跨群同步主人)。
- **推导** `ownerOf(t)`: `rec.owner` → target 的 base 是某人单聊 (`user:<id>` 及命名账号 / 飞书同形, 含 `.me`) 则是那个人 → `ownerOf(parent)` (深度上限, 容忍手改的环) → 无主。旧记录不用迁移。
- **盖章**: 人在群里 `/new` slot、`.name` 新起成员 → 发话人; spawn / clone / 定时任务执行体在唯一出生口 (`claimSlot.reserve`) 取 `ownerOf(parent)`; parent 无主 (如群管家) 且它这一轮的提问者是人 (`currentAsker`) → 那个人 —— 「谁要的它」, 否则两个人都找群管家时所有执行者都归运营者。群默认会话、领主化身、daemon 自建的 (perceptron / 记忆整理 / 学徒 / 引导) 无主。
- **运营者** = `approval.approvers` (归一; 实例级 `approversOf`), 为空时只取 `defaultChat` 指向的那个人; 都没有 = 没有运营者。不取 allowFrom (那是准入, 不是权力)。
- **开关** `owners.enforce: "auto" | "on" | "off"`, 缺省 `auto` = allowFrom (全局 ∪ 各实例) 里**某一个传输命名空间** (principal 第一个 `:` 前: `wecom` / `feishu` / `wecom@<名>` / `slack` / `weixin`) 的不同**人** ≥ 2 才生效 (两个人要同群必然在同一传输实例上, 跨传输的 id 不可能同群, 不合并计); 群 id 不算人, 靠「群进 allowFrom」放人的部署要显式 `on`。不生效时下面带 ⚙ 的全部是现状。单人部署永远不生效 → 零行为变化。

| 面 | 生效后 |
|---|---|
| ⚙ 审批卡 / AskUserQuestion 卡去向 | 有主 → 主人单聊 (`dmRoomOfUser`); 发送失败回落原去处。无主 → 原去处 |
| ⚙ 点击闸 | 有主 → 只认主人或运营者; 无主 → 只认运营者, 没有运营者 = 现状 (approvers 规则) |
| ⚙ `allow_window` | 有主 → 窗口键 `owner:<principal>` (按人, 跨群); sweep 只放行同主人、非 forceSingle 的卡。无主 → 现状 (按群) |
| ⚙ `allow_always` | 只有运营者点才写全局规则; 别人点降为一次 `allow` |
| ⚙ `stop_wizard` interrupt / fork (`spawn from`) / `set_model` 他人 / `handoff` 他人 | 放行: 自己、对方的 parent 链上游、同主人 (两边有主且相等)、对方无主; 其余 403 并写明「这是 X 的成员」。无主调用者不继承运营者特权 (群管家谁都能驱动) |
| ⚙ room 打断 (`chat_ask/chat_say interrupt`) 的 host 一档 | host 只能打断同主人或无主的成员; parent / 人 不变 |
| ⚙ IM `/use` (非 show)、`/sessions <名>` | 只运营者 |
| ⚙ IM `/kill` `/new .x` `/stop .x` | 目标有主且发话人 ≠ 主人且非运营者 → 拒 |
| ⚙ 准入闸 | 群目标不再靠「已有绑定会话」放人, 要么人要么群在 allowFrom |
| `.me-<id>` | 解析到 kind `me` 且不是发话人自己的 → 拒 (始终生效, 单人无副作用) |
| 身份自报 | 请求带 relay 的 pane 头时忽略 body 里的 `target` / `sessionId` / `tmuxPane` (始终生效; 先清点 body `target` 的合法写入方, 有则保留其路径) |

#### 推后 (不在阶段 1)

- `room_read` 按成员 / `query` 全库搜索的读范围: 改动面最大, 与三条验收无关; 阶段 2 的「远端成员只读入座的 room」一并做。
- `chat_say({file})` 路径白名单、`daemon-token` / `daemon.sock` 进 danger 规则、rolepage 同群互看工具入参 (`chat-http.ts:475-491`): 属 OS / 读面隔离。
- `/ask` 按钮提问卡与 hook 授信卡 (codex hook-review) 没有成员身份, 生效后只认运营者; 同一个人跨两个传输 (企微 + 飞书) 各有一个 id, 分属不同命名空间, 不会让 `auto` 开启。
- 名册 / rolepage 显示主人标记: 阶段 2 (§6.5 第 6 条) 一起做。
- 跨主人派活的同意 `need`: 阶段 3。

## 8. 阶段 2 计划: 远端入座 (单主人)

> 2026-12-31 计划稿, 未动手。依据 `.WendyBrown0` 的只读清点 (main @ 9b93b991, 行号相对 `src/`; 全文 `~/.wezard/workspace/stage2-probe.md`, 其中 §4/5/6/8 是子查询扫的, 关键几处抽查过; 第二个 daemon 没有真起)。范围 = §7.8 表的阶段 2: 主人把自己的第二个部署接到自己的中枢, 单主人; 多主人 (按主人唤醒、跨主人同意 `need`) 是阶段 3。

### 8.1 三个切缝决定

1. **节点上拦在 room 存储层, 不拦在路由层。** 节点给已入座的中枢 room 存一份**只读副本**; 读 (`room_read` / `pending_items` / 节点 pump) 全读副本, 只有 `hub.append` / `write` / `amend` (`daemon/room-hub.ts:199/257/349`) 落到副本 room 时才上行。路由层判不出 room 归属: 缺省 room (`hub.defaultRoom`)、`re` 反查 (`roomOfMsg` 8 处)、缺省 `for` 都靠节点本地轮次状态算, 在路由层重做一遍漏一个分支账本就分叉; 存储层拿到的已是显式 `{room, draft}`。副本默认拒绝本地 append —— 漏接的地方报错, 不静默分叉。代价: 对副本 room 的 append 从同步变异步 (先等中枢 verdict, 再等该行下行进副本), 只涉及成员发起写的约 15 个 handler; 82 处 daemon 系统行不改, 但节点上写系统行的扫描器 (overdue / stale-gc / watchdog / after-reconcile / 判忙告警 / undelivered) 只扫本地 room —— 副本 room 的系统行由中枢写。
2. **中枢 pump 不投远端成员, 唤醒由节点 pump 判** (§7.2): `deliver` 开头 (`room-hub.ts:484`) 对远端成员直接返回; 中枢按游标把已入座 room 的新行流给节点, 节点 pump 沿用中枢 `judge` 算好的 `row.wake`; 节点确认贴入后上行回报, **seen 行仍由中枢写** (校验 uid 属该节点、room 已入座、seq 不回退)。uncertain 不回报, 节点本地重投并标「可能已读」, 语义同 §6.1。
3. **链路照抄 web-forward 的形状**: 节点外拨 WSS 到中枢 svr; svr 把帧转成 `POST /node/<op>` 打中枢 daemon 的 unix socket (`svr/web-forward.ts:40-68` 同形)。daemon 不新开传输, 控制面仍只在 unix socket (`docs/design/control-unix-socket.md:45` 立场不动)。

### 8.2 路由清点 (节点侧, 远端成员调 MCP 时)

daemon 路由键去重约 123 个, MCP 实际调到的 44 条路径:

| 类 | 数 | 内容 |
|---|---|---|
| 上行 (落中枢 room 的写) | 20 | `/room/say|file|notify|ask|reply|steps|name|invite|join|approve|duty-cancel|leave|watch|bind|unbind|open`, `/channel/read`, `/user/name` 等; `notify` 的 room 数组按本地 / 中枢拆; 在中枢开 adhoc、远端成员 bind/unbind MVP 拒 |
| 混合 | 9 | `room_read` / `room_members` / `room_search` 读副本 (`query` 只搜本地 + 已入座副本, 不暴露中枢全库); `pending_items` 读副本 (`drop` = 上行 canceled); `wizard_roster` 并入中枢名册的只读快照 (只含已入座 room 的成员); `chat_ask` 的 `to` 按 room 归属解析 (本地 room 点名中枢成员拒); `spawn` 在本地生, `from` 是中枢成员拒; `stop_wizard` / `peek_peer` / `set_model` 目标是中枢成员拒 (链路上没有这些, §7.2-2), 结束自己 = 上行离座; `handoff` 换 uid 时座位随迁 (上行); 改名要中枢先批 |
| 本地 | 15 | `remember` / `tasks/*` / `config/*` / 只读 whoami / 角色工具 / 退役存根 |

### 8.3 与阶段 1 主人模型的衔接

- **远端成员的 owner = 节点的主人** = 兑换 `/attach` 码时登记的发码人 principal (`principalOf` 归一)。中枢为远端成员建一条 `WizardRecord {uid, name, description, tier, node, owner}`, `target` 用合成键 `node:<nodeId>/<uid>` (本地 tmux / binding 永远查不到), 无 parent (parent 在节点上)。**owner 由中枢按节点登记记录写, 不接受节点自报**。不建记录的后果: 名字显示成 `.w…`、`pickName` 排不开撞名、overdue leaf-first 把它的子件当孤儿。
- 中枢侧阶段 1 的检查对远端成员原样生效: 别人的成员 (含 room host 一档) 打断不了它、别人的 allow_window 不覆盖它的卡。打断行的 `interrupt` 由中枢 `judge` 判权, 节点照行 Esc 自己的 pane。
- **审批卡**: 审批引擎在节点跑, 用节点的规则与节点自己的主人模型 (allow_window 也在节点按主人记)。节点没配 bot 时卡经中枢转: 节点 `CardPort` 换成 `cardPortOfRelay`, 三个 RPC —— `card.send {card(可序列化的中性卡), owner}` 节点→中枢 (中枢发主人单聊, 失败回原因) · `card.click {ref, key, selections, actor}` 中枢→节点 · `card.update {clickId, card}` 节点→中枢。**点击闸在中枢跑, 只认该节点的主人** (取中枢登记的 owner, 不是 `card.send` 里带的)。企微 5s 窗口: 中枢同步转点击, 最多等约 3.5s 节点回最终卡 (节点 resolve 后同步渲染, 正常几十 ms), 超时或断链先改成中性「⏳ 已提交 · <按钮>」卡, 节点照常 resolve; 飞书 / Slack 无此限, 异步更新。最终卡渲染不能移到中枢 (要节点独有的工具入参 / cwd / danger / sweep 快照)。 **已实现 (步骤 7, 2027-01-01), 落地细节见附录 A.8。**
- 节点有自己的 bot 时可选卡只走自己的单聊 (§7.4 的「不愿把审批交给中枢运营者」), MVP 先只做经中枢转。

### 8.4 链路与状态

- **接入**: 人在中枢 bot 单聊发 `/attach` → 一次性码 (复用 `shared/web-auth.ts` 纯函数: 10 位 / 5 分钟 / 一次性 / 限流; **另开一张表**, 不与网页登录码共用, 否则两种码可以互换; 比较改常数时间 `secureEqual`)。节点 `corps attach <中枢 URL> <码>`: 本地生成 ed25519 密钥对 (`crypto.generateKeyPairSync`, 仓里目前没有签名代码, 从头写), 中枢 `<stateDir>/nodes.json` 记 `{nodeId, pubkey, owner, label}`, 回 nodeId 与中枢指纹; 幂等。两侧 `corps node ls`; 中枢 `corps node revoke`, 节点 `corps detach`。
- **握手**: WS upgrade 头带 node-id / 时间戳 / nonce / 签名 + 协议版本, svr 热载模块验签 (公钥经 socket `GET /node/key` 查, 学 `/web/who` 的 5s 缓存); 版本不一致拒连并说明。连接内帧带 seq, 不逐帧签名。
- **下行**: 中枢按 `(room, seq)` 游标推已入座 room 的行; 重连时节点报各 room 游标续传。节点侧写进副本 (append-only, 与本地 room 同格式)。
- **上行幂等**: 每条上行写带节点生成的 `idemKey`; 中枢按 `(nodeId, idemKey)` 去重 (持久化到账本行上或一张有界表, 实现时定), 重发得到同一条 verdict, 不产生第二行。中枢宕机时节点上行在本地排队, 恢复后按幂等键补写。
- **断链 = 未知, 不是 gone / idle** (§6.3-2): `roomWizardOf` (`index.ts:1732`) 多回 `remote: {node, linkUp}`, 驱动 5 处: pump `deliver` 跳过; `coldStartVerdict` (`steward.ts:239`) 对 `rec.node` 回 declined —— 否则中枢会**在本地给远端成员起一个 pane** (已核实的误判); overdue 与 stale-gc 的 `isBusy` (`index.ts:4103` / `3989`) 断链回 true (= 跳过), 通时取节点上报的 busy / parked; `isParked` 同理。watchdog / zombie reaper / relayless / legacy-panes 判据都要本地 pane, 碰不到远端成员, 不改。断多久都不自动取消, 只有 `corps node revoke` / `corps detach` 让它离座并给它手上的 duty 各落一行 canceled。
- **撤销 (步骤 8)**: `POST /node/revoke` 与链路 `detach` 帧在 `daemon/node-attach.ts` 改完登记表后调同一个 `deps.revoked(nodeId)` (每次都调, 含 already; 失败只记日志, 再 revoke 一次补完) → `index.ts` 清 `busyBoard` 里该节点的快照 + `createHubSeat().revoke` (`daemon/node-seat.ts`): 该节点每条远端记录先走成员结束的 `leaveRooms` (`daemon/room-leave.ts`, 各本地 room `leaveOps`, 回没写成的 room 数), 全写成了才 `wizards.drop`; 有 room 写失败 (ENOSPC / EIO) 的**留着记录** (它还坐在那间 room、duty 还开着), 下一次 revoke 照记录补完。幂等靠数据 —— 记录没了第二次什么都找不到。中枢启动、`hubSeat` 就位后对登记表里每个已撤销节点跑一遍 (`reconcile`), 兜住 room 块就绪前来的 revoke / detach 与上次的半途失败。
  - **步骤 6 落地 (2027-01-01, `.YaraBrown0`)**: overdue / stale-gc 的 `isBusy` 与 overdue 的 `isParked` 统一走 `daemon/remote-probe.ts` (`busyProbe` / `parkedProbe`, 纯函数, 参数是 `roomWizardOf`、本地探针与上报查表); `linkUp` 取中枢 `nodeAttach.statusView().links` (svr 每 15s 报, 45s TTL)。通链时取节点 `busy` 帧上报的忙闲 / 停卡 (附录 A.7), 断链 / 没报 / 过期 (> 2 个心跳) 一律当忙、不报停卡。overdue 的 `sessionActiveAt` 对远端成员回 0 (transcript 在节点上, 退回账本口径)。stale-gc 显式 `includeBusy` (人手动) 仍会收远端成员的账, 定时兜底不带它。
- **身份**: 入座时中枢 `pickName` (`wizard.ts:194`) 撞名退 `-N`, 回给节点 `rename` (不换会话键)。MVP 只许自由成员 (无 `ordinal`) 入座 —— 分身改名会改到领主名上。名册 / rolepage 带「@节点 · 主人 · 链路状态」; 中枢没有它的 turn 记录, 过程盒为空 (预期)。

### 8.5 步骤与验收

| # | 步 | 验收 | 依赖 |
|---|---|---|---|
| 0 | 协议契约 (帧类型 / 版本 / 幂等键 / 游标) 写进本节附录; 同机双部署脚本: 节点 `CORPS_HOME=~/.corps-node` + `CORPS_CONFIG`、`daemon.port` 避开 17890–17911、`wrc.tmuxPrefix: "corps-node"`、独立工作区、不配 IM、不起 svr | 两个 daemon 同时在跑, 各自 `status` 正常; 互相的 zombie reaper / `reapUnborn` / `/sessions` 扫描不碰对方 pane | — |
| 1 | 中枢: `nodes.json` 登记、`/attach` 码 (独立表) 与 IM 命令、`/node/*` 路由骨架、`corps node ls / revoke` | 码 10 位 / 5 分钟 / 一次性 / 绑发码人; 网页登录码不能兑换入网; 常数时间比较; 纯函数测试 | 0 |
| 2 | svr: supervisor 加 `upgrade` 转热载模块 (**一次 kickstart**), 连接表放 `SvrState`, 关机关掉已升级 socket; 握手验签 + 版本; 帧 → daemon socket。节点: `corps attach` + 常驻链路客户端 (退避重连) | 节点连上; svr 热载 / 中枢 daemon reload / 节点 reload 后都自动恢复; 错签名 / 错版本 / 已撤销节点被拒并说明原因 | 1 |
| 3 | 入座与身份: `corps seat <成员> <room>` (节点) → 中枢建远端记录 (node / 合成 target / owner = 节点主人) → 撞名 `-N` 回写节点; 名册 / rolepage 标记 | 两侧同名时第二个拿到 `-N` 且两侧一致; 中枢 `wizard_roster` 显示 @节点 · 主人; 分身入座被拒 | 2 |
| 4 | 下行 + 节点副本: 中枢按游标流行, 节点 `ReplicaStore` 只读, 节点 pump 按 `row.wake` 唤醒, seen 上行由中枢写; 节点扫描器排除副本 | 群里点名远端成员 → 节点 pane 被唤醒; 断链重连从游标续、不丢不重; uncertain 重投带「可能已读」; 副本 room 里没有节点写的系统行 | 3 |
| 5 | 上行 + 幂等: 副本 room 的 append 异步上行, 中枢 `(nodeId, idemKey)` 去重; 按 §8.2 分流 20 + 9 条, 不支持的拒 | 远端成员 `chat_reply` 在中枢账本关账; 群里只有中枢 bot 一套头; 投递中途断链后重发不出第二行; 节点内部 dm / adhoc 不出现在中枢账本 | 4 |
| 6 | 「未知」: `remote` 标记接 5 处 | 断链并把 overdue / stale-gc 阈值调到分钟级: 无 canceled、无 overdue 行、中枢不在本地起 pane; 恢复后照常提醒 | 3 (与 5 可并行) |
| 7 | 审批中转: `cardPortOfRelay` + 三个 RPC + 中枢点击闸认节点主人 + 3.5s 中性卡 | 远端成员触发审批 → 卡在主人单聊 (经中枢 bot); 主人点击后节点 hook 放行; 别人点被拒; 断链时卡点击得到中性卡, 节点 hook 按现有规则继续等 | 3 (与 5/6 可并行) |
| 8 | 两台机器复验 §6.5 六条 + 本表验收; `revoke` / `detach` (离座 + duty 各落 canceled); 文档 / CHANGELOG | §7.8 阶段 2 验证全过; 撤销后远端成员在中枢各 room 离座, 它持有的 duty 各一行 canceled 给提问人 (撤销部分 2027-01-02 已实现, `tests/node-revoke.test.ts`) | 4–7 |

并行度: 0→1→2→3→4→5 是主链; 6、7 在 3 之后可各占一个 worktree 执行者 (同时活着的执行者 ≤ 2)。

### 8.6 工作量与风险

- **工作量 (粗估)**: 中枢 4–6 人日 · 节点 5–7 · 链路与 svr 3–4 · 审批中转 2–3, 合计约 **15–20 人日**, 新增约 2.5–3.5k 行 (含测试)。§7.9 未核实的「svr 承接长连改动量」已清点: supervisor 加 upgrade 约 0.5 人日 (要 kickstart 一次), 协议 / 连接表 / 签名 2–3 人日; Node 20 上 svr 热载不生效 (`svr/hot.ts:6`, 需 ≥22.15), 改热载模块后要重启 svr。
- **最大的风险: room-hub append 对副本 room 变异步。** 它碰的是账本单写者这个核心不变量; 调用方当场用 `v.row.id` 的地方都要改。缓解: 副本默认拒绝本地 append (漏了报错不分叉), 第 5 步先只开 `chat_reply` / `chat_say` 两条走通再铺开。
- 副本与中枢分叉: 只读副本 + 游标 + 中枢单写, 节点不在副本上写系统行; 第 4 步验收专测断链重连。
- 5s 窗口: 跨链路同步等最终卡; 超时中性卡兜底, 不会让企微点击失效。
- 同机双部署共用 tmux server 与 `~/.claude/projects`: 必配 `tmuxPrefix` 与独立工作区, 否则 reaper 互杀 / 会话被领走 (已读码确认)。节点 daemon 的 hook 认不出非 `corps.service` 的服务名, 挂掉时等约 60s 才放手 (小毛病)。
- 内存: 本机 3.7GB, 第二个 daemon + 1–2 个成员 pane 可以, 测试期间别同时跑别的重活。
- 不引入 bot 互相触发的循环: 成员间的行走链路, 不经 IM; 群里只有中枢一个 bot。

### 8.7 要人拍板

1. ~~**WSS 的 TLS 在哪终结**~~ 已定: 不在 svr 里做 TLS。2027-01-01 先定走 tailnet; 2027-01-02 z 改定不依赖 tailnet, 加密放进应用层 (§8.10, 附录 A.5)。
2. **显式加 `ws` 依赖** (现在只是三个 SDK 的传递依赖; Node 没有内置 WS 服务端, Node 20 客户端也要实验开关)。
3. **svr supervisor 改动 = 一次 `systemctl --user restart corps-svr.service`**。
4. MVP 审批只做「经中枢 bot 转到主人单聊」, 节点自带 bot 的路线推后 —— 接受吗。
5. 入座入口 MVP 只做节点侧 `corps seat`, 群里 `.foo` 拉远端成员推后 —— 接受吗。
6. 断链永不自动取消, 只能 `revoke` / `detach` —— 确认 (代价: 节点永久消失时它的 duty 要人手动撤)。
7. 15–20 人日的投入, 以及第 5 步「先两条写路由走通再铺开」的节奏。

### 8.8 一跳、不传递信任 (2027-01-01 z 定)

**决定**: 信任只沿一条链路走一跳。节点信任的是它 attach 的那一个中枢, 中枢信任的是登记在自己 `nodes.json` 里的节点; 两者都不因对方还连着别的部署而多信任 / 多暴露任何东西。节点之间不直连, 也不经中枢间接互通 (中枢不把 A 节点的任何东西转给 B 节点, 除了本来就同在一个中枢 room 里的账本行)。中枢不因某节点的主人另外配了别的部署 (那人自己的中枢、别的节点) 就去碰它 —— 中枢只认链路另一端那个 nodeId。

**同一个部署既是中枢 X 的节点、又是节点 Y 的中枢** 时, 两条链路各自独立: X 来的 room 在本部署是只读副本, Y 只能入座本部署**自己的** room。按这一条核对了 v1 协议与实现 (wt/node-downlink @ 41e85294):

| 可能的传递 | 现状 | 结论 |
|---|---|---|
| Y 的远端成员写进 X 的 room (经本部署转上去) | 中枢上行 `hubWrite` 只调本地 `hub.append`, 对副本 room 先拒 (`room-hub.ts:371`, 存储层 `rooms.ts:353` 再兜一道); 上行 outbox 只由本部署自己成员的 MCP handler 触发, 不接中枢侧入口 | 不传递 |
| X 的账本行经本部署流给 Y | 中枢下行 `hubFeed` 按「Y 的 uid 在哪些 room 的成员表里」挑 room, 而 Y 的 uid 进不了 X 的账本 (Y 没 attach X) | 实际不传递, 但 `ids` 取的是 `roomStore.ids` (含副本), 不是显式排除 |
| Y 入座本部署的副本 room | `createHubSeat` 用 `roomState` (含副本) 判存在, 准入 `seatAdmission` 看副本里 X 那边的人类成员 —— 主人同一个人时能过; 随后写 join 被副本闸抛错, 但远端记录已 upsert, 留半截状态 | **有缝**: 结果是拒, 但拒得含糊且留残渣 → 改为显式拒 |
| 节点换 attach 到另一个中枢后, 同 id 的旧副本被新中枢续写 | `seatRefusal` 对已是副本的 room 一律放行, 不看副本属于哪个 `hubId` | **有缝** → 改为副本 `hubId` ≠ 当前中枢就拒 |
| 签名 / 码 / 审批 | 节点密钥只对一个 `hubId` 握手; `/attach` 码只在签发它的中枢兑换; 审批留在节点本地 (§7.4), 不随链路转给第三方 | 不传递 |

**收紧 (合 main 前, 随步骤 4–5 修)**: 中枢侧四个入口 —— 入座判定、`seatsOf`、下行 `ids`、上行 `hubWrite` —— 一律只看本地 room (`localRoomIds` / `!replicaTable.is`), 副本 room 当 `room-refused`「这是本部署作为节点拿到的只读副本, 不能再转给下游入座」, 判在 upsert 远端记录**之前**; 节点 `seatRefusal` 对 `hubId` 不符的副本拒绝。这样「一跳」由代码显式守住, 不靠「恰好写不进去」。

### 8.9 无感入座 (已做, 2027-01-02; 落地细节见本节末各「落地」段与「评审修正」)

> z 原意: 用户在中枢 bot 配好自己的部署 (`/attach`) 之后, 不用每次在节点上 `corps seat`; 该用户名下的成员进了它本来就该在的 room 就能被点名。**信任边界不变**: 主人模型、`/attach` 码、`seatAdmission` 都照旧, 少的只是「节点上敲一条命令」这一步。不是放开自动入座任意 room。

**触发只有一种: 主人本人在中枢的绑定 room 里点名自己节点上的成员** (`.foo`)。这就是 §7.5 原本写的「主人在群里说 `.foo`」、§8.7-5 推后的那条。其余都不触发: 别人点名 `.foo` 照现状只落一行提示 (`mentionRoute` 的 remote 分支; 阶段 3 改成向主人开 `need`); 主人在群里只是说话、不点名, 不把他的成员全拉进来; 中枢不主动给节点成员找 room。

**怎么做**

1. **节点预登记可入座成员** (hello 里加 `seatable: [{uid, name, description, tier}]`): 节点按本地开关 `nodeLink.autoSeat` (缺省 `true`; 可写成员名白名单) 列出自由成员 (无 `ordinal`, 与 `corps seat` 同一套 `localSeatRefusal`)。中枢对每个 uid 走 `judgeSeat` 的 uid 归属与取名 (撞名 `-N`, 回 `rename`), 建远端记录但**不进任何 room** —— 名册里就能看到「.foo @节点 · 主人」。已入座过的成员本来就有记录, 这一步对它是幂等刷新。
2. **中枢 inbound 点名处**: `mentionRoute` 没入座分支里, 若 ① 这行的作者 principal == 该远端记录的 `owner` (登记表里的, 不是节点自报), ② `seatAdmission(room, owner)` 通过 (主人是该 room 的人类成员 / 运营者; 单聊只许主人自己的), ③ 该 uid 在节点最近一次 hello 的 `seatable` 里 —— 中枢在**落这行之前**同步写 `join{role:"remote", via:"mention"}` + 系统行「.foo 远端入座 @节点 (主人点名)」, 然后按已入座走 (routed = 它, 开账)。同步写 join 是关键: `row.wake` 在 append 时由 `judge` 算, 先入座这行的唤醒才带上它; 要是先落行再等节点回话, 点名那一句就叫不醒人。
3. **节点跟上**: 中枢在 pull 回包里带本节点 uid 的在座 room 变化 (`seatsOf` 现在只在 hello ack 里给), 节点下行把「中枢说我在座、本地还没副本」的 room 记进 `node-seats.json` 并开副本从 `n=0` 拉 —— 节点的在座表从「本地命令写」改成「以中枢为准」。节点本地有同 id 的非副本 room (极少: 节点自己也有 bot 在同一个群) → 上报 `seat.decline`, 中枢写 `leave` + 一行提示, 不静默。
4. **链路断着时被点名**: 远端记录在、节点不在线 → 仍同步入座 (账本单写者在中枢, 不需要节点在场), 行照落、duty 照开, 唤醒等链路恢复后按游标补 (断链 = 未知, 依赖步骤 6 的 `remote` 标记, 不被 overdue / stale-gc 清掉)。

**没变的边界**: 节点主人仍由 `/attach` 码的发码人决定; 入座准入仍是 `seatAdmission`; 节点可以关掉 `autoSeat` 回到只许 `corps seat`; 离座仍是 `room_leave` / `corps detach` / `revoke`。新多出的只有「主人在群里的一句点名」等价于「主人在节点上 `corps seat`」—— 两者本来就是同一个人的同一个意图, 前者的身份由中枢 bot 认证 (飞书 / 企微的 user id), 与节点主人模型依赖的信任 (§7.4 第一条: 节点本来就信中枢转述主人的话) 一致, 没有扩大。

**落地: 第 3 点 + s4 (2027-01-02, `.SamUnderwood0`, wt/seat-authority)**
- **在座表以中枢为准**: 中枢 `rows` (与 hello ack) 带 `seats` 全量, 出自 `node-feed` 的入座缓存 (`seatTable`, 只在缓存的 room 里查, 不全量扫目录)。节点下行每收一帧 `rows` 先按它改 `node-seats.json` (`shared/node-seat.ts` `reconcileSeats`, IO 在 `daemon/node-seat.ts` `createSeatAuthority.applySeats`), 再套 op: 新座位调 `seated` 解冻 / 清跳过 (下一轮游标带上, 没副本的 `n=0` 起拉), 中枢没了的座位去掉 (副本随后照 `gone` 冻结)。并发的 `corps seat`: 以 `pull` 发出时刻为界, 之后本地新记的座位不被这一帧删。本地有同 id 非副本 room **或属另一个中枢的副本** (`seatRefusal`) 都发 `seat.decline{why:"local-room"}` —— 后者设计没写, 同理: 节点跟不了这个 room 的账本, 留着中枢就一直当它在座。
- **节点成员退役 → 中枢离座 (s4)**: 检测只在一处 —— busy 上报那一拍 (`createBusyReporter.seatedUids` = `createSeatAuthority.sweep`, 链路 up 才跑, 5s 一拍): 座位表里的 uid 按 `retireReason` (名册没了 / `endedAt` / `localSeatRefusal` / 本机是远端记录) 判退役, 发 `seat.decline{why:"retired"}`, 不再进 busy 快照。没有在 `stop_wizard` / forget 各入口挂钩: 5s 一拍已够, 入口多处 (分身结束 / 冷回收 / memory steward …) 漏一个就漏报, 一处扫描兜全部; 断链期间退役的恢复后第一拍补发。名册没就绪时不判 (否则全当退役)。
- **上行**: `seat.decline` 走上行队列的 write lane (先落盘再发、同键重发、严格串行), 队列重启后从盘上重建「已提交未结」集合, 同一个座位不重复进队。
- **没做**: 中枢对 local-room 离座后不记「这个节点拒过这个 room」—— 主人再点名 (§8.9-2) 会再入座、节点再拒一次 (每次一行提示)。

**改动量 (估)**: 约 1.5–2 人日, 新增 ~400–600 行 (含测试)。`shared/node-link.ts` hello 字段 + 校验 (~40) · `shared/node-seat.ts` 预登记判定、自动入座条件纯函数 (~80) · `daemon/node-seat.ts` / `node-attach.ts` hello 处理与预登记 (~80) · 中枢 inbound 点名处同步入座 (~60) · pull 回包带在座变化 + 节点下行以中枢为准 (~100) · `seat.decline` 帧 (~40) · 测试 (~200)。依赖步骤 6 (断链未知) 先落; 放在步骤 8 之后, 不动已上线的链路。

**落地: 第 1 点 预登记 (2027-01-02, `.RoseTaylor0`, wt/auto-seat)**:
- 节点开关是 **`daemon.nodeLink.autoSeat`** (`true` 缺省 · `false` · 成员名白名单 `string[]`, 大小写不敏感、可带点; hot, 下次 hello 现读)。列表 = 名册里的自由成员过 `localSeatRefusal` (分身 / `.me` / perceptron / 没 uid 的滤掉) 再去掉本部署作为中枢时的远端记录 (`shared/node-seat.ts` `seatableOf`), 至多 200 个。`false` = hello 带**空表** `seatable: []` (评审修正: 原先不带, 中枢就留着以前报过的标记, 关了开关主人点名照样入座; 空表让新中枢清掉全部标记, 老中枢忽略这个字段)。名册没就绪时才不带。
- hello 另带 `avoid` (本机不可入座身份的名字): 中枢给新成员挑名时避开 `中枢现有名 ∪ avoid ∪ 本帧其余成员的节点名`, 逐项累积已挑的名 (`planSeatable`) —— 同一帧两个成员不会挑到同一个 `-N`, 节点就地改名也不会再撞。
- 中枢 (`daemon/node-seat.ts` `preregister`, frameRoute 的 hello 处理里先于 `seatsOf` 调): uid 属别的节点 / 是中枢本地成员 = 跳过 + warn 日志, 不进 ack; 新的建远端记录 (target `node:<nodeId>/<uid>`, owner 取 `nodes.json`), 已有的刷新描述 / 档位 / owner; 都落**持久标记 `seatable: true`** (`WizardRecord.seatable`), 不写任何 room 行。本节点这次没列的远端记录清标记, 记录本身不删 (已入座的照旧在座, 没入座的留在名册)。hello 不带 `seatable` = 不动标记。预登记抛错只记日志, hello 照常 ack (不带 `seatable`)。
- ack 回 `seatable: [{uid, name, renamed}]` (只列收下的); 节点 `applySeatable` 对名字不同的就地 `wizards.rename` (不换会话键, 与 `seat.res renamed` 同效)。`seats` 同一拍算, 所以预登记过、没入座的成员也会以 `rooms: []` 出现在 `seats` 里。

**落地: 第 2 / 4 点 主人点名自动入座 (2027-01-02, `.RoseTaylor0`, wt/auto-seat)**:
- 判定是纯函数 `shared/node-seat.ts` `mentionSeatVerdict`, IO 在 `daemon/node-seat.ts` `createHubSeat().mentionSeat`, `daemon/index.ts` humanLine 在 `mentionRoute` **之前**调 (成立 = 当作已入座传给 mentionRoute, 之后开账 / `to` / 唤醒与已入座完全同一条路)。条件全部成立才入座: 这句显式点了名 (`named !== false`; 老入站不带 = 按点了名) · room 不是副本 (`isReplica`, §8.8 一跳) · 远端记录带 `seatable` 标记 · 节点仍在 `nodes.json` 且未撤销 · 行作者 `principalOf` == 登记表的 `owner` (不看记录上缓存的 owner、不看节点自报) · `seatAdmission(room, owner)` 通过。
- 准入的「人类成员」把**正在说这句话的主人**算进去: 主人第一次在群里开口就点名也能入座 (这行随后就落, 与「在里面说过话」同义)。单聊仍只许主人自己的。
- 写的是 `join{role:"remote", via:"mention", by: 主人}` + 系统行「`.foo 远端入座 @<label> (主人 <owner> 点名)`」, 都先于这句人话落账; 随后 `to` = 它, judge 算 `row.wake` 时已有它。点名第一次发生在单聊、room 还没开时, 先 `ensureRoom(base, base)` (与随后那次等价)。
- 不成立 (别人点名 / 不点名 / 非 seatable / 准入不过 / 副本 / 节点撤销) 一律照旧落 `REMOTE_MENTION_NOTE`, 文案补了「由它的节点主人本人在这里点名它即可入座 (节点开着 autoSeat), 或在节点上 corps seat」。
- 第 4 点: `mentionSeat` 不看链路, 断着也照样入座、开账; 唤醒等链路恢复按游标补 (断链 = 未知, 步骤 6)。

**评审修正 (2027-01-02, 白板评审 `.TessVance0` 五条, 合并头 643e8e59 之后)**:
- 关开关清标记: 见上「第 1 点」—— `autoSeat: false` 报空表。
- **节点改名为准**: 已有远端记录、节点名与中枢名不同 (节点上 `wizard_whoami({name})` 改过) 时, 中枢以节点名为准改自己的记录 (`planSeatable` 避开除它旧名以外的名字; 被占才退 `-N` 并回 `renamed`)。原先回中枢旧名 + `renamed`, 每次 hello 都把节点上的改名悄悄改回去。`seat.req` 仍沿用中枢已定的名字 (主动入座, 老行为)。
- **点名入座不丢人话**: `mentionSeat` 在落人话之前同步调, join 写不成 = 当没入座 (照旧落提示), 系统行写不成只记日志; index.ts 外层再包一层 try/catch。
- **decline 不堵队头**: 见附录 A.2 `seat.decline` 的 `write-failed`。
- **墓碑**: 中枢删远端记录 (revoke / retired decline) 先在 `<stateDir>/node-tombstones.json` 记 `uid → 原节点`; 别的节点再用这个 uid 预登记 / `corps seat` 一律 `uid-taken` —— 否则它能以该 uid 读到原成员离座前的账本 (下行按「本节点 uid 的 leave 为止」给 op), 旧行也按 uid 显示成新主人的名字。原节点认回自己的 uid 照常。墓碑不过期 (uid 是 48 位随机, 不复用)。 节点换了钥匙就是新节点 (新 nodeId): 它原来那些成员的 uid 在中枢一律 `uid-taken`, 要恢复只能手改 `<stateDir>/node-tombstones.json` (删掉这些 uid 的条目)。

### 8.10 无 tailnet 的多人接入 (已做, 2027-01-02; 落地见本节末「t1 落地」与「边界检查表」)

> z 原意: 多人各自的节点在公网 / 动态 IP, 不走 tailnet (本机 ↔ mac 也不走)。明文承载只要不抬高门槛 (不要域名 / 证书 / 账号 / 装 VPN / root) 就先接受, 不强上 https; 但「握手后帧不逐帧签名」必须修。下面把安全放进应用层, 用户看到的仍是 `/attach` → `corps attach <中枢> <码>` 两步。

**1. 来源闸: IP 白名单不再是主闸**
- 新开关 **`svr.nodeLink.public`** (缺省 `false`; 热, svr 热载模块现读)。`false` = 现状 (本机直连 + `allowFrom`); `true` = `/node/link`、`/node/redeem`、`GET /node/hubkey` 对任意来源开放 (含经反代的 —— 安全靠下面的应用层加密, 不靠来源)。`allowRemote: true` 改为 `public: true` 的旧名 (读侧兼容, 描述标 deprecated)。
- `allowFrom` 降为可选加固: `public` 开着且 `allowFrom` 非空 = 非本机来源还要命中它 (按 socket 对端地址; 经反代时写反代地址)。
- **不是本机直连就必须走加密链路 (v2)**: 明文 v1 只剩「`public` 关、socket 是 loopback 且不带转发头」这一种 (评审修正: `public` 开着时本机来的 v1 也拒, 见「t1 落地」); 其余 v1 握手 / 明文 redeem 一律拒 `insecure` (HTTP 426, retry=否, 提示升级节点 corps)。`allowFrom` (tailnet) 来源也一样 —— 不再有「加密交给承载网」的例外。
- 认证仍是现有的: `/attach` 码 (单聊签发、一次性、10 分钟) + 节点 ed25519 握手签名 + 握手限频 (每 (来源, id) ≤10/分、每来源不同 id ≤5/分) + unknown-node 负缓存 + daemon 兑换限流 / 熔断。

**2. 应用层加密 (握手派生会话密钥, 逐帧 AEAD; 含「码带中枢公钥指纹、节点钉住、帧加密」, 一起做)**
- **中枢静态钥**: X25519, `<daemon stateDir>/hub-link-key` (PEM pkcs8, 0600; 谁先用谁以 `wx` 建, 并发安全), daemon 与 svr 读同一个文件。指纹 `hubFp` = `base64url(sha256(raw 公钥))` 前 22 字符 (128 bit)。`GET /node/hubkey` (svr, 过来源闸) 回 `{pub, fp}`。
- **码带指纹**: `/attach` 回执的命令改成 `corps attach <中枢> <短码>.<hubFp>` (仍是一个 token, 复制粘贴不变); 单聊是可信通道, 指纹随码到节点。
- **兑换加密 (sealed redeem)**: 节点先 `GET /node/hubkey`, 核 `fp` 与码里的一致 (不一致 = 停, 不发码), 再以临时 X25519 对中枢静态钥做 ECDH, `POST /node/redeem {v:2, kx, box}` —— `box` = AES-256-GCM 封的 `{code, pubkey, label}`; 回包同样封。svr 拆封后照旧转 daemon (daemon 路由不变), 再封回包。窃听者看不到码, 中间人换不了节点公钥 (换了就拆不开)。节点把中枢公钥钉进 `node-link.json` 的 `hubKey`。
- **链路握手 v2**: `x-corps-link-v: 2` + 新头 `x-corps-node-kx` (节点临时 X25519 公钥); 签名规范串 = `corps-link` / `2` / nodeId / hubId / ts / nonce / kx / hubFp / `GET /node/link`。svr 验完 (同 v1 全套) 取临时钥, 101 回包带 `x-corps-hub-kx`。会话钥 = HKDF-SHA256(ECDH(节点临时, 中枢静态) ‖ ECDH(节点临时, 中枢临时), salt = sha256(规范串)), 按方向派生两把 (`n2h` / `h2n`)。只有握着中枢静态私钥的一方算得出 (节点据此认中枢, 假中枢发不出能解的帧 —— 伪造 rows / 审批点击不可能); 中枢临时钥给前向保密; 节点临时公钥在签名里, 换不了。
- **帧**: v2 连接上每帧是 WS **二进制**帧 = 8 字节大端计数器 ‖ AES-256-GCM 密文 ‖ 16 字节 tag, nonce = 4 个 0 字节 ‖ 计数器, AAD = 方向标签; 明文就是 A.2 的 JSON 帧, 一字不改。计数器每方向从 1 起、必须恰好 +1 —— 篡改 / 重放 / 乱序 / 截断插入一律以新关闭码 **4005 `bad-box`** 断开 (退避重连)。v2 连接上的文本帧 = 协议错。加解密在 svr 与节点链路客户端两端, daemon 的 `/node/frame` 不变。
- **取代在 hello 之后**: 同节点新连接要等它的首帧 hello 解密、验过才取代旧连接 —— 60s 内截获重放的握手 (svr 重启清了 nonce 表) 算不出会话钥, 不能再把真节点挤下线。
- **钉住与迁移**: 节点有 `hubKey` 就只认它 (中枢回的公钥对不上 = `hub-key-changed`, 停下要重新 attach)。本版之前 attach 的节点 (没 `hubKey`) 第一次连时 TOFU: `GET /node/hubkey` 钉住并在 `/status` 标 `hubKeyPinned: "tofu"`、日志 warn; 之后与新 attach 的同样。中枢 URL 是 loopback 且中枢是老版本 (没有 `/node/hubkey`) 时才退回明文 v1。

**3. 多人场景 §8 边界检查表** (每行一个测试, 写进本节「落地」): 主人 = 发码人 (节点自报的 owner 不作数) · 一个主人碰不到别人的节点 / room / 审批 (seat / seen / write / decline / busy / card.* 全按登记表的 nodeId ↔ uid ↔ owner 校验) · 一跳不传递 (§8.8) · 节点之间不直连、中枢不转 A 节点的东西给 B 节点 (同 room 的账本行除外) · 限频防滥用 (握手 / 兑换 / 签发) · 撤销即时生效 (握手层 ≤5s, 在线连接 ≤15s, 队列里的上行帧撤销后一律拒)。

**4. 文档**: 附录 A.1 / A.2 / A.5 按上改 (tailnet 不再是前提; A.5 改写为「应用层加密」); `docs/guides/usage.md` 的节点接入写「公网接入」(中枢开 `public`、放通 svr 端口、发 `/attach`、节点一条命令); 跨机验证用中枢公网地址, 不用 tailnet 地址。

**步骤**: t1 链路加密 + 来源闸 + sealed redeem + 钉住 (一条线, 改 `shared/node-link.ts`、新 `shared/link-crypto.ts`、`svr/node-link.ts`、`daemon/node-link-client.ts`、`cli/node-link.ts`、`shared/node-attach.ts`、config) · t2 §8 边界检查表 + 补测试 (与 t1 并行, 只动 tests 与各判定点的小修) · t3 文档 + CHANGELOG + 跨机 (mac 经公网地址) 实测。

**t1 落地** (2027-01-02, `.VictorXu0`; 测试 `tests/node-link-crypto.test.ts`, 另改 `node-link` / `node-attach` / `node-review` 三个测试; 含评审 `.XavierZane0` 之后的修正):
- **来源闸** (`shared/node-link.ts` `remoteAllowed` / `plainAllowed` / `nodeLinkGate`): 本机直连 (loopback 且无转发头) 过闸; `public` 关 = 另收 `allowFrom` (带转发头的不看); `public` 开 = 任意来源, `allowFrom` 非空时非本机直连的要 socket 对端命中它。svr 读 `public || allowRemote`。**明文 (v1 握手 / 明文 redeem) 只在 `public` 关且本机直连时收**; `public` 开着时本机来的也拒 `insecure` —— L4 隧道进来的在 svr 看来就是本机 (A.1)。`insecure` 判在头解析之后、限频与查钥之前 (不打 daemon); `GET /node/hubkey` 也过同一道闸 (svr `app.ts` 路由)。
- **握手限流只记失败的**: (来源, id) 一分钟失败 ≥10 次、每来源一分钟失败过的不同 id >5 个 = 超限; 验签通过的握手不计数。超限时: 查钥缓存里这个 id 上次的回答是 ok (不论多旧) 就照常 `keyOf` (自带 5s 缓存, 每个已知 id 至多每 5s 打一次 daemon) 再验签, 验过放行; 没回答过 ok 的 (未登记 / 撤销后缓存已删) 直接 rate-limited, 不打 daemon —— 经反代共用一个来源时, 窃听者拿明文头里的 nodeId 刷失败刷多久都挤不掉真节点, svr 重启后一批节点经同一反代重连也不撞「不同 id 数」(重启后要先有一次未超限的 ok 查钥)。每个 (来源, id) 只留最近 10 个失败时间戳。
- **`shared/link-crypto.ts`**: 中枢钥建法是「写临时文件 (`wx`, 0600) → `link` 到 `hub-link-key`」, 比直接 `wx` 写目标多一步, 为的是并发读方永远读不到半个文件; 文件系统不支持硬链接 (EPERM / ENOTSUP / EXDEV …) 时退回直接 `wx` 写目标。解不出 = 抛, 不悄悄换钥; 读到权限比 0600 宽 = warn 并 chmod 回 0600 (不查 owner)。svr 经 `loadConfig().daemon.stateDir` 找这个文件, **按 mtime 重读** (删钥轮换后跟上 daemon, 不等热载), 读不到的 warn 每分钟至多一次; daemon 签发 `/attach` 时 loadOrCreate, 读不出 = **拒发** (503, 说明原因), 回执总带指纹。HKDF `info` = `corps-link v2 n2h` / `corps-link v2 h2n`; GCM nonce = 4 个 0 ‖ 计数器 (每方向一把钥, 计数器不回绕 —— 2^64 帧)。
- **sealed redeem**: 节点临时 X25519 × 中枢静态钥 → HKDF (salt = `sha256("corps-redeem\n" ‖ kx ‖ "\n" ‖ 中枢公钥)`) 派生请求 / 回包两把钥, `box` = base64url(12 字节随机 iv ‖ 密文 ‖ tag), AAD `redeem-req` / `redeem-res`。svr 拆不开回**明文** `400 bad-box` (对方本来就解不开封的); 拆开之后 daemon 的任何回答 (含 401 / 429 / hub-down) 都封回去。节点对 sealed 请求只认封着的成功包, 明文 `ok:true` 当被骗拒掉。
- **握手 v2**: 头 `x-corps-node-kx` / 101 回 `x-corps-hub-kx` (ws `headers` 事件, 按 req 记在 WeakMap)。规范串里的 `hubFp` 是节点钉住的指纹, 中枢拿自己的指纹验签 —— 钉的不是这把钥 = `bad-sig`; 节点收到 v2 的 `bad-sig` 后问一次 `/node/hubkey`, 对不上就把 `lastError` 改写成 `hub-key-changed` (明文问到的, 仍是长退避, 见下; 真换了钥要重新 attach)。帧 JSON 的 `v` 仍是 `1` (A.2 帧格式没变, 版本号只在握手头上升到 2) —— 偏离 A.2「`v` 与握手版本相同」的字面, 为的是 daemon `/node/frame` 一字不改。
- **取代在 hello 之后**: v1 / v2 同一条路 (以前 v1 是升级即取代); 没 hello 的连接不进连接表、不报在线快照, 10s 超时照旧 4002。
- **节点**: `node-link.json` 多 `hubKey` + `hubKeyPin: "code" | "loopback" | "tofu"` (码核过 / 本机中枢码无指纹 / 第一次连时信的), `/status` 的 `nodeLink` 带 `hubKeyPinned` 与 `linkV`。TOFU 钉钥前重读文件核 mtime 与内容 (CAS): 取钥期间 `corps attach` 写了新配置就放弃这次钉钥、按新配置重来; 自己写完把 mtime 记成已看过, 不触发自己重连。没钉钥时只在「中枢 URL 是 loopback / localhost 且 `/node/hubkey` 回 404」时退回 v1; 非本机 404 = `hub-too-old` (长退避)。`corps attach` 码不带指纹且中枢非本机 = 拒, 要显式加 `--tofu` 才放行 (stderr 两行警告要人核对指纹)。
- **v2 上没认证的「停下」信号只长退避** (节点 `node-link-client.ts`): WS close 帧与升级前的拒连回包都不在 AEAD 里, 中间人写得出。所以 v2 上 4001 / 4003 只在先收到过**加密的** `error{code: revoked | superseded}` 时才停 (svr 在快照点名撤销、同节点取代时都先补发这一帧; forward 那条路本来就先发); 裸的 4001 / 4003 按普通断线退避重连。升级前 retry=否 的明文拒连 (含 `insecure` / `bad-sig` / `revoked` / `unknown-node` / `remote-refused` / `bad-version`)、bad-sig 后问到的 `hub-key-changed`、没钉钥时明文的 `hub-too-old` 一律不进 `stopped`, 改长退避 10–30 分钟 (带抖动), `/status` 的 `lastError` 照实写并带 `unauthenticated: true` 与「未经认证, 长退避」; 改 `node-link.json` / 重新 attach 立即重来。中间人只能在场时拖住, 走了自己恢复。代价: 真被撤销的节点不再停在 stopped, 而是每 10–30 分钟握一次手 (拿 403 revoked)。v1 (只剩本机老中枢) 照旧停下。
- **遗留**: 不支持硬链接的文件系统上退回直接 `wx` 写中枢钥不是原子的 —— 并发读者可能读到半个 PEM 而抛 (svr 下次重试, daemon 这次签发回 503); 写到一半崩了会留下坏文件, 要人手删 (tmp 与目标同目录, EXDEV 实际碰不到)。TOFU 的 CAS 在重读与写入之间不是原子的 (几个系统调用的窗口)。
- **已知风险 (不修)**: ① 经反代时 svr 转给 daemon 的限流地址是 socket 对端 (= 反代地址), daemon 的每 IP 兑换限流被所有经反代的人共用一个桶; ② `public` 下任何人都能拿公开的 `/node/hubkey` 把乱码封成 sealed redeem (拆得开), 打到 daemon 计兑换失败, 全局熔断一触发就作废全部未兑换的码并通知发码人 —— 公网上谁都能让 `/attach` 暂时失效。这是防码被暴力猜的代价 (熔断宁可误伤也不放猜码)。

**落地: 边界检查表 (t2, 2027-01-02, `.WendyYoung0`, wt/multi-owner)**: 行号相对 `src/`, 为 e11e65e0 + 本次修复。新测试 `tests/node-multi-owner.test.ts` (下表「MO §n」) 用两个主人 (alice / bob) 各以自己的 `/attach` 码接节点 A / B 到同一中枢, 中枢侧真 `frameRoute` + hubSeat / feed / write / cards / busy 逐帧验越权; §9 一段是真 svr 升级口 + 假 daemon。帧在 daemon 一律先过 `keyLookup(nodeId)` (`daemon/node-attach.ts:293`), nodeId 只来自 svr 连接的握手 (`svr/node-link.ts:183`, 帧体自报的不看)。

| 边界 | 守在哪 | 测试 |
|---|---|---|
| 主人 = 发码人: redeem 体里的 `owner` 不收 | `daemon/node-attach.ts:219` (owner = 兑换出的签发人) · `:163` | MO §1 · `node-attach` |
| 同一把钥匙拿别人的码不改主人 | `shared/node-registry.ts:97` (`owner-mismatch` 409) | MO §1 · `node-attach` (纯) |
| hello / seat.req / card.send 自报的 owner 不作数 | hello ack 取登记表 `daemon/node-attach.ts:305`; 远端记录 owner `daemon/node-seat.ts:109` (seat) · `:165` (预登记); card.send 按登记主人发 `daemon/node-card.ts:97` | MO §2 / §3 / §7 · `node-card` a |
| seat.req / hello.seatable 认领别的节点的 uid | `shared/node-seat.ts:103` (judgeSeat) · `:202` (planSeatable) → `uid-taken`; 删过的 uid 有墓碑 `daemon/node-seat.ts:82` / `:86` | MO §2 / §3 / §8 · `node-seat` · `node-seatable` |
| 新远端记录不许认领中枢账本里出现过的 uid (被 forget 的成员 / 副本里上游的成员; **已守住**, 第二次修复) | `daemon/node-seat.ts:83` (existingOf: 名册 → 墓碑 → `knownUid`) · `createKnownUid` `:52` (活 room 查 fold 缓存的 everMembers, 归档 room 查索引 `everWizards` `daemon/room-archive.ts:77`, 不解档; 只有新 uid 才扫, 命中永久记住) · 接线 `daemon/index.ts:4801` | MO §8b / §8c |
| 入座准入: A 的主人不在的 room 不给 A 入座 | `shared/node-seat.ts:85` (seatAdmission; 单聊只许主人自己的) | MO §3 · `node-seat` |
| 主人点名自动入座只认本人节点的成员 | `shared/node-seat.ts:232` (作者 == 登记表 owner) · owner 取未撤销登记 `daemon/node-seat.ts:194` / `daemon/index.ts:4796` | MO §4 / §8 · `node-automention` |
| seen 只许本节点 uid、本节点在座的 room | `daemon/node-feed.ts:205` → `shared/node-replica.ts` judgeSeen (`uidNode` ≠ nodeId = `not-seated`) | MO §6 · `node-downlink` (纯) |
| write 的 `as` 必须是本节点在该 room 入座的成员, 作者按 `as` 重写 | `daemon/node-write.ts:105` · 幂等键按 nodeId 隔开 `:92` | MO §6 · `node-uplink` |
| seat.decline 退不了别的节点的座位 | `daemon/node-seat.ts:218` (`not-yours`) | MO §6 · `node-seat-authority` |
| busy 帧里别的节点的 uid 丢掉 | `shared/node-busy.ts:28` (busyEntryOf) | MO §6 · `node-unknown` |
| card.send 发登记主人的单聊; 就地回话只认本节点的点击 | `daemon/node-card.ts:97` · `:106` | MO §7 · `node-card` a |
| 卡 id 前缀由中枢按发卡节点加, 节点伪装不了别的节点的转发卡 | `shared/node-card.ts:17` (nodeId 定长) + `hubCardOf` | MO §7 |
| 点击闸只认该节点主人 (中枢运营者也不行) | `daemon/node-card.ts:66` (enforced, 无运营者) · `:133` | MO §7 · `node-card` b |
| 点击只送发卡节点; card.update 只认本节点的 clickId | `daemon/node-card.ts:88` (takeFor) · `:172` | MO §7 |
| pull 只给本节点在座的 room, seats 只列本节点 uid | `daemon/node-feed.ts:47` (uidsOf) · `:106` (plan) · 游标里不在座的 room 按本节点 uid 的 leave 为止 (classify `:81`) | MO §5 · `node-review` ① |
| 一跳 (§8.8): 入座 / seen / write / 下行 ids 排除副本 room | `daemon/node-seat.ts:93` · `daemon/node-feed.ts:202` · `daemon/node-write.ts:106` · `daemon/index.ts:4816` (ids = localRoomIds) | `node-seat` · `node-uplink` · `node-automention` · `node-seat-authority` (副本 hubId 不符) |
| 一跳: 下游在 pull 游标里报副本 room (**本次修复**) | `daemon/node-feed.ts:82` (classify 对副本一律 gone 空段) | MO §8b |
| 节点之间不直连 / 中枢不转 A 的东西给 B (同 room 账本行除外) | 上面各行的 nodeId 过滤; svr 每连接一个 nodeId `svr/node-link.ts:183` / `:207` | MO §5 / §6 / §7 / §9 |
| 限频: 握手每 (来源, id) ≤10/分、每来源不同 id ≤5/分 | `svr/node-link.ts:237` / `:238` | `node-link` |
| 限频: unknown-node 负缓存 5 分钟 | `svr/node-link.ts:109` | `node-link` |
| 限频: 兑换每来源失败 ≤5/分; 全局超限熔断 = 暂停 + 作废全部未用的码 + 各发码人知会 | `daemon/node-attach.ts:209` · `:223` | MO §1b · `web-auth` (纯) |
| 限频: `/attach` 签发每人 10/小时; 只在单聊、只许 allowFrom 里的人 | `daemon/node-attach.ts:173` · `shared/node-attach.ts:13` | MO §1b · `web-auth` · `node-attach` |
| 撤销: 握手层 ≤5s (查钥只缓存有效回答 5s) | `svr/node-link.ts:108` | `node-link` |
| 撤销: 在线连接 ≤15s (links 快照回包点名 → 4001) | `daemon/node-attach.ts:382` · `svr/node-link.ts:158` | MO §8 (回包) / §9 (真 svr: 别的节点 hello 触发快照, A 4001, B 不断) |
| 撤销: 之后迟到的 hello / seat.req / seat.decline / pull / seen / write / busy / card.* / detach 一律 403 不落行; svr 收 403 即 4001 | `daemon/node-attach.ts:293` · `svr/node-link.ts:189` | MO §8 · `node-revoke` ③ |
| 撤销: 清理 (离座 + duty canceled + 删记录 + 忙闲 + 待送点击); 在途 pull 醒来只有空段 | `daemon/index.ts:617` · `daemon/node-seat.ts` revoke | MO §8 · `node-revoke` · `node-card` 撤销段 |

**缺口与遗留**: 修了一处 —— 中枢 `pull` 对**游标里报的** room 不看 `isReplica` (§8.8 收紧只排除了 `ids`): 下游节点 Y 在 hello 里预登记一个恰在上游副本 room 成员表里的 uid (本部署名册里没有它, 收得下), 再在游标里报这个副本, 就被当成「离座」(上游有它的 leave = 给到那条为止) 或「在座」(副本已归档、快照里它在座 = 给全量), 拿到上游中枢的账本; 修复后副本一律 gone 空段。第二处 (已守住): A.4 的「入座 uid 只查名册」—— 多人场景下 B 的节点坐进同一 room 后, 下行账本行 (作者、join) 里看得到别人成员的 uid; 那个成员日后被中枢 forget (名册删了, 不是 revoke / retired, 没有墓碑), B 就能拿这个 uid 预登记, 按它的 leave 读到它原先在的 room。现在中枢给**新的**远端记录认 uid (预登记 / seat.req; 本节点已有记录的不算, 墓碑记着属本节点的也照常) 时, uid 出现在任一 room 的 everMembers (含副本) 或归档索引的 `everWizards` 里 = `uid-taken`。剩下的口子: 本版之前归档的 room 索引里没有 `everWizards`, 只能看归档时的 `members` (已离座的查不到), 该 room 恢复 (有新写入) 后才按 everMembers 判。

### 附录 A: 链路协议 v1

> 2026-12-31 步骤 0 契约 (`.DavidHill0`)。本轮 (步骤 0–3) 只实现 `hello` / `ack` / `error` / `seat.req` / `seat.res` / `rename` / `ping` (步骤 2 另加 `detach`); `rows` / `seen` / `write` 只占名, 字段在步骤 4–5 定稿时补进本附录。头名走 `shared/brand-ids.ts` 的 `header()` (写侧只发 `x-corps-*`), 本附录写的是现行名。

#### A.1 连接

- **方向**: 节点外拨, 中枢 svr 承接; daemon 不监听, svr 把帧转成 `POST /node/<op>` 打中枢 daemon 的 unix socket (§8.1-3)。
- **URL**: `ws://<svr host>:<svr port>/node/link` (承载明文即可; 跨机走 v2, 帧在应用层加密, 见 A.5。中枢前面另有 https 反代时 `corps attach https://…` 会拨 `wss://`, 两层加密互不影响)。
- **来源闸与明文** (§8.10): v1 的握手签名防冒充、防重放, 不防窃听 —— v1 连接建立后的帧不加密也不逐帧认证, 所以 v1 与明文 `POST /node/redeem` 只收「`svr.nodeLink.public` 关、socket 是 loopback、不带转发头 (`X-Forwarded-For` / `Forwarded` / `X-Real-IP`)」的本机直连, 其余一律 `insecure`。跨机一律 v2 (A.5)。来源闸本身: `public` 关 (缺省) = 只收本机直连 + `svr.nodeLink.allowFrom` 网段 (CIDR 列表, 热配置, 缺省 `[]`; IPv4-mapped IPv6 来源按 IPv4 匹配, 坏条目忽略并 warn; 带转发头的不看它), 别处 = `remote-refused`; `public` 开 = 任意来源 (含经反代的), `allowFrom` 非空时非本机直连的还要 socket 对端命中它 (可选加固)。`allowRemote: true` 是 `public: true` 的旧名。`<svr host>:<svr port>` 就是 `corps attach <中枢 URL>` 给的那个 base, 节点只存它, 不另配。
- **L4 隧道算本机** (§8.10 评审修正): frp tcp / `ssh -R` / socat / nginx stream 这类 TCP 转发进来的连接在 svr 看来是 127.0.0.1 且没有转发头 —— 来源闸当它本机直连。要经这类隧道对外, 就开 `svr.nodeLink.public`: 开着时 svr 完全不收 v1 与明文 redeem (本机来的也不收), 只剩 v2 加密链路。
- **upgrade**: 标准 RFC 6455 `GET /node/link` + `Upgrade: websocket`; 不用 `Sec-WebSocket-Protocol` 协商版本 (握手头里有), 其余路径的 upgrade 一律 404 后关 socket。
- **身份材料**: 节点密钥对 ed25519, 公钥以 **raw 32 字节的 base64url** 登记 (= JWK `x`, Node 用 `createPublicKey({key:{kty:"OKP",crv:"Ed25519",x}, format:"jwk"})` 导入); `nodeId = "n" + sha256(raw 公钥) 的前 16 位 hex` —— 自证明: 同一把钥匙兑换几次都是同一个 id (`corps attach` 幂等), 换钥匙 = 新节点。`hubId` = 中枢 `daemonSourceOf(stateDir)` (`shared/instance-id.ts`), 兑换时回给节点并存下。

**握手头** (全部必带, 值均为 ASCII):

| 头 | 值 |
|---|---|
| `x-corps-link-v` | 协议版本, 十进制整数: `1` (明文, 只限本机直连) 或 `2` (加密, A.5) |
| `x-corps-node-id` | `nodeId` |
| `x-corps-node-ts` | 节点当前 unix 毫秒, 十进制 |
| `x-corps-node-nonce` | 16 随机字节的 base64url (22 字符), 每次握手新取 |
| `x-corps-node-sig` | 对下面规范串的 ed25519 签名, base64url (86 字符) |
| `x-corps-node-kx` | 仅 v2: 节点临时 X25519 公钥 (raw 32 字节 base64url); 中枢 101 回包带 `x-corps-hub-kx` (中枢临时公钥)。v2 规范串另加 kx 与 hubFp 两行, 见 A.5 |

**签名覆盖的规范串** (UTF-8, `\n` 分隔, 末尾无换行; 任一字段含 `\n` 即拒):

```
corps-link
1
<nodeId>
<hubId>
<ts>
<nonce>
GET /node/link
```

带 `hubId` 是为了让一次握手只对一个中枢有效 (同一节点接两个中枢时, 一个中枢转播不了它的握手给另一个); 带方法 + 路径是为了以后新开端点时旧签名不能挪用。

**验签** (svr 热载模块 `src/svr/node-link.ts`, 公钥与状态经 socket `GET /node/key?id=` 取, 只缓存有效回答 5s, 与 `/web/who` 同形; 撤销在握手层最迟 5s 生效, 但 `hello` 帧会经 daemon 再认一遍节点 (已撤销 = `error{revoked}` + 4001), 已在线的连接由 svr 的在线快照回包点名断开 (见下 svr ↔ daemon), 最迟 15s): 版本 → 头齐全且合形 → 节点已登记 → 未撤销 → `|now − ts| ≤ 60s` → nonce 在 120s 内未见过 (svr 内存表, 进程重启清空; 60s 时窗兜住重启后的重放) → 签名。比较全用常数时间 (`secureEqual`)。

**拒连**: upgrade 前直接回 HTTP 状态, 头 `x-corps-link-reject: <code>`, body `{"ok":false,"code":"…","reason":"人话"}`。节点按 `retry` 列决定退避重连还是停下报人:

| code | HTTP | retry | 含义 / 节点该做什么 |
|---|---|---|---|
| `bad-version` | 426 | 否 | 版本不认; 回包另带 `x-corps-link-v: <中枢支持的版本, 逗号分隔>`; 提示升级哪一侧 |
| `bad-request` | 400 | 否 | 缺头 / 头不合形 / 规范串字段含换行 |
| `unknown-node` | 401 | 否 | 未登记 (或已被删除); 要重新 `corps attach`。svr 对 daemon 答过 unknown-node 的 id 负缓存 5 分钟 (期间不再问 daemon), 经 svr 兑换成功即清 |
| `revoked` | 403 | 否 | 已被 `corps node revoke`; 节点标记 detached, 不再重连 |
| `bad-sig` | 401 | 否 | 签名不对 (钥匙不对 / hubId 不对) |
| `clock-skew` | 401 | 是 (退避) | 时差超 60s; body 带 `hubTime` 便于诊断 |
| `replay` | 401 | 是 | nonce 重复 (几乎只出现在重放攻击或 bug) |
| `rate-limited` | 429 | 是 | 同一 (来源地址, nodeId) 握手过频 (每分钟 > 10 次), 或同一来源地址一分钟内握手的不同 nodeId > 5 个 (超限的新 id 不打 daemon, 已见过的 id 照常); 按来源分开计, 别处刷某个 nodeId 的握手挡不住真节点 |
| `hub-down` | 503 | 是 | svr 连不上中枢 daemon 的 socket (reload 空窗) |
| `remote-refused` | 403 | 否 | 来源不过闸: `svr.nodeLink.public` 关着时来源不是本机直连、也不在 `allowFrom` 网段里 (带转发头的不看 `allowFrom`); `public` 开着且 `allowFrom` 非空时 socket 对端不在它里面 (A.1); 配好之前重连无用 |
| `insecure` | 426 | 否 | (§8.10) 不是本机直连 (socket 非 loopback, 或带转发头) 却走明文: v1 握手 / 明文 `POST /node/redeem`; 升级节点 corps 走 v2 |

同一节点再次连上 = **新连接取代旧连接** (旧的以 4003 关闭): 半开的 TCP 不会把节点挡在门外。

**关闭码** (连接建立后): `1000` 主动 detach · `1012` svr / 中枢 daemon 重启 (退避重连) · `4001` 已撤销 (不再重连) · `4002` 协议错 (首帧不是 hello、坏 JSON、二进制帧、超限; 退避重连) · `4003` 被同一节点的新连接取代 (不重连) · `4004` 心跳超时 (重连) · `4005` bad-box (§8.10, v2 连接上的密文帧解不开 / 计数器不是恰好 +1; 退避重连)。 帧超过 `maxPayload` 被断 (ws `1009`, 本端收到超限帧时 close 码常是 `1006`, 按 ws 的 error 码认) 退避重连, `lastError.code` 记 `frame-too-large`。节点重连退避: 1s 起 ×2, 上限 60s, ±20% 抖动; 不重连的几种 (拒连码 retry=否、4001、4003) 停下, 原因码写进节点 `GET /status` 的 `nodeLink.lastError`, 改了 `node-link.json` (重新 attach) 才再拨。

**svr ↔ 中枢 daemon** (控制 socket, 一律带 daemon 口令): `GET /node/key?id=` 查钥; 连接内的帧除 `ping` (svr 自己答, 保活不打扰 daemon) 外原样 `POST /node/frame {nodeId, connId, frame}`, daemon 回 `{frames: [...], close?: {code, reason}}` (帧不带 `seq`, svr 按本方序号编), daemon 不可达 = `error{hub-down, retry:true}` (hello 时再以 1012 关); svr 每 15s 及每次连接变化 `POST /node/links {links}` 报在线快照 (整表替换, 45s 没再报 = 不算在线, 中枢 `GET /status` 的 `nodes.links` 由它来), 回包 `{revoked: [nodeId]}` 点名的连接就地 4001 断开; 节点 attach 时的 `POST /node/redeem` 经 svr 原样转给 daemon, 带真实客户端地址头 (daemon 按它限流)。连接表 / nonce 表 / 查钥缓存放 svr 的跨代状态袋 (`SvrState.bag`): 热载换代不断已建立的连接, 同节点取代跨代也成立。

#### A.2 帧

- 每帧一个 WS **文本**帧, 内容是一个 JSON 对象; 二进制帧 = 协议错。单帧上限 1 MiB (`ack.limits.maxFrame` 为准), 超限 = 协议错。
- 公共字段 `{ "v": 1, "type": "<类型>", "seq": <int>, "re"?: <int> }`:
  - `v`: 帧格式版本, 恒为 `1` (v2 链路只是把同样的 JSON 帧装进密文, A.5; 握手版本 2 不改帧格式); 不是 1 = 协议错。
  - `seq`: 发送方本连接内从 1 起严格递增 (两个方向各数各的, 重连归 1)。它只用于配对请求与回答、发现乱序, **不是**账本游标、不跨连接。
  - `re`: 回答的是对方哪一帧的 `seq` (只在 `ack` / `error` / `*.res` 上出现)。
- 未知 `type` → 回 `error{code:"unknown-type"}`, 连接不断 (向前兼容); 未知字段忽略。
- 每个请求帧都有且只有一个回答 (`ack` / 对应的 `*.res` / `error`); 回答超时 30s 视作链路坏, 关连接重连 (4004)。

| type | 方向 | 字段 (除公共字段) | 回答 | 说明 |
|---|---|---|---|---|
| `hello` | N→H | `node: {nodeId, label, corps}` (`corps` = 节点 corps 版本) · `cursors?: {[room]: n}` (步骤 4 用, A.3) · `seats?: string[]` (节点认为已入座的 uid) · `seatable?: [{uid, name, description?, tier?}]` + `avoid?: string[]` (§8.9-1 预登记: 节点按 `daemon.nodeLink.autoSeat` 列出的可入座自由成员, 与本机其余不可入座身份的名字; 不带 = 照旧) | `ack` | 必须是节点发的第一帧, 否则 4002。`nodeId` 与握手头不同 = 4002 |
| `ack` | 双向 | 通用成功回答, 按被回答的帧带载荷; 回 `hello` 时: `hubId` · `owner` (中枢登记的节点主人 principal, 只供显示 —— 节点不得据此授权) · `seats: [{uid, name, rooms: string[]}]` (中枢视角的已入座; 与 `rows.seats` 同一份入座缓存。节点**只按 `rows.seats` 改表** —— 步骤 3 起的老中枢 hello ack 也带 seats, 以 rows 带不带判新老, 老中枢不认 `seat.decline`) · `seatable?: [{uid, name, renamed}]` (§8.9-1: 只在 hello 带了 `seatable` 时回; 中枢收下的可入座成员与中枢定的名字, `renamed` = 节点就地改名, 同 `seat.res`; uid-taken 的不列) · `hubTime` · `limits: {maxFrame, pingSec}`; 回 `ping` 时: `t` (原样带回) | — | |
| `error` | 双向 | `code` · `reason` (人话) · `retry: boolean` | — | 带 `re` = 那一帧失败, 连接不断; 不带 `re` = 连接级错误, 发完即关 (4002) |
| `seat.req` | N→H | `idem` (A.3) · `uid` · `name` (节点现名) · `room` (中枢 room id) · `description?` · `tier?` · `avoid?: string[]` (节点本地别的身份已占的名字, 中枢挑名时一并避开, 节点就地改名才不会再撞) | `seat.res` | 申请让本地成员入座中枢 room。节点先挡分身 (有 `ordinal` 的不发); 中枢验 uid 未被占用 (或已属本节点)、room 存在且允许远端入座 (MVP: 已存在的绑定 room, 不在中枢开 adhoc; 节点主人须是该 room 的人类成员或中枢运营者, 单聊只能是主人自己的)、名字撞名 `pickName` 退 `-N` |
| `seat.res` | H→N | `idem` · `ok` · `uid` · `room` · `name` (中枢最终名) · `renamed: boolean` · 失败时 `code` / `reason` | — | `renamed` = true 时节点就地 `wizards.rename` (不换会话键), 与 `rename` 同效, 不再另发 `rename`。失败码: `uid-taken` / `room-unknown` / `room-refused` / `name-invalid` / `not-seatable` |
| `rename` | H→N | `uid` · `name` · `why: "collision" \| "hub"` | `ack` 或 `error` | 中枢主动改名 (例如中枢本地后来者抢先、运营者改名)。节点改不了 (例如名字非法) 回 `error`, 中枢保留旧名并在日志里报 |
| `ping` | 双向 | `t` (发送方 unix 毫秒) | `ack{t}` | 空闲 `pingSec` (缺省 25s) 发一次; 连续 3 个无回答 = 4004 |
| `detach` | N→H | (无) | `ack`, 随后中枢以 `1000` 关 | 节点主动退出 (`corps detach`): 经已验签的链路来, 中枢据此撤销本节点 (等同 `corps node revoke`, 同一清理: 远端成员离座 + 名下 duty 落 canceled + 删远端记录 + 清忙闲快照); 链路不通时节点只删本地并提示运营者 revoke |
| `pull` | N→H | `cursors: {[room]: n}` (节点各副本已抄到的 op 序号, A.3) · `skip?: [room]` (节点这一轮不要的 room —— 它跳过了, 中枢连在座的也不给; 复核修复加) · `waitMs?` (≤ 20000, 缺省 20000) | `rows` | 下行是**节点发起的长轮询** (步骤 4 定稿): 中枢 daemon 没有推给 svr 的通道 (svr 是它 socket 的客户端), 长轮询保住「一问一答」, 也自带背压 —— 节点抄完上一批才要下一批。节点同一时刻只挂一个 `pull` (中枢也按节点只留一个: 新的来了, 挂着的旧 pull 当场回空 `rows`); `waitMs` 必须小于回答超时 30s |
| `rows` | H→N | `rooms: [{room, from, ops: RoomOp[], rev, gone?, names?}]` · `more?: boolean` · `seats?: [{uid, name, rooms: string[]}]` (§8.9-3; 本节点远端成员的**在座全量**, 出自中枢入座缓存; 有记录没入座的 uid `rooms` 为空; 老中枢不带) | — | 回 `pull`。**`seats` 是节点在座表的真值** (§8.9-3): 节点据它重写 `node-seats.json` —— 中枢说在座、本地没副本的 room 记进去并解冻 / 开副本 (下一轮游标带上, `n=0` 起拉); 中枢没了的座位去掉 (副本照 `gone` 冻结); 这次 `pull` 发出之后本地 `corps seat` 才记的座位保留 (这份 seats 拍在它之前); 本地有同 id 的非副本 room / 属另一个中枢的副本 → 不记, 发 `seat.decline{why:"local-room"}`; 不带 `seats` = 老中枢, 节点保持原表。中枢对本节点**已入座的 room** (它名下任一远端记录是成员) 给 `n+1` 起的账本 op, 原样 (与账本行同一 JSON); `from` = `ops[0]` 的 op 序号, `rev` = 该 room 当前总 op 数。新入座的 room 游标按 0 从头给。都没有新 op 就挂着等, 任一入座 room 有写入或 `waitMs` 到点才回 (可为空)。一次至多 1000 op / 512 KiB (UTF-8 字节), 截断时 `more: true`, 节点立刻再 `pull`。单个 op 序列化后超过 `MAX_FRAME − 64 KiB` 的下发**同序号的占位 op**: 只截 `text` (附「下行截断: 原文 N 字节」), 加 `truncated: true` + `textBytes` (原文字节数), 其余字段照旧 —— fold 出的 seq / id / duty / 成员不变, 节点副本存的就是占位, 全文只在中枢; 没有 `text` 可截的 (card / 判决之类) 照发, 中枢对同一个 op 记一次 error 日志并在 `GET /status` 的 `nodes.oversizeOps` 计数 (以前原样发会被 svr 以 1009 断连, 重连后游标没动又拿同一个 op, 下行连带上行永久停摆)。`cursors` 里此刻不在座的 room 回 `gone: true`, 给多少按 A.6「离座判定」: 账本里有本节点 uid 的 `leave` op = 给到那条 leave 为止 (之后写入的不给); 否则 (从没入座 / 远端记录已删 / 归档了且不在座 / 没有这个 room) 回空段 `{ops: [], rev: 0, gone: true}` —— `pull` 不是读任意 room 的口子。节点冻结已有副本、不再拉; 没有副本的 room 从此不再报游标。`names: {uid: name}` (步骤 5 加) = 该 room 此刻的成员 (wizard) 在中枢的显示名, 节点记进 `node-replicas.json` 渲染中枢成员 (节点名册里没有它们), 也让节点上 `chat_say({to})` 能写中枢成员的名字 |
| `seen` | N→H | `idem` · `uid` · `room` · `upTo` (读到的 msg seq) · `batchAt?` (节点 pump 这一批投递的**名字**: 节点时刻, 同批跨 room 共用; 中枢只拿它对齐同批, 不当时刻比; 评审修复 2027-01-01 加) | `ack {at}` (`at` = 中枢记下的批次时刻, 中枢的钟; 重发 / 同 seq 非补投带 `dup: true`, `at` = 该成员已记的最近一批) 或 `error` (`not-seated` / `room-unknown` / `seen-ahead` / `seen-regress` / `bad-request`, 均 `retry: false`) | 节点 pump 把副本 room 的行贴进远端成员 pane 之后回报; 中枢校验 uid 是本节点的入座成员、room 已入座、`upTo` ≤ 该 room 最大 seq 且不回退, 再由中枢写 `seen` op (`at` = **中枢的钟**: 同一 `(节点, batchAt)` 第一次见到时取中枢 now, 同批别的 room 与重发复用它, 且不早于该成员已记的最近一批; 它随后照常下行)。`upTo` 等于已记游标时只有一种情况要记: 中枢自己核到该成员名下有开着的 assign duty 且 `duty.at` 晚于它已记的最近一批 (已读行被 monitor assign 补投的那一批, 不记就一直补投), 且算出的批次时刻比最近一批新; 核不到一律 dup —— 不看节点的 `batchAt` 判新旧, 节点拿同 seq 换 `batchAt` 刷不出 op (复核修复 2027-01-01, 取代先前的 1s 限频)。**字段名是 `upTo` 不是 `seq`** (步骤 4 实测改, 2027-01-01): `seq` 是公共帧序号, 链路客户端发帧时会覆盖同名载荷 —— 初稿写成 `seq`, 同机实测里读到的 3 到中枢变成帧序号 14 被拒。中枢写的那条下来之前, 节点 pump 用内存里的「已报未回」覆盖层挡重投 |
| `write` | N→H | `idem` · `room` · `as` (作者 uid) · `kind: "say" \| "reply"` · `draft` (MCP 路由已解析好的显式字段: `text` / `re` / `status` / `to` / `for` / …) | `write.res` | 上行 (步骤 5): 远端成员对副本 room 的写。中枢校验 `as` 是本节点在该 room 入座的成员, **作者一律按 `as` 重写** (草稿里自带的 author / origin / sys / silent 之类特权字段丢掉), 再走 `hub.append` —— judge / 镜像 / 唤醒与本地成员同一条路。按 `(nodeId, idem)` 去重 (A.3), 先于入座校验; 落的行带 `idem: "<nodeId>|<idem>"` (幂等表缺行时按它认)。整帧 (按最长 idem / seq 估) 超过 `MAX_FRAME − 16 KiB` 的节点不发, 成员当场拿 413 `frame-too-large`。步骤 5 只开 `say` (无 `file`) 与 `reply`, 其余 op 在节点路由层对副本 room 直接拒 `replica-readonly` |
| `write.res` | H→N | `idem` · `ok` · 成功时 `room` / `id` / `msgSeq` (行的 msg seq; 同 `seen.upTo` 的理由, 不叫 `seq`) / `woke?` / `closes?` / `degraded?` / `duplicate?` / `note?` · 失败时 `status` (judge 的 HTTP 码) / `reason` · 同键重放时另带 `replay: true` | — | 节点 MCP 路由把它原样翻成给成员的回包; 行本身随后经 `rows` 下行进副本 (节点不在副本上先写) |
| `card.send` | N→H | `card` (中立 `Card`, 原 id) 或 `msg: {md}` (前置说明 / 回执 / 拒绝提示; 附件不转) · `room?` (节点本地的发卡去处, 只供日志) · `owner?` (节点以为的主人, 只供日志 —— 中枢**按 `nodes.json` 登记的主人**发, 对不上记 warn) · `clickId?` (只配 `msg`: 就地回在那次点击所在的地方) | `card.sent` 或 `error{bad-request}` | 步骤 7 (A.8)。中枢把卡 id 换成 `nr-<nodeId>-<原 id>`、身份位补 `@<节点 label>`, 用自己的 bot 发到主人单聊 (`dmOfPrincipal(owner)`); 等发完才回 (svr 对它放宽 socket 超时到 10s) |
| `card.sent` | H→N | `ok` · 成功时 `card` (中枢发出的卡 id) / `msgId?` · 失败时 `reason` / `retryable` | — | 节点 CardPort 原样翻成 `SendResult`: 发不出 = 节点审批按现有规则处理 (回落 / 重试 / `card_send_fail`) |
| `card.pull` | N→H | `waitMs?` (≤ 20000, 缺省 20000) | `card.clicks` | 点击的下行: 节点**常挂一个**长轮询 (与 `pull` 分开 —— 点击要在 5s 内送到, 不能排在 rows 的背压后面)。中枢按节点只留一个, 新的来了旧的当场回空; 有待送点击当场回, 否则挂到有点击 / `waitMs` 到点 (空)。svr socket 超时同 `pull` |
| `card.clicks` | H→N | `clicks: [card.click]`, 每条 `{clickId, ref (节点原卡 id), key, selections, actor, at, transport, account?}` | — | = 设计里的 `card.click`。只含**已过中枢点击闸**的点击。节点按 `clickId` 去重 (正在处理的重送不理, 处理完的重送只补一个收口) |
| `card.update` | N→H | `clickId` · `card?` (节点渲染的最终卡, 原 id) | `ack {applied, late?}` (`unknown: true` = 中枢没有这次点击: 已收口 / 过期 / reload 过) 或 `error{bad-request}` | 节点点击处理器改卡时发; **处理完没改卡 (菜单「展开完整命令」之类) 也发一个不带 `card` 的** 收口 —— 中枢据此不等满窗口、不盖中性卡。`late` = 中枢已过等待窗口 (中性卡已改), 照样试改一次 (飞书 / Slack 改得上, 企微超窗改不上) |
| `seat.decline` | N→H | `idem` (A.3; 经上行队列 write lane, 先落 `node-outbox.jsonl` 再发, 重启后同键重发) · `uid` · `room?` · `why: "local-room" \| "retired"` · `reason?` (人话, 只进日志) | `ack {idem, uid, room?, left, already?, dropped?}` 或 `error` (`not-yours` / `bad-request` / `write-failed`: `retry: false`; `not-ready`: `retry: true`, 留在队头重发); 老中枢回 `unknown-type` | 节点拒掉 / 交回座位 (§8.9-3 / s4)。中枢先核 `uid` 的远端记录属本节点 (别的节点的 / 中枢本地成员 = `not-yours`)。**local-room** (必带 `room`): 只退那一间 —— `leaveOps` (名下 duty 落 canceled 叫醒提问方, 人问的转 host) + 一行系统提示「远端离座 @节点: 节点本地已有同 id 的 room」, 不静默。**retired** (不带 `room` = 全部): 节点上该成员已结束 (`endedAt`) / 名册里没了 / 不再可入座 (`localSeatRefusal`) / 在本机是别处的远端记录 —— 中枢按成员结束各 room 离座 (与 revoke 同一个 `leaveRooms`), 删远端记录、清它的 busy 快照条目; 有 room 没写成 = `write-failed` (`retry: false`, 评审修正: 当可重试留在队头会堵住整条 write lane), 记录留着; 节点结掉这一条, 冷却 60s 后由下一次扫描 / 下一份 seats 以新 idem 重新提交补完。幂等靠数据: 已不在座 / 记录已删 = `ack already`, 不再落行。节点收到 retired 的回答 (ack 或 `write-failed` 以外不重试的 error) 后从 `node-seats.json` 去掉它 (期间又不退役了的不动); `write-failed` = 座位照留, 冷却后重发 |
| `busy` | N→H | `uids: {<uid>: {busy: boolean, parked: "card" \| "prompt" \| false}}` —— 本节点在这个中枢**已入座成员的全量**快照 | `ack {n}` (`n` = 中枢收下的条目数); 老中枢回 `error unknown-type` | 忙闲上报 (步骤 6 续, 2027-01-01): 链路 up 时报一次、忙闲一变就报、至少 60s 一次心跳。中枢整份覆盖、只在内存, 只收 `node` = 本节点的远端 uid, 其余条目丢掉不报错; 不走幂等队列, 丢一帧下一帧补上。细节见 A.7 |

后续步骤预计再占的名 (不在 v1 契约内, 加了也不升版本 —— 未知 type 本来就不断连): `leave` (离座, 步骤 8)。`busy` 见 A.7, `card.*` 已在步骤 7 定稿 (上表与 A.8)。

#### A.3 幂等键与游标 (后续步骤用)

- **幂等键 `idem`**: 节点生成, 形如 `<unix 毫秒 base36>-<8 位随机 hex>` (只要求 8–64 位 `[A-Za-z0-9_-]`; 时间前缀只为排查好读)。**生成后先和待发内容一起落进节点的上行队列文件, 再发送** —— 节点重启后重发用的是同一个键。中枢按 `(nodeId, idem)` 存 `{payload 的 sha256, verdict, at}`: 同键同内容 = 原样回上次的 verdict, 不产生第二行; 同键不同内容 = `error{code:"idem-conflict"}`。保留期至少 7 天 (远长于任何重连 / 排队), 落盘形状 (行上字段还是有界表) 步骤 5 定。`seat.req` 同样走它。
- **游标 `n`**: 每个 room 一条, 值 = 该 room 账本里已下行的**op 序号** (1 起, 数的是账本文件里的有效行, 与 `RoomState.rev` 同口径)。不用消息 `seq`: `seq` 只数 msg 行, `join` / `leave` / `seen` / `amend` / `move` / `notice` / `name` 都不占 seq, 按 seq 续传副本会丢这些 op, fold 出来的成员表 / duty 覆盖就和中枢不一样。账本是 append-only + 尾行撕裂丢弃 + 中间坏行整 room 停用 ([room/contract.md](room/contract.md)), 所以 op 序号在中枢侧稳定 (冷 room 归档 / 恢复不改行)。`hello.cursors` 报各 room 的 `n`, 中枢从 `n+1` 起推; 节点副本按收到的顺序 append, 收到的首个 op 序号 ≠ 本地 `n+1` 就丢弃该 room 副本并以 `n=0` 重拉 (不尝试修补)。
- **seen 与游标是两件事**: 游标 `n` 是「副本抄到哪」(节点私有); `seen` 是「成员读到哪」(中枢账本上的 op, 由中枢写)。

#### A.4 遗留 / 跨机前要做

步骤 0–3 评审 (`.RoseVance0`, 2027-01-01) 留下、本轮不改的项, 和打开跨机前必须先做的事放在一起:

- **跨机前必须**
  - **传输加密**: 已做, 见 A.5 (应用层加密: 握手派生会话钥 + 逐帧 AES-GCM + 码带中枢指纹; 不在 svr 里做 TLS, 不依赖 tailnet)。来源闸已把带 `X-Forwarded-For` / `Forwarded` / `X-Real-IP` 头的请求一律当非本机 —— 经反代的部署必须显式放行, 不会因「反代在本机」被静默放行。
  - ~~**握手限频与未知 nodeId 负缓存**~~ (评审 nit 5) 已做 (2027-01-01, 随 A.5 的 `allowFrom`): daemon 答 unknown-node 的 id 在 svr 负缓存 5 分钟 (经 svr 的 `POST /node/redeem` 成功即清该 id, 新节点不用等), 每来源地址每分钟不同 nodeId 上限 5 个 (超了 `rate-limited`, 不打 daemon); 状态在 `SvrState.bag` (`nodeUnknown` / `nodeIdsBySrc`), 热载跨代。
- **遗留 (低风险, 后续步骤顺手做)**
  - **验收证据门只在节点执行** (步骤 5 评审, 2027-01-01): 远端成员 `chat_reply done` 的证据核验 (`shared/evidence.ts`) 由节点按节点自己的配置与工作区做, 核不到的记进 `unverified` 随 write 上行; 中枢的 `evidence: block` 管不到远端成员, 也不复核 `unverified`。要收紧就在中枢 node-write 对带 `unverified` 的 done 按中枢策略判 (block = 拒)。
  - **归档 room 里游标没追到 leave 的节点直接 gone** (步骤 4 复核, 2027-01-01): 离座后 room 又被归档, 节点若还没抄到那条 leave, 只收到 gone 空段 (不为判权限解档), 副本少最后一段。归档要求 room 闲置, 实际很少碰到。
  - **入座 uid 只查名册** (评审 nit 4): `judgeSeat` 判 uid 撞号只看中枢名册, 节点可以拿一个已被遗忘的本地成员的 uid 入座, 账本里旧行的作者 / `seen` 游标就和它对上了。uid 是 48 位随机数, 撞上的概率很低; 收紧办法是再查一遍各 room 的成员表 / `everMembers`。

#### A.5 传输加密: 应用层加密, 不依赖 tailnet、不在 svr 里做 TLS (2027-01-02 改定, §8.10)

> 2027-01-01 的初稿是「tailnet (WireGuard) 承载 + `allowFrom` 来源白名单」。z 2027-01-02 改定: 多人的节点在公网 / 动态 IP, 不能要求人人装 VPN, 也不要域名 / 证书 / 账号 / root —— 加密放进应用层, 用户仍只做 `/attach` → `corps attach` 两步。tailnet 照样能用 (`allowFrom` 保留为可选加固), 只是不再是前提。

要防的: 链路上的帧被看见、被改、被重放、被劫持; 假中枢冒充中枢给节点下发行 / 审批点击; 入网码在兑换途中被截走。

- **中枢静态钥**: X25519, `<daemon stateDir>/hub-link-key` (PEM pkcs8, 0600; 谁先用谁建, 先写临时文件再 link 到位, 并发安全; 权限宽了收回 0600)。指纹 `hubFp` = `base64url(sha256(raw 公钥))` 前 22 字符。`GET /node/hubkey` (svr, 过来源闸) 回 `{pub, fp}`。
- **码带指纹、节点钉钥**: `/attach` 回执是 `corps attach <中枢> <短码>.<hubFp>`。单聊是可信通道, 指纹随码到节点; 节点取 `/node/hubkey` 核指纹, 对不上就停 (码不发出去), 对上就把中枢公钥钉进 `node-link.json` 的 `hubKey`。码不带指纹、中枢又不在本机 = 拒, 除非显式 `--tofu`。
- **兑换加密 (sealed redeem)**: 节点临时 X25519 × 中枢静态钥 → HKDF 派生请求 / 回包两把钥, 码、节点公钥、label 封在 `box` 里 (`POST /node/redeem {v:2, kx, box}`), 回包同样封。svr 拆封后照旧转 daemon, 再封回包。
- **链路 v2**: 握手多带 `x-corps-node-kx` (节点临时公钥), 规范串 = `corps-link` / `2` / nodeId / hubId / ts / nonce / kx / hubFp / `GET /node/link`, ed25519 签名覆盖全部; 101 回 `x-corps-hub-kx` (中枢临时公钥)。会话钥 = HKDF-SHA256(ECDH(节点临时, 中枢静态) ‖ ECDH(节点临时, 中枢临时), salt = sha256(规范串)), 分 `n2h` / `h2n` 两把。只有握着中枢静态私钥的一方算得出 (节点据此认中枢); 中枢临时钥给前向保密; 节点临时公钥在签名里, 中间人换不了。
- **帧**: v2 连接上每帧是 WS 二进制帧 = 8 字节大端计数器 ‖ AES-256-GCM 密文 ‖ 16 字节 tag (nonce = 4 个 0 ‖ 计数器, AAD = 方向标签); 明文就是 A.2 的 JSON 帧 (`v` 仍是 1)。计数器每方向从 1 起、必须恰好 +1; 篡改 / 重放 / 乱序 / 插入 = 4005 `bad-box` 断开, 退避重连。v2 上的文本帧 = 4002。加解密只在 svr 与节点链路客户端, daemon 的 `/node/frame` 不变。
- **取代在 hello 之后**: 同节点新连接要等它的首帧 hello 解开、验过才取代旧连接 —— 截获的握手在 svr 重启 (nonce 表清空) 后重放也算不出会话钥, 挤不掉在线的真节点。
- **没认证的「停下」信号只长退避**: WS close 帧和升级前的拒连回包不在 AEAD 里。v2 上只有先收到加密的 `error{revoked|superseded}` 之后的 4001 / 4003 才停; 其余 (裸 close、明文 retry=否 的拒连、`hub-key-changed`、`hub-too-old`) 一律长退避 10–30 分钟, 中间人走了自己恢复。
- **迁移**: 本版之前 attach 的节点 (没 `hubKey`) 第一次连时 TOFU —— 取 `/node/hubkey` 钉住, `/status` 标 `hubKeyPinned: "tofu"`; 钉过之后与新 attach 的一样。中枢 URL 是本机且中枢是老版本 (没有 `/node/hubkey`) 时才退回 v1; 非本机 = `hub-too-old`。
- **来源闸** (A.1): 缺省只收本机; 对外要中枢主人显式开 `svr.nodeLink.public`。认证靠 `/attach` 码 (单聊签发、一次性、10 分钟) + 握手签名 + 限频 (只计失败的握手; 查钥缓存命中、验签通过的不受限) + unknown-node 负缓存 + daemon 兑换限流与熔断。
- **已知风险** (§8.10 t1 落地): 经反代时 daemon 的兑换限流共用反代地址一个桶; 公网上任何人都能刷兑换失败触发全局熔断, 让 `/attach` 暂时失效 (防猜码的代价)。L4 隧道 (frp tcp / `ssh -R` / socat) 进来的在 svr 看来是本机, 对外就开 `public` (开着时不收任何明文)。
- **证书: 不需要。** 想再加一层可在中枢前面放现成 CA 的 https 反代 (Caddy + Let's Encrypt 等), svr 不改代码, 节点 `corps attach https://…`; 应用层加密照常在里面。
- **跨机验证只用临时中枢** (临时 `CORPS_HOME` + 临时 svr 监听本机公网可达的另一个端口) 和测试 room; 线上中枢的 `nodes.json` 与真群不碰。

#### A.6 步骤 4–5 实现要点 (2027-01-01 定稿)

- **副本怎么存**: 节点给每个已入座的中枢 room 开一个**同 id** 的本地 room 文件 (格式与本地 room 完全一样, fold 出来的成员表 / duty / seen 与中枢一致), 另用 `<stateDir>/node-replicas.json` 记哪些 id 是副本及各自游标 `n`。`RoomStore` 对副本 id 的本地 `append` 一律抛错 (`replica-readonly`) —— 只有下行写入口能写; 漏接的调用方当场报错, 不会静默分叉。本地已有同 id 的非副本 room = 拒绝入座 (`room-refused`)。
- **下行写入口**: 节点收到 `rows` 后按 `from` 校验 (≠ 本地 `n+1` 就丢掉该副本、`n=0` 重拉), 原样追加这些 op, 推进 `n`, 再 kick 节点 pump。
- **节点 pump**: 副本 room 的行照本地规则算谁该醒 (用中枢 judge 写在行上的 `wake`, 节点不重判); 投递成功后**不在副本上写 seen**, 改发 `seen` 帧, 并把 `(uid, room) → seq` 记进内存覆盖层挡重投, 直到中枢写的 seen op 下行; uncertain 不回报, 节点本地重投并标「可能已读」(§6.1 同语义)。
- **节点扫描器排除副本**: overdue / stale-gc / watchdog / after-reconcile / 判忙告警 / undelivered 这些会写系统行的扫描只扫本地 room, 副本 room 的系统行一律由中枢写。
- **步骤 4 落地与上面的出入 (2027-01-01, `.MayaPrice0`)**:
  - **游标真值是副本文件的 op 数** (fold 出的 `RoomState.rev`, 与追加同一次 fsync), `node-replicas.json` 里的 `n` 只是镜像 —— 先写表再写文件或反过来, 崩在两步之间都会让两者不一致, 以文件为准才不会重抄 / 漏抄。表里另记 `hubId` 与 `frozen` (gone 之后冻结; 再次 `corps seat` 同一 room 解冻)。
  - **中枢 pull 的唤醒**: `RoomStore` 加 `onAppend` 回调 (任何写口落盘之后), 挂起的 pull 在「挂起时已入座 / 游标里报过的 room」或「此刻有本节点成员的 room」有写入时醒 —— 成员表每次现算: 入座时远端记录与 join 同一拍新建, 挂起那一刻拍的快照里还没有它 (实测踩过, 新入座要等满 20s)。整个 pull 一只墙钟定时器。svr 转 pull 的 socket 超时 = `waitMs + 5s`, 其它帧仍 5s。
  - **游标超前** (节点 n > 中枢 rev, 中枢账本不是它抄的那份): 中枢从 op 1 重给, 节点按 from 不连续丢副本重拉。截断至少给一个 op (单个 > 512 KiB 的 op 不卡死下行)。
  - **副本拒写在两层**: `RoomStore.append` 抛 `ReplicaReadonly` (兜底), `room-hub.append` 在 judge 前先回 `409 replica-readonly` (MCP 调用方拿到的是正常拒绝而非 500)。另外排除副本的还有: 看门狗 / 逾期 / stale-gc / tidy / perceptron 兜底 / 频道领主自愈 (boot) 的 room 列表, room-hub 的 after 补唤醒 / 判忙告警 / undelivered / 轮终告状, 以及起名提示 (`roomNameDueFor` / `postNameDueFor`: 去重标记落不进副本, 不挡就每次唤醒都重提)。boot 绑定索引不读副本 (副本里的 bind 是中枢的路由)。
  - **节点 pull 出错**: `unknown-type` (中枢不认 pull) 30s 后再问, 其余 (`hub-down` 等) 2s 退避。`hello.cursors` 照报, 但下行以每个 `pull` 里的游标为准。
  - **seen 覆盖层只在内存**: 节点 daemon 重启 = 已报未回的几条丢掉, 那几行会再投一次 (不带「可能已读」); 持久化随步骤 5 的 `node-outbox.jsonl` 一起做。链路断着时 seen 留在覆盖层, 每轮 pull 前把 10s 没回 ack 的重发。
  - **节点上中枢成员的名字显示成 uid** (`.w239…`): 节点名册里没有中枢成员, 渲染回落 uid; 名册快照是 §8.2「混合」类, 随步骤 5。
- **上行幂等的落盘**: 中枢 `<stateDir>/state/node-idem.jsonl` (每行 `{nodeId, idem, sha, verdict, at}`, 启动时读入内存、只留 7 天, 超过 7 天的在下次启动时整理掉)。节点 `<stateDir>/node-outbox.jsonl`: 先落 `{idem, frame}` 再发, 收到 `write.res` / `seen` 的回答才删; 重连后按序重发同一个 `idem`。
- **上行时 MCP 调用怎么回**: 节点路由等 `write.res` 至多 15s; 链路不通或超时 = 回成员 `202 {queued: true, idem}` 并写明「已排队, 链路恢复后按同一幂等键补写, 不会重复」—— 不报成功也不报失败。
- **步骤 5 落地与上面的出入 (2027-01-01, `.MayaPrice0`)**:
  - **幂等表的路径是 `<stateDir>/node-idem.jsonl`** (与 `nodes.json` 同目录; `stateDir` 缺省已是 `~/.corps/state`, 上面写的 `<stateDir>/state/…` 多了一层)。每行 `{nodeId, idem, sha, verdict, at}` 追加 + fsync 后才回答; `sha` = 净化后的 `{room, as, kind, draft}` 的 sha256 (草稿里夹带的特权字段不影响比对)。只有 `hub.append` 给出的 verdict 进表 (成功与 judge 拒都是确定的, 重放回同一个); 入座校验不过 (`not-seated` / `room-unknown` / `bad-request`) 回 `error` 不进表。同键同内容回原 verdict 带 `replay: true`。
  - **草稿白名单**: `say` = `text` (必填) · `to?: [{kind: wizard|human, id}]` · `interrupt?`; `reply` = `text` · `re` (必填) · `status?` (done / need / progress / passed / canceled; `error` 拒) · `unverified?` (节点按自己的工作区核验证据, 核不到的记在行上)。作者 = `{wizard, as}`, `origin` = tool, 其余字段一律丢。`reply canceled` 由中枢照本地 `/room/reply` 沿 `for` 级联 (`keepChildren` 不上行)。
  - **上行队列严格串行**: 同一时刻只在飞一帧, 按落盘顺序发 —— 同一成员先 progress 后 done 不会在中枢倒序落账。没拿到回答 (链路不通 / 15s 超时 / `error retry:true`) 留在队头 2s 后再试; 其余回答 (`write.res` / `ack` / `error retry:false`) 删掉并交给等的人。中枢认 `write` 但 room 块还没装好时回 `error{code:"not-ready", retry:true}`。
  - **seen 迁进同一个队列**: 覆盖层启动时从队列里未回答的 `seen` 重建 —— 步骤 4 的「重启后已报未回的几行再投一次」不再发生 (照样挡重投、照样重发)。同 key 更新的 seen 撤掉还没在飞的旧 seen。
  - **链路此刻不通就不空等 15s**, 直接回 `202 queued`。
  - **副本拒写两层之外再加一层**: `http.ts` 把处理函数抛出的 `replica-readonly` (各路由直接 `hub.write` 落到副本) 翻成 409, 原话统一为「… 暂只支持 chat_reply / chat_say (不带 file / forward)」; `/room/say` 带 `forward`、`/room/reply` 走批入 / 撤 duty 旧入口时对副本直接 409。
  - **中枢 `/node/frame` 的请求体上限放到一帧 (1 MiB) + 4 KiB** (原来与别的 `/node/*` 一样 16 KiB, 长正文的 write 会被当成坏请求)。
- **步骤 4 评审修复 (2027-01-01, `.MayaPrice0`, 评审 `.PaulSmith0`)**:
  - **离座判定** (原来游标里不在座的 room 一律当离座、给完剩余 op —— 已登记节点报 `{"chat:任意": 0}` 就能读全量账本): 只认账本里**本节点 uid** (名册里 `node` = 本节点的记录) 的 `leave` op, 给到最后一条为止再 `gone`; 游标已到 / 超过它 = 只回 gone 空段 (不再从 1 重读)。其余一律 gone 空段、一个 op 都不给、`rev` 报 0。归档的 room 只看归档索引里的成员快照: 本节点在座 = 照常解出来给, 否则直接 gone, 不为判权限解档。远端记录已删的认不出 uid, 当从没入座。
  - **中枢入座缓存**: 每个节点缓存「名下 uid + 在座 room」, 只在 uid 集合变了时全量扫目录; `onAppend` 带上 ops, 只有 join / leave 才增量改缓存并唤醒新入座的 pull, 其余写入只叫醒游标 / 在座里有这个 room 的 pull。
  - **节点跳过的 room 摘出游标**: 副本属另一个中枢、本地已有同 id 非副本 room、中枢回 gone 却没有副本 —— 以前照报游标 0, 中枢立刻回同一段 → 紧循环 (中枢每轮全量读 jsonl)。现在记进 `nodeLink.downlink.skipped`, 再 `corps seat` 该 room 放回。兜底: 回了非空 `rows` 却毫无进展 = 指数退避 (500ms 起, 30s 封顶, `stalls` 计数)。
  - **`resetReplica` 连归档一起丢** (gz + 索引行): 否则下一次 load 从 gz 恢复旧内容, 重拉从旧 rev 续, resync 不收敛。
  - **断链时挂着的请求当场 `ok:false`**: 以前只清等待表, `pull` 要等 28s、上行队列要等 15s 超时才发现。
  - **覆盖层带批次时刻**: 以前只抬 seen, 没动 `batches`, monitor assign 开的账 (`判决 at > 最近一批` 即补投) 在中枢 seen 下行前每次 kick 都重投; 已读行被补投时游标不前进, 节点干脆不报, 就一直补投。现在覆盖层记 `(seq, at)`, room-hub 把 `max(batches 末项, 覆盖层 at)` 当最近一批; `seen` 帧带 `batchAt`, ack 回中枢实际记的 `at`, 覆盖层在副本 seen 与批次都追上后才撤。
  - **复核修复 (`.PaulSmith0` 复核 3d1fcd11)**:
    - **批次时刻一律中枢的钟**: 上面「`batchAt` 夹值后当 seen.at、覆盖层按节点时刻判追上」在节点钟慢时会无限补投 (上一批 L=10000 中枢钟、判决 12000、节点钟慢 3s → batchAt=10000: 节点判已追上不报, 报了也被夹到 L 判 dup, `判决 at > 最近一批` 一直成立)。改为: 节点投递了就报 (不按时刻短路); 中枢按 `(节点, batchAt)` 映射到自己的 now 写这一批; 覆盖层在 ack 之前把批次当无穷晚 (挡一切补投), ack 后换成中枢回的 `at` 与副本 batches 比 (同一个钟)。节点钟快、慢都不影响。
    - **跳过的在座 room 不饿死下行**: 光从游标摘掉不够 —— 在座 room 缺游标中枢按 0 从头给, 每轮立刻回它的前 1000 op; 它排前面且超上限时每帧被它占满。现在 pull 带 `skip`, 中枢连在座的也排除; 在座 room 的顺序按节点轮转起点, 截断时谁都不饿死。
    - **names 按截止 op 处的成员表** (离座 room 不再带出离座后才进来的人); **在座且已归档的 room 先看归档索引** (归档时的行数 ≥ 游标 = 没新 op, 不解档; 否则在座 room 永远归档不住)。
  - **其余**: 节点 `amend` 副本 room 在写之前回 409 (不再抛成 500); `config_set` 改频道领主表与 `/mirror/channel/rebind` 只扫本地 room (副本命中时不再半途抛 `ReplicaReadonly`, 配置已 patch 一半)。
- **步骤 5 评审修复 (2027-01-01, `.MayaPrice0`)**:
  - **上行队头不再能永远堵死**: 节点 submit 前按帧大小拒 (FrameTooLarge → 成员 413; 以前 >1 MiB 的 reply 被 svr `maxPayload` 以 1009 断连 → 重连 → 再发同一队头, 上下行全停)。队头没拿到回答 ≥ 10 次**且**排队 ≥ 30 分钟 = 出队放弃; 另有不分原因的总兜底: 链路 up 着累计试满 24h (累计值随条目落盘, reload 不清零) 或排队满 72h 墙钟 (从条目 `at` 起) 也放弃 (中枢一直回 `retry: true` 的 error 不计次数); 都只在一次尝试没结掉之后判 (链路断着时不发、不算次数, 中枢短暂不可达不至于丢)。svr 对 daemon 非 200 且没给帧的回答只在 502/503/504 或 daemon 明说 `retry` 时标可重试 (以前一律 `retry: true`, 中枢 write 抛 500 就成永久队头)。
  - **202 queued 之后的失败要有人知道**: 队列里每条 write 的结果 (中枢拒收 `write.res ok:false` / `error`, 或本地放弃 `gave-up` / 换中枢 `hub-changed` / `detached`) 若 HTTP 调用方已不在等 (回过 202, 或节点重启过), 就在作者自己的 room 落一条 trigger 叫醒它, 带原因、工具、room / re 与原文摘要 (不写副本)。15s 内等到的调用方从回包里看见, 不重复提醒。
  - **中枢成员名只在副本 room 里认**: `whoRefOf` 的副本表回落只对 `/room/say` 开, 且写目标 (显式 room / 本轮缺省 room) 必须是有它在座的副本 room, 否则 400 —— 以前节点成员 `chat_ask(".Alice")` 会在本地 dm / adhoc 里 join 一个中枢 uid 并开账, 之后无声悬空。
  - **幂等**: 中枢先查 `(nodeId, idem)` 再做入座校验 (已落行、回答丢了、期间被移出 room 的重发回原 verdict, 不是 `not-seated`)。落的行带 `MsgRow.idem = "<nodeId>|<idem>"` (只由 node-write 写): 崩在「账本 fsync 了、幂等行没落」之间时, 幂等表查不到就在该 room 里按它认 (作者 / 正文对不上 = `idem-conflict`), 认出后补进表。幂等表常驻时每 6 小时也整理一次。
  - **两条 lane**: seen 与 write 共用 `node-outbox.jsonl`, 但各自串行 —— 投递多时一串 seen 不再把 write 挤到 15s 之后 (假 202)。同 (uid, room) 的 seen 由覆盖层合并 (新的撤掉还没在飞的旧的)。
  - **复核修复 (`.PaulSmith0` 复核 fd75883b)**: 放弃门槛只数「没回答」(超时 / 断链; 中枢回的 `hub-down` 之类可重试 error 不计), 时长只累计链路 up 着在试的时间 (相邻两次尝试间隔封顶 10s) —— 笔记本合盖回来恰逢中枢 reload 不至于整串积压被放弃。seen lane 单独一个文件 `node-outbox-seen.jsonl` (老的混合文件启动时拆开)。链路不通时条目的 `hubId` 退回 `node-link.json` 里的。失败提醒落到的 base room 恰是副本时退到该成员在座的其它本地 room, 都没有就 warn 并计 `/status` 的 `nodeLink.uplink.noticeDropped`。
  - **队列文件**: 删条目 = tmp 写完 fsync 再 rename; 条目记排队时的 `hubId`, 换中枢 attach 后旧条目不发 (本地 error `hub-changed`); `corps detach` 清空队列 (本地 error `detached`, write 的作者各被提醒一次)。
  - **人点名远端成员**: 它已入座该 room = 照常开 duty (`to`), 经下行唤醒; 落点 / 卡头仍是本群, 中枢不给它冷启动 pane。没入座的 room 仍不算数并落提示。

#### A.7 忙闲上报 `busy` (步骤 6 续, 2027-01-01, `.YaraBrown0`)

- **为什么**: 中枢没有远端成员的 pane, overdue / stale-gc 要知道它此刻忙不忙才能决定催不催 (§8.4「断链 = 未知」)。
- **节点** (`daemon/node-busy.ts`): 每 5s 一拍, 链路 up 且本机在该中枢有入座成员 (`node-seats.json` 里 `hubId` 对上的 uid) 才探; 每个成员 `busy = m.isBusy(target)` (含停卡)、`parked` = 停审批卡 `"card"` / CLI 确认框 `"prompt"` / `false`, 探不出来报 `busy: true`。**新连接 (链路的 `since` 变了)、快照变了、距上次成功报满 60s** 三者任一就发一帧全量 (`shared/node-busy.ts` 的 `busyDue`); 发不出 / 超时 (10s) 不记, 下一拍重报; 中枢回的 `ack.n` (收下的条数) 少于发出的条数 —— 中枢 daemon 刚重启、名册还没接上 (`n:0`), 或不认其中几个 —— 也不记, 下一拍重报; 同一条连接上连着 3 次都短 = 中枢就是不认其中几个, 记下 `last` 退回 60s 心跳 (新连接 / 收全一次计数清零)。座位表 (`node-seats.json`) 在 `corps detach` 时删掉该中枢的座位, `corps attach` 时只留「同一把钥匙接同一中枢」的 (换中枢 / 新 nodeId 都清, `keepSeats`) —— 否则 detach 再 attach 拿到新 nodeId 后中枢对旧 uid 一直回 `n:0`; 中枢回 `unknown-type` = 老中枢, **这条连接上** 10 分钟后再试, 重连 (`since` 变了, 中枢可能升级过) 暂停作废、立刻报。
- **中枢**: `nodeId → {at, uids}` 整份覆盖, 只在内存 (中枢 daemon 重启 = 全部未知; svr 不断链, 节点 `since` 不变, 但重启后第一帧的 `ack.n` 少于发出条数, 节点下一拍重报, 所以最多约 2 拍 ≈ 10s + 来回; 名册接上之前来的帧都是 `n:0`)。`at` 用中枢收到的时刻 (中枢的钟, 不比节点时刻); 帧里不属于本节点的 uid 丢掉 (`busyEntryOf`)。
- **怎么用** (`daemon/remote-probe.ts`, 查表 `freshReport`): 链路通 (svr 45s 内报过该节点) **且** 快照是在这条连接连通之后收到的 (`entry.at >= link.since`, since 是 svr 握手完成的时刻, 与中枢同机同钟 —— 断了又很快重连时, 断链前那份「闲」不算; 剩下的窗口是 svr 晚报新连接的那 ≤ 15s, 而节点在新连接上第一拍就报全量) **且** 快照不超过 2 个心跳 (120s) **且** 快照里有这个 uid = 可信, overdue / stale-gc 的 `isBusy` 取 `busy`、overdue 的 `isParked` 取 `parked`; 任何一条不满足 = 未知 → 当忙、不报停卡 (不催、不升级、不收账)。老节点不发这一帧 = 一直未知, 中枢不报错。
- `/status` 的 `nodes.busy` = 各节点最近一份快照 (排查用)。

#### A.8 步骤 7 审批中转 (2027-01-01 定稿, `.BobDavis0`)

- **何时经中枢**: 节点**没配任何 bot** (企微凭据 / 微信 / 飞书 / Slack / 命名账号都没有, `hasOwnBot`) 且接着中枢 (`node-link.json` 在, 链路状态不是 `off`) —— 节点的 CardPort 换成 `cardPortWithRelay(registry, relay)`: 发卡 / 文本 / 可达走链路 (`reachable` = 链路 up; 不 up 时审批照旧按「发不出」处理, 多半回 `ask`), 改卡 / 就地回话看点击句柄: 经中枢转来的点击 (`handle.data.relayClick`) 走链路, 其余走本机。审批 hook 卡、askq / 计划 / picker (mirror)、`/ask` 都用同一个口子。节点有自己的 bot 时卡照旧走自己的传输 (§8.7-4: 「有 bot 也只走自己单聊」的开关推后)。
- **点击的送达 (中枢 → 节点)**: 中枢 daemon 没有推给 svr 的通道, 所以与下行同样由节点发起长轮询, 但**单独一条** `card.pull` (不和 `pull` 混: rows 一批可以 512 KiB、节点要抄完才再拉, 点击排在后面会过 5s 窗口)。中枢的点击队列只在内存, 每条留 10 分钟 (`CLICK_TTL_MS`); 随 `card.clicks` 送出后 10s (`CLICK_REDELIVER_MS`) 还没收口的, 下一次 `card.pull` 再送 (那次回答可能丢在断链里)。
- **转发卡 id 无状态**: `nr-<nodeId>-<原 id>` (字符集仍在企微 task_id 的 `[0-9A-Za-z_@-]` 里; 原 id 由节点的审批引擎生成, uuid)。中枢 reload 后照样认得出点击归哪个节点、主人是谁; 只丢了按钮文案缓存 (中性卡退成「⏳ 已提交」)。中枢的 `onCardAction` 先看 id: 转发卡的点击**只**交给中转, 本机审批 / ask / mirror 三路不碰。
- **点击闸在中枢**: 取 `nodes.json` 里该节点的 `owner` (未登记 / 已撤销 = 回一句「节点已撤销」、不转), 用 `makeClickGuard` 以「主人模型生效、无运营者」判 —— **只认主人本人**, 中枢运营者 (`approval.approvers`) 也点不了别人节点的卡 (§7.4: 接入中枢交出去的是「中枢能转述点击」, 不是「中枢运营者能替你点」)。别人点 = 卡不变, 点击人收到一句拒绝 (同卡同人 30s 一次)。节点收到后再过一遍**自己的**点击闸 (节点的 approvers / 主人模型; 节点没配 = 放行)。
- **5s 窗口**: 中枢排好点击就等节点的 `card.update`, 至多 `CLICK_WAIT_MS` = 3.5s; 等到带 `card` 的 = 中枢当场用点击句柄改成节点的最终卡 (id 换回转发 id); 等到不带 `card` 的 = 不改卡; 超时 (含断链) = 改成中性卡「⏳ 已提交 · <按钮文案>」, 副标题按中枢看到的在线快照写「节点还没回最终结果」或「节点暂时连不上, 恢复后按这次点击生效」, 按钮全 inert。**纯展示点击** (菜单项 / inert 按钮) 超时也不盖中性卡。点击处理的 promise 在改卡之后才 settle (飞书的「点击回调里同步回卡」靠它)。
- **断链时点了**: 中性卡之后点击仍在中枢队列里 (≤10 分钟), 链路恢复后送到节点, 节点照常 resolve —— hook 在那之前按现有规则继续等 (长轮询 12h 不变)。超过 10 分钟没送到就丢 (warn 日志), 卡上的「恢复后生效」落空, 要人回 CLI 处理; 持久化点击队列推后。
- **最终卡不移到中枢**: 渲染要节点独有的工具入参 / cwd / danger / sweep 快照。中枢只净化形状 (`cardOfWire`: 已知字段、按钮要 key / label), 不审内容 —— 节点本来就能在卡上写任何字。
- **同机实测的捕获口**: 中枢进程环境里设 `CORPS_DEV_CARD_CAPTURE=<文件>` 时, 转发卡的发卡 / 改卡 / 回话不进 IM, 逐条 JSON 追加到该文件; 同时注册 `POST /node/dev/card-click {card, key, actor, selections?}` (daemon 口令), 伪造一次 IM 点击走与真点击同一条 `onCardAction` (含点击闸)。线上不设。
- **`/status`**: 节点 `nodeLink.cards {running, pulls, clicks, relayDownSince?}`; 中枢 `nodes.cards {clicks (待收口), parked (挂着的 card.pull), sent (按钮文案缓存)}`。
- **评审修复 (`.VictorBrown0` 评审 f0a58c37)**:
  - **中转发不出 ≠ bot 可达** (P1): 以前 relay 的 `reachable` 只看链路 up, `card.send` 失败 (老中枢 `unknown-type`、中枢自己的 bot 断了 / 没有到主人单聊的传输、中枢 10s 没回、卡形状被拒) 后 approval 复查 canReach 得 true, 落进 `card_send_fail:auto_allow` —— 出错变成 allow。现在节点记一个粘性的中转失败: 任何 `card.send` 失败 (链路层失败或中枢回 `ok:false` / `error`) 之后 `reachable = false`, 复查走 botDown (`pass`, 交 CLI 自己的权限流); 成功一次即清, 另外链路重连 (连接 `since` 变了) 或 30s 后再给一次机会 (否则一次失败之后永远不再试)。中枢发卡前先问 `reachable(主人单聊)`, 不通回 `card.sent {ok:false, reason:"hub-unreachable: …"}`, 不去试。`/node/frame` 处理 `card.*` 抛错时 card.send 回 `ok:false` (`hub-error: …`)、其余回可重试的 `error`, 不再是 HTTP 500。
  - **按 room 分流**: `cardPortWithRelay` 只把本机传输送不到的 room 交中转 (`useRelay && !base.reachable(room)`), 没配 bot 的节点上 web room 的卡照旧落 web room, 不进主人 IM 单聊。
  - **中性卡不盖最终卡**: `card.update` 到达即置标志, 中性卡改写前看到就跳过; 中性卡已在改时最终卡等它改完再改 (顺序确定, 最终卡在上)。最终卡也记进按钮文案缓存, 它上面的 inert 按钮再被点时超时不盖; 中性卡自己的按钮 (`nr-noop:` 前缀) 中枢直接忽略, 不转节点。节点 `touched` 集合与 `seen` 同样有上限。
  - **`POST /node/dev/card-click` 只许点转发卡**, 其余 400 (否则拿着口令就能以任意 actor 点中枢本地的审批卡)。
- **已知限制 (本轮不做)**: 不经点击的带外改卡 —— 终端里作答后卡被 moot、超时 / 已决的收尾改卡、Codex hook 审查卡 (`session/native-prompts.ts`) —— 在节点上落进空的本地 registry (改不了中枢上的卡), 中枢那张卡的按钮还活着; 再点会转到节点, 节点按「已失效 / 已处理」答。要修得给中转加一条按 `CardRef` 改卡的帧 (节点 → 中枢 `card.update {ref, card}`, 中枢用发卡时的 msgId 改), 步骤 8 之后再定。
