// 远端成员忙闲上报 (阶段 2 步骤 6 续, 契约 docs/design/multi-deploy-cochannel.md 附录 A.7): 节点 → 中枢的 `busy` 帧。
// 载荷 `{uids: {<uid>: {busy, parked}}}` 是该节点已入座成员的**全量**快照, 中枢整份覆盖, 不走幂等队列 —— 丢一帧下一帧补上。
// 中枢只在「链路通 + 快照没过期 + 快照里有这个 uid」时认它; 其余一律「未知 = 忙」(不催、不收账)。
import type { ParkKind } from "./room-overdue.js";

export interface BusyReport { busy: boolean; parked: ParkKind | false }
export type BusySnapshot = Record<string, BusyReport>;
/** 中枢记的一个节点的最近一份快照 (at = 中枢收到的时刻, 中枢的钟)。 */
export interface BusyEntry { at: number; uids: BusySnapshot }

/** 节点心跳: 忙闲没变也至少这么久报一次全量。 */
export const BUSY_HEARTBEAT_MS = 60_000;
/** 中枢: 超过 2 个心跳没收到 = 快照过期 (节点卡住 / 老节点只报过一次)。 */
export const BUSY_STALE_MS = 2 * BUSY_HEARTBEAT_MS;

const parkOf = (x: unknown): ParkKind | false => (x === "card" || x === "prompt" ? x : false);

/** 解析 busy 帧: 只留 mine(uid) 为真 (本节点的远端成员) 且 busy 是布尔的条目; 其余丢掉, 不报错。 */
export const parseBusyFrame = (f: Record<string, unknown>, mine: (uid: string) => boolean): BusySnapshot => {
  const raw = f.uids && typeof f.uids === "object" && !Array.isArray(f.uids) ? (f.uids as Record<string, unknown>) : {};
  return Object.fromEntries(Object.entries(raw).flatMap(([uid, v]) => {
    const r = v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
    return r && typeof r.busy === "boolean" && mine(uid) ? [[uid, { busy: r.busy, parked: parkOf(r.parked) }]] : [];
  }));
};

/** 中枢收下一帧 busy: 只留本节点 (nodeOf(uid) === nodeId) 的远端成员, at 记中枢收到的时刻。 */
export const busyEntryOf = (f: Record<string, unknown>, nodeId: string, nodeOf: (uid: string) => string | undefined, now: number): BusyEntry =>
  ({ at: now, uids: parseBusyFrame(f, (u) => nodeOf(u) === nodeId) });

/** 中枢查一个远端 uid 的上报: 断链 (linkSince = undefined) / 没上报 / 过期 / 快照早于这条链路 / 快照里没有它 = undefined (未知)。
 *  linkSince = svr 报的这条连接的连通起点 (svr 与中枢 daemon 同机, 同一个钟): 断了又很快重连时, 断链前那份「闲」不算数,
 *  等节点在新连接上报来 (新连接它立刻报全量, busyDue)。 */
export const freshReport = (entry: BusyEntry | undefined, uid: string, now: number, linkSince: number | undefined): BusyReport | undefined =>
  linkSince !== undefined && entry && entry.at >= linkSince && now - entry.at <= BUSY_STALE_MS ? entry.uids[uid] : undefined;

const sameSnapshot = (a: BusySnapshot, b: BusySnapshot): boolean => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] !== undefined && a[k]!.busy === b[k]!.busy && a[k]!.parked === b[k]!.parked);
};

/** 节点上一次成功报出去的那份 (upSince = 当时那条连接的连通起点)。 */
export interface BusySent { upSince: number; at: number; uids: BusySnapshot }

/** 节点这一拍要不要报: 新连接 (upSince 变了) 报全量 / 快照变了 / 距上次满一个心跳。 */
export const busyDue = (last: BusySent | undefined, snap: BusySnapshot, upSince: number, now: number): boolean =>
  !last || last.upSince !== upSince || !sameSnapshot(last.uids, snap) || now - last.at >= BUSY_HEARTBEAT_MS;
