// 取消沿 `for` 血缘向下传播 (duty 协作评审 P0-①): 上游 duty 被 canceled, 它 `for` 名下 (跨 room) 仍开着的
// 子件也不再需要了。这里只算「该取消哪些」, 落账由 daemon/room-hub.ts cancelDescendants 做 (纯函数, 无 IO)。
import { holderOf, MAX_LINEAGE_DEPTH, openDuties, sameWho, type RoomState, type Who } from "./room.js";

export interface CascadeTarget {
  room: string;
  /** 子 duty 的开账行 id (一条 msg 可能点名多人: 一个 target 覆盖它所有仍开着的槽位)。 */
  msg: string;
  /** 它的 `for` 直接上游 (被取消的根, 或更靠上的已列入 target)。 */
  parent: string;
  /** 离被取消的根几层 (直接子件 = 1)。 */
  depth: number;
  /** 这条 msg 上仍开着的处理人 (去重; 可能含人 —— 人名下的账也关, 只是不唤醒)。 */
  holders: Who[];
}

/** 从 `roots` (刚被取消的 duty 的开账行 id) 沿 `for` 向下 BFS, 收仍开着的子 duty。
 *  - 跨 room: 索引是全部 room 的 `for` 边;
 *  - 已关的中间节点只穿过不收 (它自己没得取消, 但它名下可能还挂着开着的孙辈);
 *  - visited 防环 (`for` 只能指向已存在的行, 本不该成环, 但账本是人写的输入, 不信);
 *  - 深度 ≤ maxDepth (与写侧上限同一个常量: 写侧拒绝更深的, 读到的老账本也不无限下钻);
 *  - 父在前子在后, 同层按 room / seq 稳定排序 (落账顺序可复现)。 */
export const cascadeTargets = (
  states: Iterable<RoomState>,
  roots: readonly string[],
  maxDepth: number = MAX_LINEAGE_DEPTH,
): CascadeTarget[] => {
  const all = [...states];
  const kids = new Map<string, Array<{ id: string; room: string; seq: number }>>();
  const openOf = new Map<string, { room: string; holders: Who[] }>();
  for (const s of all) {
    for (const r of s.msgs) if (r.for) kids.set(r.for, [...(kids.get(r.for) ?? []), { id: r.id, room: s.id, seq: r.seq }]);
    for (const d of openDuties(s)) {
      if (d.kind === "join-req") continue;
      const h = holderOf(s, d);
      if (!h) continue;
      const hit = openOf.get(d.msg) ?? { room: s.id, holders: [] };
      if (!hit.holders.some((x) => sameWho(x, h))) hit.holders.push(h);
      openOf.set(d.msg, hit);
    }
  }
  const seen = new Set<string>(roots);
  const out: CascadeTarget[] = [];
  let level = roots.map((id) => ({ id, parent: id }));
  for (let depth = 1; depth <= maxDepth && level.length; depth += 1) {
    const next: typeof level = [];
    for (const { id: up } of level) {
      const sorted = [...(kids.get(up) ?? [])].sort((a, b) => (a.room < b.room ? -1 : a.room > b.room ? 1 : a.seq - b.seq));
      for (const k of sorted) {
        if (seen.has(k.id)) continue;
        seen.add(k.id);
        const open = openOf.get(k.id);
        if (open) out.push({ room: open.room, msg: k.id, parent: up, depth, holders: open.holders });
        next.push({ id: k.id, parent: up });
      }
    }
    level = next;
  }
  return out;
};
