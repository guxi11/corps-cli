# .me: 用户的长期分身 (user 的副本)

人 (2d2beac6.79) 的定位: `.me` 是自己的长期分身, 作为 user 的副本自动在 user 所在的 room 里说话, 看 user 所看的内容。
起因是排查 (2d2beac6.69): 飞书里 `.me` 说「前面没有上文」、占位卡被撤回、答复丢失。

## 三件事

1. **看 user 所看 (读)** — 对 kind `me` 的调用者, `room_read` / `room_search` (及 `chats/read`) 的范围 = 该用户参与的 room:
   他的单聊 (`dmRoomOfUser`)、他在座的 room (人成员)、他在里面说过话的群 / 帖子 / dm / adhoc, 再加 me 自己坐着的 (它与同伴的 dm、me-room)。
   纯函数在 `src/daemon/me-room.ts` (`userInRoom` / `meScopeOf`), 路由侧一个 `meReadScope(self, me)` 谓词 (`src/daemon/index.ts`) 套在读路由上: `room_read` / `room_search` / `chats/read` / `room_members` (范围外 403), 以及 `read_channel` (频道键须是某个在范围内的 room 所属的频道, 否则 403)。
   范围外的 `room` → 403; 不带 `room` 的 `room_read` 列的就是这批。其他成员 (非 me) 的读口径一字不变。
2. **在 user 所在的 room 说话 (写)** — 两条路:
   - 答 user: `chat_reply` 落 me-room, `meRowMirror` 按人话行的 `src` (发生地) 出站: 先盖占位卡, 频道 / 帖子评论回原帖, 其余发到发生地 room (飞书话题 / 单聊 / 企微群各走各的传输), 认不出发生地才回用户真实单聊。
   - 主动开口 (**代发**): `chat_say({room})` 到「用户参与、传输能直发、me 不是成员」的 room → 按该 room 的传输发出, 不进那个 room 的账本 (me 不是成员, 其他成员的唤醒 / 预算不受影响), me-room 留一行记录。**默认要用户授权**:
     1. 第一次 `chat_say` 只在 me-room 落一条草稿 (`📝 草稿 (待你确认) → <room> [<id>]`, 同步给用户单聊), 回包 `drafted:true`、没发;
     2. 用户回一句肯定 (整句是「发 / 发吧 / 确认 / ok / 👍 …」, `isAffirm`; 「别发」「发之前改一下」不算) 后, me 用**同一段文字**再 `chat_say` 才真发;
     3. 判据全在账本 (`proxyVerdict`): 同 room 同正文的草稿 + 草稿之后用户本人的 inbound 肯定行 + 这稿没发过 (一稿一发); me 自己写什么都不算数。改了字 / 换 room 要重新出草稿。
     放开: `me.proxyRooms` (config, gate=card, 热生效, 默认空) 列出的 room 免确认直发; 精确 room id, 不支持通配。
     代发气泡头 `🫡 <分身名>：` 后第一行是 `【.me 代发】`, 末尾仍带「独立对话 · 不入本群记录」。
   身份: 回复头 `🫡 <分身名>：` + 末尾「独立对话 · 不入本群记录」标注 —— 看得出是 user 的分身, 不冒充 user 本人。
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
