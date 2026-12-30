// room 显示名的统一改名入口 (人侧 web / host 的 /room/name 共用): 落 name op + 由系统身份在该 room 写一条
// 「旧名 → 新名」的改名系统行。不建 dm、不要求操作者先 join; 系统行的发言权只走 daemon 内部可信路径
// (RoomHub.systemSay → judge 认 daemon 作者)。
import { RENAME_SYS, normalizeRoomName, renameNoticeText, type RoomOp, type RoomState, type Verdict, type Who } from "../shared/room.js";

export type RenameRoomResult =
  | { ok: true; room: string; name: string; old: string; changed: boolean; messageId?: string }
  | { ok: false; status: number; reason: string };

export interface RenameRoomDeps {
  state: (room: string) => RoomState | undefined;
  /** 改名前的显示名 (显式 title > 聊天名 > 成员名; 由 daemon 的 roomLabel 注入)。 */
  label: (room: string) => string;
  now: () => number;
  write: (room: string, ops: readonly RoomOp[]) => void;
  /** 系统身份往任意 room 发一行 (daemon 内部可信路径)。 */
  systemSay: (room: string, o: { text: string; sys?: string }) => Verdict;
}

/** 改名: name 归一化 (空白合并 / ≤60 字) 后写 name op, 并写一条系统改名消息 (旧显示名 → 新名, 空 = 清空)。
 *  与当前显式 title 相同 / 本来就没有 title 且没给新名 = changed:false, 不写盘也不发消息。 */
export const renameRoomAsSystem = (deps: RenameRoomDeps, room: string, rawName: string, by: Who): RenameRoomResult => {
  const s = deps.state(room);
  if (!s) return { ok: false, status: 404, reason: "没有这个 room: " + room };
  const nm = normalizeRoomName(rawName);
  if (!nm.ok) return { ok: false, status: 400, reason: nm.reason };
  const current = s.title ?? "";
  const old = deps.label(room);
  if (nm.name === current || (!nm.name && !s.title)) {
    return { ok: true, room, name: nm.name, old, changed: false };
  }
  const at = deps.now();
  deps.write(room, [{ op: "name", at, room, title: nm.name, by }]);
  const v = deps.systemSay(room, { text: renameNoticeText(old, nm.name), sys: RENAME_SYS });
  return { ok: true, room, name: nm.name, old, changed: true, ...(v.ok ? { messageId: v.row.id } : {}) };
};

