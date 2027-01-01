// 成员结束的离座 (契约 §4): 从本机各 room 退出, 名下 duty 由 daemon 收掉 (leaveOps: 人问的转 host, 其余落 canceled 唤醒提问者)。
// stop_wizard end / forget / memory steward 收工 / 节点撤销 (node-seat.ts revoke) 共用这一个。
// 单个 room 写失败只记日志、接着退别的 room; 回失败的 room 数 —— 调用方据此决定要不要留着记录等下一次补 (撤销要, 见 node-seat.ts)。
import type { Logger } from "pino";
import { DAEMON, leaveOps, whoKey, type RoomOp, type RoomState, type Who } from "../shared/room.js";

export interface LeaveRoomsDeps {
  uidOf: (target: string) => string | undefined;
  /** 只扫本机 room: 副本 room 的座位是中枢的 (本地写必抛 ReplicaReadonly), 副本上的离座由中枢处理。 */
  roomIds: () => string[];
  roomState: (id: string) => RoomState | undefined;
  write: (room: string, ops: readonly RoomOp[]) => void;
  log: Logger;
  now?: () => number;
}

/** (target, why) → 没写成的 room 数 (0 = 都退了, 或它本来就不在任何 room)。 */
export const createLeaveRooms = (deps: LeaveRoomsDeps) => (target: string, why: string): number => {
  const uid = deps.uidOf(target);
  if (!uid) return 0;
  const who: Who = { kind: "wizard", id: uid };
  const at = (deps.now ?? Date.now)();
  let failed = 0;
  for (const room of deps.roomIds()) {
    const s = deps.roomState(room);
    if (!s?.members.has(whoKey(who))) continue;
    try { deps.write(room, leaveOps(s, who, DAEMON, at, why)); }
    catch (e) { failed += 1; deps.log.warn({ room, target, err: (e as Error).message }, "room: 退役离群失败"); }
  }
  return failed;
};
