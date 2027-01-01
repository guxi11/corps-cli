// 节点侧下行 (阶段 2 步骤 4, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `pull` / `rows` / `seen`、A.3、A.6):
//  - 副本表 `<stateDir>/node-replicas.json`: 哪些 room id 是中枢 room 的只读副本 (RoomStore 据此拒本地 append) + 各自游标镜像 n。
//    游标真值是副本文件 fold 出的 rev (与账本同一次 fsync 落盘, 崩在两步之间也不会重抄); 表里的 n 只是镜像, 给人看。
//  - 拉取循环: 链路 up 就常挂一个 pull (中枢挂到有写入 / 20s); 收到 rows 按 from 校验 —— 不连续 = 丢副本从 0 重拉 —— 追加、推游标、kick pump。
//  - seen 覆盖层: 节点 pump 投递成功后不写副本 seen, 经上行队列 (node-outbox.ts, 与 write 同一个 node-outbox.jsonl) 发 `seen` 帧,
//    并记 (uid, room) → seq 挡重投, 直到中枢写的 seen op 下行。覆盖层启动时从队列里未回答的 seen 重建 —— 节点 daemon 重启后
//    已报未回的几条照样挡重投、照样重发 (步骤 4 只在内存, 重启会重投一次)。
// 纯规则在 shared/node-replica.ts。
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "pino";
import { PULL_WAIT_MAX_MS, cursorsFor, judgeRows, overlayCaughtUp, parseNames, parseReplicas, replicaNameOf, replicaUidOf, serializeReplicas, type Replica, type Replicas } from "../shared/node-replica.js";
import { expandHome } from "../shared/paths.js";
import { whoKey, type RoomOp, type RoomState } from "../shared/room.js";
import { sleep as realSleep } from "../shared/std.js";
import type { OutboxEntry } from "./node-outbox.js";

export const replicasFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-replicas.json");

/** 副本表: 读一次进内存, 改了原子写回 (0600)。读不懂 = 当空表 (副本文件还在, 下次拉取按 rev 续上不会重复)。 */
export const openReplicaTable = (stateDir: string, log?: Logger) => {
  const file = replicasFileOf(stateDir);
  let t: Replicas = {};
  try { t = parseReplicas(JSON.parse(readFileSync(file, "utf8"))); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log?.warn({ file, err: (e as Error).message }, "node replica: 副本表读不懂, 按空表起");
  }
  const save = (): void => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, serializeReplicas(t), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  };
  const put = (room: string, r: Replica): void => { t = { ...t, [room]: r }; save(); };
  return { file, is: (room: string): boolean => !!t[room], get: (room: string): Replica | undefined => t[room], all: (): Replicas => t, put,
    /** 中枢成员 uid → 名字 (rows.names 记下的; 节点名册里没有中枢成员)。 */
    nameOf: (uid: string): string | undefined => replicaNameOf(t, uid),
    uidOf: (name: string): string | undefined => replicaUidOf(t, name) };
};
export type ReplicaTable = ReturnType<typeof openReplicaTable>;

export interface DownlinkLink {
  status: () => { state: string; hubId?: string };
  request: (f: Record<string, unknown>, timeoutMs: number) => Promise<{ ok: true; frame: Record<string, unknown> } | { ok: false; reason: string }>;
}
export interface NodeDownlinkDeps {
  link: DownlinkLink;
  table: ReplicaTable;
  get: (room: string) => RoomState | undefined;
  appendDownlink: (room: string, ops: readonly RoomOp[]) => void;
  resetReplica: (room: string) => void;
  /** node-seats.json 里本中枢名下入座过的 room (seat 成功后立刻出现在下一轮游标里, 缺省 0)。 */
  seatedRooms: (hubId: string) => string[];
  /** 有新 op 进了副本: kick 节点 pump。 */
  kick: () => void;
  /** 上行队列 (node-outbox.ts): seen 帧经它先落盘再发, 回答经 onAnswer 回来。 */
  uplink: {
    submit: (frame: Record<string, unknown>) => { idem: string };
    cancel: (idem: string) => boolean;
    kick: () => void;
    pending: () => readonly OutboxEntry[];
    onAnswer: (fn: (e: OutboxEntry, answer: Record<string, unknown>) => void) => void;
  };
  log: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** 链路不通时多久看一眼状态 (本机内存, 不碰网络)。 */
const DOWN_POLL_MS = 1_000;
const PULL_TIMEOUT_MS = PULL_WAIT_MAX_MS + 8_000; // 小于链路的回答超时 30s

interface Pending { uid: string; room: string; seq: number; idem: string; acked: boolean }

export const createNodeDownlink = (deps: NodeDownlinkDeps) => {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const log = deps.log;
  const overlay = new Map<string, Pending>();
  const keyOf = (uid: string, room: string): string => `${uid}|${room}`;
  // 重建覆盖层: 队列里还没回答的 seen (上次进程报了、中枢没回)。同 key 留 seq 大的。
  for (const e of deps.uplink.pending()) {
    const f = e.frame;
    if (f.type !== "seen" || typeof f.uid !== "string" || typeof f.room !== "string" || typeof f.upTo !== "number") continue;
    const k = keyOf(f.uid, f.room);
    if ((overlay.get(k)?.seq ?? 0) < f.upTo) overlay.set(k, { uid: f.uid, room: f.room, seq: f.upTo, idem: e.idem, acked: false });
  }
  deps.uplink.onAnswer((e, a) => {
    if (e.frame.type !== "seen") return;
    const k = keyOf(String(e.frame.uid), String(e.frame.room));
    const o = overlay.get(k);
    if (!o || o.idem !== e.idem) return; // 已被更新的一条取代
    if (a.type === "ack") { o.acked = true; return; }
    // 中枢明确拒 (不在座 / 回退 / 超前): 撤掉覆盖层, 按副本上的 seen 走 (可能重投一次, 不会丢)。
    overlay.delete(k);
    log.warn({ uid: o.uid, room: o.room, seq: o.seq, code: a.code, reason: a.reason }, "node replica: seen 被中枢拒");
  });
  let stopped = false;
  let running = false;
  let stats = { pulls: 0, ops: 0, resyncs: 0, lastRowsAt: 0 };

  /** 副本此刻抄到的 op 数 (文件真值)。读不出 (坏账本) = 丢掉从 0 重拉。 */
  const revOf = (room: string): number => {
    if (!deps.table.is(room)) return 0;
    try { return deps.get(room)?.rev ?? 0; } catch (e) {
      log.warn({ room, err: (e as Error).message }, "node replica: 副本读不出, 丢掉从 0 重拉");
      try { deps.resetReplica(room); } catch { /* 下一轮再试 */ }
      return 0;
    }
  };
  const replicaSeen = (uid: string, room: string): number => {
    try { return deps.get(room)?.members.get(whoKey({ kind: "wizard", id: uid }))?.seen ?? 0; } catch { return 0; }
  };

  /** 套用一帧 rows (导出给测试)。返回追加了多少 op。 */
  const applyRows = (hubId: string, f: Record<string, unknown>): number => {
    const rooms = Array.isArray(f.rooms) ? (f.rooms as Array<Record<string, unknown>>) : [];
    let added = 0;
    for (const e of rooms) {
      const room = typeof e.room === "string" ? e.room : "";
      const ops = Array.isArray(e.ops) ? (e.ops as RoomOp[]) : [];
      const from = typeof e.from === "number" ? e.from : NaN;
      if (!room) continue;
      const prev = deps.table.get(room);
      if (prev && prev.hubId !== hubId) { log.warn({ room, hubId, was: prev.hubId }, "node replica: 这个副本属于另一个中枢, 不收"); continue; }
      if (!prev) {
        if (!ops.length) continue; // 只有 gone / 空段的陌生 room: 不建副本
        let local: RoomState | undefined;
        try { local = deps.get(room); } catch { local = undefined; }
        if (local) { log.warn({ room }, "node replica: 本地已有同 id 的非副本 room, 不收 (入座时应已拒)"); continue; }
        deps.table.put(room, { hubId, n: 0, at: now() });
      }
      const n = revOf(room);
      const a = judgeRows(n, { from, ops, gone: e.gone === true });
      if (a.act === "resync") {
        log.warn({ room, n, from }, "node replica: from 不连续, 丢副本从 0 重拉");
        deps.resetReplica(room);
        deps.table.put(room, { hubId, n: 0, at: now() });
        stats = { ...stats, resyncs: stats.resyncs + 1 };
        continue;
      }
      if (a.act === "append") {
        deps.appendDownlink(room, a.ops);
        added += a.ops.length;
      }
      const gone = a.gone;
      const names = e.names === undefined ? deps.table.get(room)?.names : parseNames(e.names);
      deps.table.put(room, { hubId, n: revOf(room), at: now(), ...(gone ? { frozen: true } : {}), ...(names && Object.keys(names).length ? { names } : {}) });
      if (gone) log.info({ room }, "node replica: 已不再入座, 副本冻结 (不再拉)");
    }
    if (added) { stats = { ...stats, ops: stats.ops + added, lastRowsAt: now() }; deps.kick(); }
    sweep();
    return added;
  };

  /** 撤掉副本 seen 已追上的覆盖层条目。 */
  const sweep = (): void => {
    for (const [k, o] of overlay) if (overlayCaughtUp(replicaSeen(o.uid, o.room), o.seq)) overlay.delete(k);
  };

  /** 节点 pump 投递成功后调: 记覆盖层并经上行队列上报 (先落盘再发)。同 key 还没在飞的旧 seen 撤掉 (新的覆盖它)。 */
  const reportSeen = (uid: string, room: string, seq: number): void => {
    const k = keyOf(uid, room);
    const prev = overlay.get(k);
    if (prev && prev.seq >= seq) return;
    if (overlayCaughtUp(replicaSeen(uid, room), seq)) return;
    if (prev && !prev.acked) deps.uplink.cancel(prev.idem);
    const { idem } = deps.uplink.submit({ type: "seen", uid, room, upTo: seq });
    overlay.set(k, { uid, room, seq, idem, acked: false });
  };

  const seenFloor = (uid: string, room: string): number | undefined => {
    const o = overlay.get(keyOf(uid, room));
    if (!o) return undefined;
    if (overlayCaughtUp(replicaSeen(uid, room), o.seq)) { overlay.delete(keyOf(uid, room)); return undefined; }
    return o.seq;
  };

  const loop = async (): Promise<void> => {
    running = true;
    try {
      while (!stopped) {
        const st = deps.link.status();
        if (st.state !== "up" || !st.hubId) { await sleep(DOWN_POLL_MS); continue; }
        const hubId = st.hubId;
        deps.uplink.kick(); // 断链期间积下的上行在链路 up 后补 (队列自己也 2s 一试)
        const r = await deps.link.request({ type: "pull", cursors: cursors(hubId), waitMs: PULL_WAIT_MAX_MS }, PULL_TIMEOUT_MS);
        stats = { ...stats, pulls: stats.pulls + 1 };
        if (!r.ok) { await sleep(2_000); continue; }
        if (r.frame.type !== "rows") {
          // unknown-type = 中枢还不认 pull (老版本 / 下行还没就绪): 慢慢再问; 其余 (hub-down 之类 retry 的) 照常短退避。
          const old = r.frame.code === "unknown-type";
          log.warn({ type: r.frame.type, code: r.frame.code, reason: r.frame.reason }, old ? "node replica: 中枢不认 pull (不支持下行?), 30s 后再问" : "node replica: pull 没拿到 rows, 稍后重拉");
          await sleep(old ? 30_000 : 2_000);
          continue;
        }
        try { applyRows(hubId, r.frame); } catch (e) {
          log.warn({ err: (e as Error).message }, "node replica: 套用 rows 失败, 稍后重拉");
          await sleep(2_000);
        }
      }
    } finally { running = false; }
  };

  /** 入座前: 本地已有同 id 的非副本 room = 拒 (room-refused 同义; 两份账本同 id 会互相覆盖)。 */
  const seatRefusal = (room: string): string | undefined => {
    if (deps.table.is(room)) return undefined;
    let local: RoomState | undefined;
    try { local = deps.get(room); } catch { return `本地已有同 id 的 room ${room} (账本读不出), 不能再给它开副本`; }
    return local ? `本地已有同 id 的 room ${room} (不是副本), 不能入座 —— 两份账本同 id 会互相覆盖` : undefined;
  };
  /** 入座成功: 冻结过的副本 (之前离座) 解冻, 下一轮 pull 起接着拉。 */
  const seated = (room: string, hubId: string): void => {
    const r = deps.table.get(room);
    if (r?.frozen && r.hubId === hubId) deps.table.put(room, { hubId, n: r.n, at: now() });
  };

  /** 此刻各副本的游标 (hello.cursors 用; 以 pull 里报的为准)。 */
  const cursors = (hubId: string): Record<string, number> => cursorsFor(deps.table.all(), hubId, deps.seatedRooms(hubId), revOf);

  const start = (): void => { if (!running && !stopped) void loop(); };
  const stop = (): void => { stopped = true; };
  const status = () => ({ running, replicas: Object.keys(deps.table.all()).length, overlay: overlay.size, ...stats });

  return { start, stop, applyRows, reportSeen, seenFloor, status, seatRefusal, seated, cursors };
};
export type NodeDownlink = ReturnType<typeof createNodeDownlink>;
