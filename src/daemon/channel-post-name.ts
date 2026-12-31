// 频道帖的自动短名: 帖子 room 还没有显式名时, 由该频道的领主 (wrc.channel.steward.<topic_id>
// 在本 room 的实例) 读一遍帖子内容、总结一个短名, 经 room({room, title, auto:true}) (旧 room_name auto) 落到 alias op
// (与显式 title 分开存, 显式 title 永远优先)。这里只放纯判定与文案。
// 提示不单独唤醒领主: 它是领主被人话唤醒那次注入末尾的一次性 hint (wake-tail.ts 的 postNamePart),
// 提示一经渲染就落一条不唤醒、对人隐藏的 trigger 行作去重标记 (一帖一次, 重启 / reload 不重发)。
import { POST_NAME_SYS, rowText, type RoomState } from "../shared/room.js";
import { SYSTEM_HEAD } from "../shared/brand-ids.js";

/** 标记行的机器语义 (去重 / 查账用): 一个 room 最多一条 = 只提示一次; 人在 web 上看不到它 (isPostNameMarker)。 */
export { POST_NAME_SYS };

/** 这条帖子 room 该不该再提示领主总结一次短名 (纯): 没显式 title、没自动短名、没触发过、且已有可读文字。
 *  「是频道帖」「频道已绑领主」由调用方判, 这里只管 room 自己的状态。 */
export const postNameDue = (s: RoomState): boolean =>
  !s.title && !s.alias
  && !s.msgs.some((m) => m.kind === "trigger" && m.sys === POST_NAME_SYS)
  && s.msgs.some((m) => m.kind !== "trigger" && m.kind !== "system" && rowText(m).trim() !== "");

/** 随人话唤醒挂给领主的 hint 正文: 带完整 room id, 明确 auto:true 与「不要在频道发言」。 */
export const postNameHintText = (room: string): string =>
  "这是频道帖子 room, 还没有短名。读一遍这个 room 的帖子与评论, 用不超过 16 个字的短名概括主题 "
  + "(直接给短名, 不带频道名、不加引号), 调用一次 room({room:\"" + room + "\", title:\"<短名>\", auto:true}); "
  + "已有显式名字时会被忽略。只做这一次, 不要为此在频道里发言或回复; 本轮仍照常回应人的话。";

/** 去重标记行的正文 (只给 room_read / 账本读者看, 不唤醒谁)。 */
export const postNameMarkerText = SYSTEM_HEAD + "已提示领主给本帖起短名 (一次性)";
