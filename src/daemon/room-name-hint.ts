// 新建 room (单聊 / 群聊 / agent↔agent dm 等非频道帖) 的起名提示: room 创建后还没有显式名字时,
// 被首条消息 (作者可以是人或 agent) 唤醒的成员在那次注入末尾收到一句一次性 hint, 请它根据消息内容
// 调用 room({room, title}) 起名 (本 room 的成员都能起名, 不再限 host)。
// 与频道帖短名 (channel-post-name.ts) 同一模式: 不单独唤醒, 渲染即落一条不唤醒、对人隐藏的
// trigger 标记行 (ROOM_NAME_SYS) 作去重; 重启 / reload 后读账本仍只提示一次。
import { ROOM_NAME_SYS, rowText, type RoomState } from "../shared/room.js";
import { webShownTitle } from "../shared/web-room.js";
import { SYSTEM_HEAD } from "../shared/brand-ids.js";

export { ROOM_NAME_SYS };

/** 这个 room 该不该请被唤醒的成员起一次名 (纯): 没有显示名、没自动短名、没触发过、且已有可读文字。
 *  web 1:1 room 的 open 自动标题 (`web · 人 ↔ .wizard`) 只是来源占位, 显示层本来就当空 —— 用共享的
 *  webShownTitle 口径判「无名」, 不能拿占位 title 挡掉提示。
 *  「是非帖子 room」「被唤醒者是本 room 可改名的成员」由调用方判, 这里只管 room 自己的状态。 */
export const roomNameDue = (s: RoomState): boolean =>
  !webShownTitle(s.id, s.title ?? "") && !s.alias
  && !s.msgs.some((m) => m.kind === "trigger" && m.sys === ROOM_NAME_SYS)
  && s.msgs.some((m) => m.kind !== "trigger" && m.kind !== "system" && rowText(m).trim() !== "");

/** 随唤醒挂给成员的 hint 正文: 带完整 room id, 明确显式 title (不是 auto:true) 与「只做这一次」。 */
export const roomNameHintText = (room: string): string =>
  "这个 room 还没有名字。根据消息内容用不超过 16 个字概括这个 room 在干什么 (直接给名字, 不带引号, 不加频道名), "
  + "调用一次 room({room:\"" + room + "\", title:\"<名字>\"}) 设置显示名 (本 room 的成员都能设置); "
  + "只做这一次, 本轮仍照常回应。";

/** 去重标记行的正文 (只给 room_read / 账本读者看, 不唤醒谁, rolepage 不显示)。 */
export const roomNameMarkerText = SYSTEM_HEAD + "已提示成员给本 room 起名 (一次性)";
