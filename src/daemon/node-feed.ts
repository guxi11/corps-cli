// 中枢侧下行 (阶段 2 步骤 4, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `pull` / `rows` / `seen`): node-attach 的 frameRoute
// 收到这两种帧时调这里。纯切片 / 校验在 shared/node-replica.ts。
//  - pull: 本节点已入座的 room (它名下任一远端记录是成员) 按游标回账本 op 原样; 都没有新 op 就挂着, 任一相关 room 有写入
//    (RoomStore onAppend → notify) 或 waitMs 到点才回 —— 事件唤醒, 不轮询。游标里报了、不在座的 room 只按 classify 给 (附录 A.6
//    「离座判定」: 本节点 uid 的 leave op 为止, 其余 gone 空段) —— pull 不是读任意 room 的口子。每节点同时只挂一个 pull。
//  - seen: 校验 uid 属本节点且在该 room、upTo (读到的 msg seq) ≤ 最大 seq、不回退, 由中枢写 seen op (它随后照常下行, 节点据此撤覆盖层)。
// 中枢 pump 对远端成员继续不投 (room-hub deliver 开头已 return), 唤醒由节点 pump 按行上的 wake 判。
import type { Logger } from "pino";
import { clampWait, judgeSeen, seenAt, parseCursors, planRows, type FeedRoom, type RowsPlan } from "../shared/node-replica.js";
import { whoKey, type RoomOp, type RoomState, type Who } from "../shared/room.js";

export interface HubFeedDeps {
  ids: () => string[];
  opsAfter: (room: string, n: number) => RoomOp[];
  roomState: (room: string) => RoomState | undefined;
  /** 归档了的 room (不给 = 没有归档): 它的成员只看归档索引里的快照, 不为判权限把它解出来。 */
  archived?: (room: string) => RoomState | undefined;
  /** 名册里的远端成员 (node = 它住的节点)。 */
  remotes: () => ReadonlyArray<{ uid?: string; node?: string }>;
  /** 成员 uid → 中枢显示名 (rows 每个 room 条目附 names, 节点渲染用; 认不出 = undefined)。 */
  nameOf?: (uid: string) => string | undefined;
  /** 中枢写 seen op 的口子 (hub.write)。 */
  write: (room: string, ops: readonly RoomOp[]) => void;
  log: Logger;
  now?: () => number;
}

interface Waiter { nodeId: string; rooms: ReadonlySet<string>; wake: () => void }
/** 一个节点的入座缓存: 它名下的 uid + 有这些 uid 在座的 room。成员变动 (join / leave) 的 append 增量改, uid 集合一变整份重建。 */
interface Seats { uids: Set<string>; rooms: Set<string> }

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every((x) => b.has(x));
const isMembership = (o: RoomOp): boolean => o.op === "join" || o.op === "leave";

export const createHubFeed = (deps: HubFeedDeps) => {
  const now = deps.now ?? Date.now;
  const waiters = new Set<Waiter>();
  /** 每个节点同时只挂一个 pull: 新的来了, 旧的当场回空 rows (节点那头早已超时放弃它)。 */
  const active = new Map<string, () => void>();
  const seats = new Map<string, Seats>();
  const uidsOf = (nodeId: string): Set<string> => new Set(deps.remotes().filter((w) => w.node === nodeId && w.uid).map((w) => w.uid!));
  const hasMember = (s: RoomState | undefined, uids: ReadonlySet<string>): boolean =>
    !!s && [...uids].some((u) => s.members.has(whoKey({ kind: "wizard", id: u })));
  const stateOf = (room: string): RoomState | undefined => { try { return deps.roomState(room); } catch { return undefined; } };
  /** 本节点此刻的入座: 名下 uid 没变就用缓存 (只在缓存的 room 里复核), 变了才全量扫一遍。 */
  const seatsOf = (nodeId: string): Seats => {
    const uids = uidsOf(nodeId);
    const hit = seats.get(nodeId);
    if (hit && sameSet(hit.uids, uids)) return hit;
    const s: Seats = { uids, rooms: new Set(uids.size ? deps.ids().filter((r) => hasMember(stateOf(r), uids)) : []) };
    seats.set(nodeId, s);
    return s;
  };
  const feedOf = (room: string): FeedRoom => ({ room, rev: stateOf(room)?.rev ?? 0, opsAfter: (n) => deps.opsAfter(room, n) });

  /** 该 room 里成员 (wizard) 的 uid → 名字: 节点名册里没有中枢成员, 没有它就渲染成 `.w…`。只含这个 room 的成员 (已入座的才下行)。 */
  const namesOf = (room: string): Record<string, string> => {
    const s = stateOf(room);
    if (!s || !deps.nameOf) return {};
    return Object.fromEntries([...s.members.values()].flatMap((m) => {
      const n = m.who.kind === "wizard" ? deps.nameOf!(m.who.id) : undefined;
      return n ? [[m.who.id, n]] : [];
    }));
  };

  /** 游标里报了、此刻不在座的 room 归哪类 (附录 A.6):
   *  - 归档快照里本节点还在座 = 当在座 (照常解出来给);
   *  - 账本里有本节点 uid 的 leave op (离座) = 给到那条 leave 为止再 gone;
   *  - 其余 (没有这个 room / 从没入座 / 远端记录已删 / 归档了且不在座) = gone 空段, 一个 op 都不给 —— pull 不是读任意 room 的口子。 */
  const classify = (room: string, uids: ReadonlySet<string>): { seated: true } | { seated: false; upTo: number } => {
    const arc = deps.archived?.(room);
    if (arc) return hasMember(arc, uids) ? { seated: true } : { seated: false, upTo: 0 };
    const s = stateOf(room);
    if (!s || ![...uids].some((u) => s.everMembers.has(whoKey({ kind: "wizard", id: u })))) return { seated: false, upTo: 0 };
    const ops = deps.opsAfter(room, 0);
    let upTo = 0;
    ops.forEach((o, i) => { if (o.op === "leave" && o.who.kind === "wizard" && uids.has(o.who.id)) upTo = i + 1; });
    return { seated: false, upTo };
  };

  const plan = (nodeId: string, cursors: Readonly<Record<string, number>>): { plan: RowsPlan; seated: string[] } => {
    const mine = seatsOf(nodeId);
    const seated = [...mine.rooms].filter((r) => hasMember(stateOf(r), mine.uids));
    const set = new Set(seated);
    const left: FeedRoom[] = [];
    for (const r of Object.keys(cursors).filter((x) => !set.has(x))) {
      const c = classify(r, mine.uids);
      if (c.seated) { seated.push(r); mine.rooms.add(r); continue; }
      left.push(c.upTo ? { room: r, rev: c.upTo, opsAfter: (n) => deps.opsAfter(r, n).slice(0, Math.max(0, c.upTo - n)) } : { room: r, rev: 0, opsAfter: () => [] });
    }
    return { plan: planRows(seated.map(feedOf), left, cursors), seated };
  };

  /** RoomStore onAppend: 叫醒在等这个 room 的 pull。相关 = 挂起时已入座 / 游标里报过的 room, 或这次写入让本节点成员进了这个 room。
   *  不带 ops (老调用) 当成员变动处理。 */
  const notify = (room: string, ops?: readonly RoomOp[]): void => {
    const membership = !ops || ops.some(isMembership);
    if (membership) {
      // 入座时远端记录与 join 是同一拍里新建的: uid 集合现算 (seatsOf 发现变了就重建), 再按这个 room 的成员增量改。
      const s = stateOf(room);
      for (const nodeId of [...seats.keys()]) {
        const mine = seatsOf(nodeId);
        if (hasMember(s, mine.uids)) mine.rooms.add(room); else mine.rooms.delete(room);
      }
    }
    for (const w of [...waiters]) if (w.rooms.has(room) || (membership && !!seats.get(w.nodeId)?.rooms.has(room))) w.wake();
  };

  const pull = async (nodeId: string, f: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const cursors = parseCursors(f.cursors);
    const waitMs = clampWait(f.waitMs);
    // 整个 pull 一只定时器 (墙钟): 到点 = 回当前结果 (可为空)。
    let expired = waitMs === 0;
    let superseded = false;
    let current: Waiter | undefined;
    const cancel = (): void => { superseded = true; current?.wake(); };
    active.get(nodeId)?.();
    active.set(nodeId, cancel);
    const timer = waitMs ? setTimeout(() => { expired = true; current?.wake(); }, waitMs) : undefined;
    try {
      for (;;) {
        if (superseded) return { type: "rows", rooms: [] };
        const p = plan(nodeId, cursors);
        if (p.plan.rooms.length || expired) {
          if (p.plan.rooms.length) deps.log.debug({ nodeId, rooms: p.plan.rooms.map((r) => ({ room: r.room, from: r.from, n: r.ops.length, gone: r.gone })), more: p.plan.more }, "nodes: rows");
          return { type: "rows", rooms: p.plan.rooms.map((r) => ({ ...r, names: r.gone && !r.ops.length ? {} : namesOf(r.room) })), ...(p.plan.more ? { more: true } : {}) };
        }
        await new Promise<void>((resolve) => {
          const w: Waiter = { nodeId, rooms: new Set([...p.seated, ...Object.keys(cursors)]), wake: () => { waiters.delete(w); resolve(); } };
          current = w;
          waiters.add(w);
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (current) waiters.delete(current);
      if (active.get(nodeId) === cancel) active.delete(nodeId);
    }
  };

  const seen = (nodeId: string, f: Record<string, unknown>): Record<string, unknown> => {
    const uid = typeof f.uid === "string" ? f.uid : "";
    const room = typeof f.room === "string" ? f.room : "";
    // 读到的 msg seq 叫 upTo: 帧上的 seq 是公共帧序号 (附录 A.2), 不能复用。
    const seq = typeof f.upTo === "number" ? f.upTo : NaN;
    const idem = typeof f.idem === "string" ? { idem: f.idem } : {};
    const who: Who = { kind: "wizard", id: uid };
    const s = room ? stateOf(room) : undefined;
    const m = s?.members.get(whoKey(who));
    const uidNode = deps.remotes().find((w) => w.uid === uid)?.node;
    const lastBatch = m?.batches[m.batches.length - 1] ?? 0;
    const sent = seenAt(f.batchAt, lastBatch, now());
    const at = sent ?? now();
    const v = judgeSeen({ uidNode, nodeId, roomExists: !!s, isMember: !!m, seq, maxSeq: s?.seq ?? 0, curSeen: m?.seen ?? 0, at: sent, lastBatch });
    if (!v.ok) {
      deps.log.warn({ nodeId, uid, room, seq, code: v.code }, `nodes: seen 被拒 — ${v.reason}`);
      return { type: "error", ...idem, code: v.code, reason: v.reason, retry: false };
    }
    if (!v.dup) deps.write(room, [{ op: "seen", at, room, who, seq, batch: true }]);
    // at = 这一批在中枢账本上的批次时刻 (dup = 已记的那一批): 节点覆盖层按它判「中枢 seen 已下行」。
    return { type: "ack", ...idem, at: v.dup ? lastBatch : at, ...(v.dup ? { dup: true } : {}) };
  };

  return { pull, seen, notify, waiting: (): number => waiters.size };
};

export type HubFeed = ReturnType<typeof createHubFeed>;
