# .me: 用户的长期分身 (user 的副本)

人 (2d2beac6.79) 的定位: `.me` 是自己的长期分身, 作为 user 的副本自动在 user 所在的 room 里说话, 看 user 所看的内容。
起因是排查 (2d2beac6.69): 飞书里 `.me` 说「前面没有上文」、占位卡被撤回、答复丢失。

## 三件事

1. **看 user 所看 (读)** — 对 kind `me` 的调用者, `room_read` (含 `query` 搜索, 原 room_search) 及 `chats/read` 的范围 = 该用户参与的 room:
   他的单聊 (`dmRoomOfUser`)、他在座的 room (人成员)、他在里面说过话的群 / 帖子 / dm / adhoc, 再加 me 自己坐着的 (它与同伴的 dm、me-room)。
   纯函数在 `src/daemon/me-room.ts` (`userInRoom` / `meScopeOf`), 路由侧一个 `meReadScope(self, me)` 谓词 (`src/daemon/index.ts`) 套在读路由上: `room_read` (含原 room_search / room_members 两条路由) / `chats/read` (范围外 403), 以及读频道 (`room_read` 给频道 id, 原 read_channel; 频道键须是某个在范围内的 room 所属的频道, 否则 403)。
   范围外的 `room` → 403; 不带 `room` 的 `room_read` 列的就是这批。其他成员 (非 me) 的读口径一字不变。
2. **在 user 所在的 room 说话 (写)** — 两条路:
   - 答 user: `chat_reply` 落 me-room, `meRowMirror` 按人话行的 `src` (发生地) 出站: 先盖占位卡, 频道 / 帖子评论回原帖, 其余发到发生地 room (飞书话题 / 单聊 / 企微群各走各的传输), 认不出发生地才回用户真实单聊; 答复 / 主动发言没有 `re` 到人话行时 (定时巡检), `meRowMirror` 先回退到 me-room 里**最近一句带 `src` 的人话行**的发生地 (`latestSaidOf`), 取不到才回单聊 (2026-12-29 人 2d2beac6.146)。
   - 主动开口 (**代发**): `chat_say({room})` 到「用户参与、传输能直发、me 不是成员」的 room → 按该 room 的传输发出, 不进那个 room 的账本 (me 不是成员, 其他成员的唤醒 / 预算不受影响), me-room 留一行记录。**默认要用户授权**:
     1. 第一次 `chat_say` 只在 me-room 落一条草稿 (`📝 草稿 (待你确认) → <room> [<id>]`, 同步给用户单聊), 回包 `drafted:true`、没发;
     2. 用户回一句肯定 (整句是「发 / 发吧 / 确认 / ok / 👍 …」, `isAffirm`; 「别发」「发之前改一下」不算) 后, me 用**同一段文字**再 `chat_say` 才真发;
     3. 判据全在账本 (`proxyVerdict`): 同 room 同正文的草稿 + 草稿之后用户本人的 inbound 肯定行 + 这稿没发过 (一稿一发); me 自己写什么都不算数。改了字 / 换 room 要重新出草稿。
     免确认: `me.proxyRooms` (config, gate=card, 热生效) **默认 `["*"]` = 用户本人能发言的全部 room 免确认直发** (2026-12-29 人 z 确认, 放大权限的默认值变更; 此前默认空 = 全部先草稿)。范围闸不变: 仍只对「用户参与、传输能直发、me 不是成员」的 room (`userInRoom`) 生效, 别人的私聊 / 用户不在的群照旧走成员门 403; 代发仍署分身名 + 「【.me 代发】」头标, 只在 me-room 留记录。名单可收紧: 显式写 room 全 id 列表 = 只免确认这些 (配置里已写过名单的机器按显式收紧处理, 不被默认值放大); 写 `[]` = 回到一律先草稿。上面三步草稿流程只在名单未覆盖该 room 时走。
     代发气泡 = 纯文本 `[.me 代发] <原文>` (**半角中括号, 不斜体, 各方言一致; 没有 🫡 回复头, 也没有 ✦ 署名尾链接, 正文后没有尾注** — 人 z 经 .me 单聊消息 46 / 48: 代发就是直接代他说话; 🫡 只属于「回复」(.me / 成员对人的回复头); 群里的人靠 `[.me 代发]` 分得出这句是分身代发)。daemon 侧 `proxyBody` 的结果直接交 `registry.send`, 不过 `roomBubble` (回复头只在那里加; 无头的正文 `withMessageFooter` 原样放过)。`（独立会话）` 尾注只给 me-room / 单聊里的回复, 样式由 `meNote(text)` 统一: 所有方言一律全角括号纯文本 `（…）`, **不斜体** (人 z 消息 2d2beac6.169); 头标 / 尾注只由 daemon 加一次 (`proxyBody` / `meRowMirror` 先剥掉正文里模型抄来的 `stripProxyHead` / `stripMeMark`), 老账本里已存双头标的代发行读侧 (`rowText`) 折成一个、不改写账本。
   原则 (人 2d2beac6.146): me 是人自己的分身, 人在任何地方都能与它说话 (独立会话), 而 me 与人都可以在任何 room 直接对任何成员开口、署同一分身名以便复查; 宪章 `renderMeRules` 因此要求「事情发生在某个帖 / 群里, 对人的汇报和对成员的指令用 `chat_say({room})` 代发, 不用 `chat_ask` 找管家落 dm」。
   **代发入账 (人 z 经 .me 单聊消息 60/61: 代发要像他本人在该 room 说话)**: 发出之后 daemon 再在目标 room 账本落一行 —— 作者记用户 (人), `origin:"inbound"`, `via:"me-proxy"` (`MsgRow.via` 的新值, 旧账本照读), 正文 = 发出去的那段 (带 `[.me 代发]`), `ext` = 传输的消息 id。它走人话同一条 wake / 路由: 开头点名 (`.name`, 只认已在座成员, `.me` 借点名拉不进别人) → 该成员; 没点名 → host / monitor。成员答复时飞书的「处理中」reaction 挂在刚发出的这条消息上 (`hangBubble`, ack 传输才挂), 答复时摘。.me 不是该 room 成员, 不会被自己的代发唤醒 (防回环); 成员回复代发行按普通人话处理 (收话人是人)。
   **权限降级 (判权限处按 via)**: 写它的是 wizard, 所以 `judge` 对 `via:"me-proxy"`: ① 只放行「人作者 + inbound + 纯 say」(带 re / status / interrupt / for / after / files / mention 一律 400, 非人作者 / 非 inbound 伪造 400); ② 不执行 `humanCloses` —— 不关用户名下的 duty (否则一句代发 = 他回了 need / 批了 room_approve); ③ interrupt 不享人话特权; ④ 不镜像 (已经由 .me 发出); ⑤ web 写权的「他在 IM 里亲口说过话」判据 (`web-chat.ts appearedIn`) 不认它。config 确认 / 斜杠命令 / 领主管理类走的是入站 / 卡片, 不经账本行, 代发碰不到。仍只对用户参与、传输可直发、.me 不是成员的 room 生效。测试 `tests/me-proxy-ledger.test.ts`。
   身份: 回复头 `🫡 <分身名>：` + (me-room / 单聊里的回复) 末尾 `（独立会话）` 旁注 (同上, 纯文本全角括号) —— 看得出是 user 的分身, 不冒充 user 本人。
3. **发生地** — 入站落 me-room 的人话行 `src` = 他说话的 room (所有平台; 频道 / 帖子沿用它们自带的 src)。唤醒头每行带 `‹发生地 …›`, 宪章「我是用户的全局分身」一章写明要上文先 `room_read` 发生地。

## 两个 bug 的根因 (同一处设计缺口: me 的设计只考虑了企微)

- 占位卡 `room` 是 `me:…` → `registry.coverPlaceholder` 无传输地址 → 盖卡失败 → 撤回 (飞书「recalled a message」)。修: `HandleBubble.ledger` (落账 room) 与 `room` (传输 room) 分开。
- `meUser` 用 `normalizeTag` (冒号→横线、截 32 位) 给飞书用户编 id, 出站拿它当企微 chatid → 93006 且答复丢失。修: 无损可逆编码 (`~` + base64url; 干净 id 原样, 老企微用户不变)。

## 隐私边界与风险

- **范围 = user 自己能看到的**: 用「他出现过」(说过话 / 以人在座 / 是他的单聊) 判定, 含群里别人的话 (人已定, 视同 user 本人所见); 别人的私聊、他没出现过的群、别人的 me-room 一律 403。
- **误差方向偏窄**: 绑定 room 的账本不记「静默成员」(只读不说话的人), 所以他在座但从没说过话的群 me 看不到 —— 宁窄勿宽, 要放宽需要传输侧的成员名单 (遗留)。
- **旧的截断 me** (target `user:feishu-ou_5062…#me`) 解不出用户 → 只剩自己坐着的 room, 同样偏窄。
- **未收窄**: `peek_peer` 的现役读 (读别的成员会话 transcript) 对所有成员一视同仁, 没给 me 单独设限 (session 分支对 me 已整个拒绝); 要收窄需另定「哪些成员的会话算 user 看得到的」。
- **「肯定句」是启发式**: 授权只认用户本人在 me-room 的一句整句肯定 (≈ 点了「发」), 不是逐稿签名的按钮卡; 卡片确认 (✅发送 / ❌取消, 与审批卡同一套) 是更硬的后续。
- **me 的发言不进发生地账本**: 那个 room 里的其他 wizard 看不到 me 说了什么 (只有人在 IM 里看得到)。要进账本得让 me 成为 room 成员, 会牵动唤醒 / 预算 / 成员名册, 本次不做。
  **缺口 (与「me 对任何成员说话」直接冲突, 待人定)**: 代发不写账本 → 帖 / 群里的成员 (含管家) **不会被唤醒也读不到**, 代发对成员只是「人看得见」, 不是「派活」; 需要成员动手时 me 仍只能 `chat_ask` (落 dm)。最小方案: 代发到 me 非成员的 bound room 时, 另追加一行账本 (作者 `.me` 代发 / 点名对象进 `wake`, 不镜像出站以免重复), 让点名的成员按普通 wake 规则被唤醒; 要动 `room-hub` `judge` 的成员门与预算, 需单独设计。
