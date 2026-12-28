// 路由里「按 id 取 room 账本」的纯判定: 取不到时分清是没有 (404) 还是有但读不出 (503, 账本 / 归档 gz 损坏)。
// roomResolve 对归档 room 只 peek (索引轻状态能解析成功), 随后真读写才恢复 —— 恢复失败时 roomState 返回 undefined,
// 路由里 `roomState(x)!` 会抛 TypeError 被兜成 500; 这里把它变成可读的错误。
import type { RoomState } from "../shared/room.js";

export type RoomLookup = { ok: true; state: RoomState } | { ok: false; status: 404 | 503; reason: string };

/** `load` = 真读 (归档的先恢复, 读不出 = undefined); `known` = 索引 / 盘上认得这个 id (peek 得到)。 */
export const lookupRoom = (load: (id: string) => RoomState | undefined, known: (id: string) => boolean, id: string, label: string = id): RoomLookup => {
  const state = load(id);
  if (state) return { ok: true, state };
  return known(id)
    ? { ok: false, status: 503, reason: label + " 的账本读不出 (损坏或归档恢复失败), 暂时不能读写; 看 daemon 日志 / 联系人处理" }
    : { ok: false, status: 404, reason: "没有这个 room 的账本: " + id };
};
