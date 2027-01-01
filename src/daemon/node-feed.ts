// 中枢侧下行 (阶段 2 步骤 4, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `pull` / `rows` / `seen`): node-attach 的 frameRoute
// 收到这两种帧时调这里。纯切片 / 校验在 shared/node-replica.ts。
//  - pull: 本节点已入座的 room (它名下任一远端记录是成员) 按游标回账本 op 原样; 都没有新 op 就挂着, 任一相关 room 有写入
//    (RoomStore onAppend → notify) 或 waitMs 到点才回 —— 事件唤醒, 不轮询。
//  - seen: 校验 uid 属本节点且在该 room、upTo (读到的 msg seq) ≤ 最大 seq、不回退, 由中枢写 seen op (它随后照常下行, 节点据此撤覆盖层)。
// 中枢 pump 对远端成员继续不投 (room-hub deliver 开头已 return), 唤醒由节点 pump 按行上的 wake 判。
import type { Logger } from "pino";
import { clampWait, judgeSeen, parseCursors, planRows, type FeedRoom, type RowsPlan } from "../shared/node-replica.js";
import { whoKey, type RoomOp, type RoomState, type Who } from "../shared/room.js";

export interface HubFeedDeps {
  ids: () => string[];
  opsAfter: (room: string, n: number) => RoomOp[];
  roomState: (room: string) => RoomState | undefined;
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

export const createHubFeed = (deps: HubFeedDeps) => {
  const now = deps.now ?? Date.now;
  const waiters = new Set<Waiter>();
  const uidsOf = (nodeId: string): Set<string> => new Set(deps.remotes().filter((w) => w.node === nodeId && w.uid).map((w) => w.uid!));
  const hasMember = (room: string, uids: ReadonlySet<string>): boolean => {
    const s = deps.roomState(room);
    return !!s && [...uids].some((u) => s.members.has(whoKey({ kind: "wizard", id: u })));
  };
  const seatedRooms = (uids: ReadonlySet<string>): string[] => (uids.size ? deps.ids().filter((r) => hasMember(r, uids)) : []);
  const feedOf = (room: string): FeedRoom => ({ room, rev: deps.roomState(room)?.rev ?? 0, opsAfter: (n) => deps.opsAfter(room, n) });

  /** 该 room 里成员 (wizard) 的 uid → 名字: 节点名册里没有中枢成员, 没有它就渲染成 `.w…`。只含这个 room 的成员 (已入座的才下行)。 */
  const namesOf = (room: string): Record<string, string> => {
    const s = deps.roomState(room);
    if (!s || !deps.nameOf) return {};
    return Object.fromEntries([...s.members.values()].flatMap((m) => {
      const n = m.who.kind === "wizard" ? deps.nameOf!(m.who.id) : undefined;
      return n ? [[m.who.id, n]] : [];
    }));
  };

  const plan = (nodeId: string, cursors: Readonly<Record<string, number>>): { plan: RowsPlan; seated: string[]; uids: Set<string> } => {
    const uids = uidsOf(nodeId);
    const seated = seatedRooms(uids);
    const set = new Set(seated);
    const left = Object.keys(cursors).filter((r) => !set.has(r));
    return { plan: planRows(seated.map(feedOf), left.map(feedOf), cursors), seated, uids };
  };

  /** RoomStore onAppend: 叫醒在等这个 room 的 pull。相关 = 挂起时已入座 / 游标里报过的 room, 或此刻有本节点成员的 room (新入座的 join 也唤醒)。 */
  const notify = (room: string): void => {
    // 成员表现算 (不用挂起时的快照): 入座时远端记录与 join 是同一拍里新建的, 挂起那一刻它还不在名册上。
    for (const w of [...waiters]) if (w.rooms.has(room) || hasMember(room, uidsOf(w.nodeId))) w.wake();
  };

  const pull = async (nodeId: string, f: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const cursors = parseCursors(f.cursors);
    const waitMs = clampWait(f.waitMs);
    // 整个 pull 一只定时器 (墙钟): 到点 = 回当前结果 (可为空)。
    let expired = waitMs === 0;
    let current: Waiter | undefined;
    const timer = waitMs ? setTimeout(() => { expired = true; current?.wake(); }, waitMs) : undefined;
    try {
      for (;;) {
        const p = plan(nodeId, cursors);
        if (p.plan.rooms.length || expired) {
          if (p.plan.rooms.length) deps.log.debug({ nodeId, rooms: p.plan.rooms.map((r) => ({ room: r.room, from: r.from, n: r.ops.length, gone: r.gone })), more: p.plan.more }, "nodes: rows");
          return { type: "rows", rooms: p.plan.rooms.map((r) => ({ ...r, names: namesOf(r.room) })), ...(p.plan.more ? { more: true } : {}) };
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
    }
  };

  const seen = (nodeId: string, f: Record<string, unknown>): Record<string, unknown> => {
    const uid = typeof f.uid === "string" ? f.uid : "";
    const room = typeof f.room === "string" ? f.room : "";
    // 读到的 msg seq 叫 upTo: 帧上的 seq 是公共帧序号 (附录 A.2), 不能复用。
    const seq = typeof f.upTo === "number" ? f.upTo : NaN;
    const idem = typeof f.idem === "string" ? { idem: f.idem } : {};
    const who: Who = { kind: "wizard", id: uid };
    const s = room ? deps.roomState(room) : undefined;
    const m = s?.members.get(whoKey(who));
    const uidNode = deps.remotes().find((w) => w.uid === uid)?.node;
    const v = judgeSeen({ uidNode, nodeId, roomExists: !!s, isMember: !!m, seq, maxSeq: s?.seq ?? 0, curSeen: m?.seen ?? 0 });
    if (!v.ok) {
      deps.log.warn({ nodeId, uid, room, seq, code: v.code }, `nodes: seen 被拒 — ${v.reason}`);
      return { type: "error", ...idem, code: v.code, reason: v.reason, retry: false };
    }
    if (!v.dup) deps.write(room, [{ op: "seen", at: now(), room, who, seq, batch: true }]);
    return { type: "ack", ...idem, ...(v.dup ? { dup: true } : {}) };
  };

  return { pull, seen, notify, waiting: (): number => waiters.size };
};

export type HubFeed = ReturnType<typeof createHubFeed>;
