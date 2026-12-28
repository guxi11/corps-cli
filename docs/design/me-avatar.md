# .me: 用户的长期分身 (user 的副本)

人 (2d2beac6.79) 的定位: `.me` 是自己的长期分身, 作为 user 的副本自动在 user 所在的 room 里说话, 看 user 所看的内容。
起因是排查 (2d2beac6.69): 飞书里 `.me` 说「前面没有上文」、占位卡被撤回、答复丢失。

## 三件事

1. **看 user 所看 (读)** — 对 kind `me` 的调用者, `room_read` / `room_search` (及 `chats/read`) 的范围 = 该用户参与的 room:
   他的单聊 (`dmRoomOfUser`)、他在座的 room (人成员)、他在里面说过话的群 / 帖子 / dm / adhoc, 再加 me 自己坐着的 (它与同伴的 dm、me-room)。
   纯函数在 `src/daemon/me-room.ts` (`userInRoom` / `meScopeOf`), 路由侧一个 `meReadScope(self, me)` 谓词 (`src/daemon/index.ts`) 套在三条读路由上。
   范围外的 `room` → 403; 不带 `room` 的 `room_read` 列的就是这批。其他成员 (非 me) 的读口径一字不变。
2. **在 user 所在的 room 说话 (写)** — 两条路:
   - 答 user: `chat_reply` 落 me-room, `meRowMirror` 按人话行的 `src` (发生地) 出站: 先盖占位卡, 频道 / 帖子评论回原帖, 其余发到发生地 room (飞书话题 / 单聊 / 企微群各走各的传输), 认不出发生地才回用户真实单聊。
   - 主动开口: `chat_say({room})` 到「用户参与、传输能直发、me 不是成员」的 room → 直接按该 room 的传输发出, 不进那个 room 的账本 (me 不是成员, 其他成员的唤醒 / 预算不受影响), me-room 留一行记录。
   身份: 回复头 `🫡 <分身名>：` + 末尾「独立对话 · 不入本群记录」标注 —— 看得出是 user 的分身, 不冒充 user 本人。
3. **发生地** — 入站落 me-room 的人话行 `src` = 他说话的 room (所有平台; 频道 / 帖子沿用它们自带的 src)。唤醒头每行带 `‹发生地 …›`, 宪章「我是用户的全局分身」一章写明要上文先 `room_read` 发生地。

## 两个 bug 的根因 (同一处设计缺口: me 的设计只考虑了企微)

- 占位卡 `room` 是 `me:…` → `registry.coverPlaceholder` 无传输地址 → 盖卡失败 → 撤回 (飞书「recalled a message」)。修: `HandleBubble.ledger` (落账 room) 与 `room` (传输 room) 分开。
- `meUser` 用 `normalizeTag` (冒号→横线、截 32 位) 给飞书用户编 id, 出站拿它当企微 chatid → 93006 且答复丢失。修: 无损可逆编码 (`~` + base64url; 干净 id 原样, 老企微用户不变)。

## 隐私边界与风险

- **范围 = user 自己能看到的**: 用「他出现过」(说过话 / 以人在座 / 是他的单聊) 判定, 含群里别人的话 (人已定, 视同 user 本人所见); 别人的私聊、他没出现过的群、别人的 me-room 一律 403。
- **误差方向偏窄**: 绑定 room 的账本不记「静默成员」(只读不说话的人), 所以他在座但从没说过话的群 me 看不到 —— 宁窄勿宽, 要放宽需要传输侧的成员名单 (遗留)。
- **旧的截断 me** (target `user:feishu-ou_5062…#me`) 解不出用户 → 只剩自己坐着的 room, 同样偏窄。
- **未收窄**: `peek_peer` (读别的成员会话 transcript) 对所有成员一视同仁, 没给 me 单独设限; 要收窄需另定「哪些成员的会话算 user 看得到的」。
- **me 的发言不进发生地账本**: 那个 room 里的其他 wizard 看不到 me 说了什么 (只有人在 IM 里看得到)。要进账本得让 me 成为 room 成员, 会牵动唤醒 / 预算 / 成员名册, 本次不做。
