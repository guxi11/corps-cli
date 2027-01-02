// 中枢侧下行 (阶段 2 步骤 4, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `pull` / `rows` / `seen`): node-attach 的 frameRoute
// 收到这两种帧时调这里。纯切片 / 校验在 shared/node-replica.ts。
//  - pull: 本节点已入座的 room (它名下任一远端记录是成员) 按游标回账本 op 原样; 都没有新 op 就挂着, 任一相关 room 有写入
//    (RoomStore onAppend → notify) 或 waitMs 到点才回 —— 事件唤醒, 不轮询。游标里报了、不在座的 room 只按 classify 给 (附录 A.6
//    「离座判定」: 本节点 uid 的 leave op 为止, 其余 gone 空段) —— pull 不是读任意 room 的口子。每节点同时只挂一个 pull。
//  - seen: 校验 uid 属本节点且在该 room、upTo (读到的 msg seq) ≤ 最大 seq、不回退, 由中枢写 seen op (它随后照常下行, 节点据此撤覆盖层)。
// 中枢 pump 对远端成员继续不投 (room-hub deliver 开头已 return), 唤醒由节点 pump 按行上的 wake 判。
import type { Logger } from "pino";
import { BATCH_MAP_MAX, clampWait, judgeSeen, parseCursors, parseSkip, planRows, rotate, type FeedRoom, type RowsPlan } from "../shared/node-replica.js";
import { REPLICA_RESEAT_REFUSAL } from "../shared/node-seat.js";
import { applyOp, emptyRoom, holderOf, openDuties, sameWho, whoKey, type RoomOp, type RoomState, type Who } from "../shared/room.js";

export interface HubFeedDeps {
  ids: () => string[];
  opsAfter: (room: string, n: number) => RoomOp[];
  roomState: (room: string) => RoomState | undefined;
  /** 归档了的 room (不给 = 没有归档): 归档索引里的快照 + 归档时的 op 数。判在座 / 判有没有新 op 都只看它, 不为此把 room 解出来
   *  (在座 room 每次 plan 都解档 = 永远归档不住); 真有新 op 要给时 opsAfter 才解。 */
  archived?: (room: string) => { state: RoomState; rev: number } | undefined;
  /** rows 上限 (测试注入小值)。 */
  lim?: { maxOps: number; maxBytes: number };
  /** 名册里的远端成员 (node = 它住的节点)。 */
  remotes: () => ReadonlyArray<{ uid?: string; node?: string }>;
  /** 成员 uid → 中枢显示名 (rows 每个 room 条目附 names, 节点渲染用; 认不出 = undefined)。 */
  nameOf?: (uid: string) => string | undefined;
  /** 本部署作为节点拿到的只读副本 (一跳、不传递信任: 下游的 seen 不写, 否则 hub.write 被副本闸抛错成 409)。 */
  isReplica?: (room: string) => boolean;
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
  /** 不解档的状态: 归档了的看索引快照, 其余照常。 */
  const peekOf = (room: string): RoomState | undefined => deps.archived?.(room)?.state ?? stateOf(room);
  /** rev 也不解档 (归档的用归档时的 op 数); opsAfter 只在 rev > 游标时才被 planRows 调到 —— 那时才真解档。 */
  const feedOf = (room: string): FeedRoom => ({ room, rev: deps.archived?.(room)?.rev ?? stateOf(room)?.rev ?? 0, opsAfter: (n) => deps.opsAfter(room, n) });

  /** 成员 (wizard) 的 uid → 名字: 节点名册里没有中枢成员, 没有它就渲染成 `.w…`。s = 在座 room 此刻的状态 / 离座 room 截止 op 处的状态
   *  (按当前成员表会带出离座后才进来的人)。 */
  const namesOf = (s: RoomState | undefined): Record<string, string> => {
    if (!s || !deps.nameOf) return {};
    return Object.fromEntries([...s.members.values()].flatMap((m) => {
      const n = m.who.kind === "wizard" ? deps.nameOf!(m.who.id) : undefined;
      return n ? [[m.who.id, n]] : [];
    }));
  };

  /** 游标里报了、此刻不在座的 room 归哪类 (附录 A.6):
   *  - 归档快照里本节点还在座 = 当在座 (照常解出来给);
   *  - 账本里有本节点 uid 的 leave op (离座) = 给到那条 leave 为止再 gone;
   *  - 其余 (没有这个 room / 从没入座 / 远端记录已删 / 归档了且不在座) = gone 空段, 一个 op 都不给 —— pull 不是读任意 room 的口子。
   *  本部署作为节点拿到的副本一律 gone 空段 (一跳, §8.8): 副本的成员表 / leave 是上游中枢的, 下游节点预登记一个恰在里面的 uid
   *  (本部署名册里没有它, 收得下) 就会被当成在座 / 离座, 拿到上游账本。 */
  const classify = (room: string, uids: ReadonlySet<string>): { seated: true } | { seated: false; upTo: number; at?: RoomState } => {
    if (deps.isReplica?.(room)) return { seated: false, upTo: 0 };
    const arc = deps.archived?.(room);
    if (arc) return hasMember(arc.state, uids) ? { seated: true } : { seated: false, upTo: 0 };
    const s = stateOf(room);
    if (!s || ![...uids].some((u) => s.everMembers.has(whoKey({ kind: "wizard", id: u })))) return { seated: false, upTo: 0 };
    const ops = deps.opsAfter(room, 0);
    let upTo = 0;
    ops.forEach((o, i) => { if (o.op === "leave" && o.who.kind === "wizard" && uids.has(o.who.id)) upTo = i + 1; });
    return { seated: false, upTo, ...(upTo ? { at: ops.slice(0, upTo).reduce(applyOp, emptyRoom(room)) } : {}) };
  };

  /** 本节点的在座全量 (rows / hello ack 的 seats, §8.9-3): 名下每个 uid 坐在哪些 room —— 只在入座缓存的 room 里查, 不全量扫目录。
   *  有记录没入座的 uid 也列 (rooms 空): 节点据此知道中枢还认它。 */
  const seatTable = (nodeId: string): Array<{ uid: string; name: string; rooms: string[] }> => {
    const mine = seatsOf(nodeId);
    const states = [...mine.rooms].map((r) => [r, peekOf(r)] as const);
    return [...mine.uids].map((uid) => ({
      uid, name: deps.nameOf?.(uid) ?? "",
      rooms: states.filter(([, s]) => !!s?.members.has(whoKey({ kind: "wizard", id: uid }))).map(([r]) => r),
    }));
  };

  /** 每个节点一个轮转起点: 截断时不总让排前面的 room 占满每一帧。 */
  const rot = new Map<string, number>();
  const plan = (nodeId: string, cursors: Readonly<Record<string, number>>, skip: ReadonlySet<string>): { plan: RowsPlan; seated: string[]; names: (room: string) => Record<string, string> } => {
    const mine = seatsOf(nodeId);
    const seated = [...mine.rooms].filter((r) => !skip.has(r) && hasMember(peekOf(r), mine.uids));
    const set = new Set(seated);
    const left: FeedRoom[] = [];
    const cut = new Map<string, RoomState>();
    for (const r of Object.keys(cursors).filter((x) => !set.has(x) && !skip.has(x))) {
      const c = classify(r, mine.uids);
      if (c.seated) { seated.push(r); mine.rooms.add(r); continue; }
      if (c.at) cut.set(r, c.at);
      left.push(c.upTo ? { room: r, rev: c.upTo, opsAfter: (n) => deps.opsAfter(r, n).slice(0, Math.max(0, c.upTo - n)) } : { room: r, rev: 0, opsAfter: () => [] });
    }
    const k = rot.get(nodeId) ?? 0;
    rot.set(nodeId, k + 1);
    return { plan: planRows(rotate(seated, k).map(feedOf), left, cursors, deps.lim), seated, names: (room) => namesOf(cut.get(room) ?? stateOf(room)) };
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

  /** 占位后仍超单帧上限的 op (没有 text 可截): 每个 (room, op 序号) 记一次 error —— 它照发会被 svr 以 1009 断连、重连后又是它,
   *  日志 + 中枢 /status 的 nodes.oversizeOps 是运营者唯一看得见的信号。 */
  const oversized = new Set<string>();
  const reportOversize = (nodeId: string, xs: RowsPlan["oversize"]): void => {
    for (const x of xs ?? []) {
      const k = `${x.room}|${x.n}`;
      if (oversized.has(k)) continue;
      oversized.add(k);
      deps.log.error({ nodeId, room: x.room, op: x.n, bytes: x.bytes }, "nodes: op 超过链路单帧上限且没有 text 可截, 下行会被断连");
    }
  };

  const pull = async (nodeId: string, f: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const cursors = parseCursors(f.cursors);
    const skip = parseSkip(f.skip);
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
        const p = plan(nodeId, cursors, skip);
        reportOversize(nodeId, p.plan.oversize);
        if (p.plan.rooms.length || expired) {
          if (p.plan.rooms.length) deps.log.debug({ nodeId, rooms: p.plan.rooms.map((r) => ({ room: r.room, from: r.from, n: r.ops.length, gone: r.gone })), more: p.plan.more }, "nodes: rows");
          return { type: "rows", rooms: p.plan.rooms.map((r) => ({ ...r, names: r.gone && !r.ops.length ? {} : p.names(r.room) })), ...(p.plan.more ? { more: true } : {}), seats: seatTable(nodeId) };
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

  /** (节点, batchAt) → 中枢批次时刻: 同一批跨 room 落同一个中枢时刻, 重发认得出; 批次时刻一律中枢的钟 (节点钟快慢都不影响)。 */
  const batchMap = new Map<string, number>();
  const hubBatchAt = (nodeId: string, batchAt: number, at: number): number => {
    const k = `${nodeId}|${batchAt}`;
    const hit = batchMap.get(k);
    if (hit !== undefined) return hit;
    batchMap.set(k, at);
    if (batchMap.size > BATCH_MAP_MAX) batchMap.delete(batchMap.keys().next().value!);
    return at;
  };

  const seen = (nodeId: string, f: Record<string, unknown>): Record<string, unknown> => {
    const uid = typeof f.uid === "string" ? f.uid : "";
    const room = typeof f.room === "string" ? f.room : "";
    // 读到的 msg seq 叫 upTo: 帧上的 seq 是公共帧序号 (附录 A.2), 不能复用。
    const seq = typeof f.upTo === "number" ? f.upTo : NaN;
    const idem = typeof f.idem === "string" ? { idem: f.idem } : {};
    const who: Who = { kind: "wizard", id: uid };
    if (room && deps.isReplica?.(room)) return { type: "error", ...idem, code: "room-refused", reason: REPLICA_RESEAT_REFUSAL, retry: false };
    const s = room ? stateOf(room) : undefined;
    const m = s?.members.get(whoKey(who));
    const uidNode = deps.remotes().find((w) => w.uid === uid)?.node;
    const lastBatch = m?.batches[m.batches.length - 1] ?? 0;
    const t = now();
    const named = typeof f.batchAt === "number" && Number.isFinite(f.batchAt) ? f.batchAt : undefined;
    const assignPending = !!s && openDuties(s).some((d) => d.via === "assign" && d.at > lastBatch && sameWho(holderOf(s, d), who));
    const v = judgeSeen({ uidNode, nodeId, roomExists: !!s, isMember: !!m, seq, maxSeq: s?.seq ?? 0, curSeen: m?.seen ?? 0, assignPending });
    if (!v.ok) {
      deps.log.warn({ nodeId, uid, room, seq, code: v.code }, `nodes: seen 被拒 — ${v.reason}`);
      return { type: "error", ...idem, code: v.code, reason: v.reason, retry: false };
    }
    // 批次时刻 = 中枢的钟, 且不早于该成员已记的最近一批 (批次不倒退)。
    const at = v.dup ? lastBatch : Math.max(named === undefined ? t : hubBatchAt(nodeId, named, t), lastBatch);
    // 同 seq 且这一批已记过 (同一 batchAt 重放映射回旧时刻) = 也是 dup: assign 还悬着也写不出第二行。
    if (v.dup || (seq === (m?.seen ?? 0) && at <= lastBatch)) return { type: "ack", ...idem, at: lastBatch, dup: true };
    deps.write(room, [{ op: "seen", at, room, who, seq, batch: true }]);
    // at = 这一批在中枢账本上的批次时刻: 节点覆盖层按它判「中枢 seen 已下行」(同一个钟)。
    return { type: "ack", ...idem, at };
  };

  return { pull, seen, notify, seatTable, waiting: (): number => waiters.size, oversize: (): number => oversized.size };
};

export type HubFeed = ReturnType<typeof createHubFeed>;
