// index.ts 里两处「把纯函数接到路由 / 入站」的小胶水, 抽成可注入依赖的函数好单测 (只抽取, 不改行为)。
import { newSessionNote, pickSoleOwed } from "../shared/room-view.js";
import type { RoomState, Who } from "../shared/room.js";

/** chat_reply 的 `re`: 调用方**给了**这个键 (哪怕是空值) 就按显式走 —— 空值由路由照旧回 400 「re required」;
 *  没给才取「本轮唯一欠着的 duty」。implied 时回包要带上选中的 re (`extra`), 显式时不加任何东西。 */
export type ReplyRe =
  | { ok: true; re: string[]; implied: boolean; extra: { re?: string[] } }
  | { ok: false; reason: string };
export const resolveReplyRe = (o: {
  /** 请求体里 `re` 的原值: undefined / null = 没给键 (省略); 其余 (含 "" / []) 都算给了 —— 空值照旧由路由 400。 */
  raw: unknown;
  /** 显式给的 re 展开后的消息 id。 */
  explicit: readonly string[];
  states: () => readonly RoomState[];
  me: Who;
  roomLabel: (room: string) => string;
  /** 本轮唤醒它的消息 id (hub.turnMsgIds): 不知道 = undefined (此时省略 re 一律报错、不自动选)。
   *  thunk: 只在省略 re 时才求值 (显式写了 re 就不必去读注册表 / 落盘记录)。 */
  woken: () => readonly string[] | undefined;
}): ReplyRe => {
  if (o.raw !== undefined && o.raw !== null) return { ok: true, re: [...o.explicit], implied: false, extra: {} };
  const woken = o.woken();
  const pick = pickSoleOwed(o.states(), o.me, o.roomLabel, woken ? new Set(woken) : undefined);
  return pick.ok ? { ok: true, re: [pick.msg], implied: true, extra: { re: [pick.msg] } } : pick;
};

/** `/new` 成功之后的钩子 (InboundOpts.afterNew): 算「此前 N 条在账本里」并投进该会话的信箱; 没有 uid / 没读过 = 什么也不做。 */
export const makeNewSessionNoteHook = (d: {
  roomSelfOf: (target: string) => Who | undefined;
  states: () => readonly RoomState[];
  roomLabel: (room: string) => string;
  post: (target: string, text: string) => void;
}): ((target: string) => void) => (target) => {
  const me = d.roomSelfOf(target);
  if (!me) return;
  const note = newSessionNote(d.states(), me, d.roomLabel);
  if (note) d.post(target, note);
};
