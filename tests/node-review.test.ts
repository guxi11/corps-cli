// 阶段 2 步骤 4 评审修复 (5131ab95 的评审, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 / A.6):
// ① pull 不能读任意 room: 游标里不在座的 room 只认本节点 uid 的 leave op, 给到它为止; 其余 gone 空段; 不为判权限解档
// ② 节点跳过的 room 摘出游标 (紧循环), 无进展退避; resetReplica 连归档一起丢
// ③ 断链时挂着的请求当场 ok:false (真 client + 真 ws)
// ④ 副本 assign 行不重投: 覆盖层带批次时刻; seen 帧带 batchAt, 中枢夹值后当 seen.at; 游标相等但批次更新不是 dup
// nit: 入座缓存 (不每次全扫) · 每节点一个挂起 pull · amend 副本 = 409
// 运行: npx tsx tests/node-review.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { WebSocketServer } from "ws";
import { judgeSeen, overlayCaughtUp, planRows, seenAt, type FeedRoom } from "../src/shared/node-replica.js";
import { DAEMON, whoKey, type AssignOp, type RoomOp, type Who } from "../src/shared/room.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createHubFeed } from "../src/daemon/node-feed.js";
import { createNodeDownlink, openReplicaTable } from "../src/daemon/node-replica.js";
import { createUplink, openOutbox } from "../src/daemon/node-outbox.js";
import { createNodeLinkClient } from "../src/daemon/node-link-client.js";
import { generateNodeKey } from "../src/shared/node-link.js";
import { nodeIdOf } from "../src/shared/node-registry.js";
import { nodeKeyFileOf, writeNodeLink } from "../src/shared/node-local.js";
import type { Config } from "../src/shared/config.js";
import { uid } from "./room-fixture.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const W = (id: string): Who => ({ kind: "wizard", id });
const HUMAN: Who = { kind: "human", id: "u1" };
const tmp = (p: string): string => mkdtempSync(join(tmpdir(), p));
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
type Entry = { room: string; from: number; ops: RoomOp[]; rev: number; gone?: true; names?: Record<string, string> };
const roomsOf = (f: Record<string, unknown>): Entry[] => f.rooms as Entry[];

const NODE = "n0123456789abcdef";
const A = uid(1), R = uid(2), R2 = uid(3);

// ── 纯规则 ────────────────────────────────────────────────────────────
{
  const op = (room: string, i: number): RoomOp => ({ op: "notice", at: i, room, text: "x", by: DAEMON } as RoomOp);
  const feed = (room: string, rev: number): FeedRoom => ({ room, rev, opsAfter: (n) => Array.from({ length: rev - n }, (_, i) => op(room, n + i + 1)) });
  // left 的游标超过上限 = gone 空段, 不从 1 重给 (在座 room 才重给)。
  assert.deepEqual(planRows([], [feed("c", 4)], { c: 9 }).rooms.map((r) => [r.from, r.ops.length, r.gone]), [[5, 0, true]]);
  assert.deepEqual(planRows([], [feed("x", 0)], { x: 3 }).rooms.map((r) => [r.ops.length, r.gone, r.rev]), [[0, true, 0]]);
  ok("planRows: 离座 room 游标超前只回 gone 空段; 上限 0 = 一个 op 都不给");
  // seenAt: 夹在 [最近一批, now]; 没带 = undefined。
  assert.equal(seenAt(500, 100, 1000), 500); assert.equal(seenAt(5000, 100, 1000), 1000); assert.equal(seenAt(50, 100, 1000), 100);
  assert.equal(seenAt(undefined, 100, 1000), undefined); assert.equal(seenAt("7", 100, 1000), undefined);
  // judgeSeen: 游标相等 + 批次更新 = 不是 dup; 没带 at = 只看游标。
  const base = { uidNode: "n", nodeId: "n", roomExists: true, isMember: true, seq: 3, maxSeq: 9, curSeen: 3 };
  assert.deepEqual(judgeSeen({ ...base, at: 200, lastBatch: 100 }), { ok: true, dup: false });
  assert.deepEqual(judgeSeen({ ...base, at: 100, lastBatch: 100 }), { ok: true, dup: true });
  assert.deepEqual(judgeSeen(base), { ok: true, dup: true });
  // 覆盖层撤销要 seen 与批次都追上。
  assert.equal(overlayCaughtUp({ seen: 3, lastBatch: 100 }, { seq: 3, at: 200 }), false);
  assert.equal(overlayCaughtUp({ seen: 3, lastBatch: 200 }, { seq: 3, at: 200 }), true);
  ok("seenAt 夹值 · judgeSeen 批次更新不算 dup · 覆盖层撤销看 seen + 批次");
}

// ── ① pull 越权 / 归档 / 入座缓存 / 每节点一个 pull ──────────────────
{
  let clock = 1_000_000;
  let feed: ReturnType<typeof createHubFeed> | undefined;
  const store = openRoomStore(tmp("rv-hub-"), { onAppend: (id, ops) => feed?.notify(id, ops), archiveDir: tmp("rv-arc-") });
  const hubWiz: Record<string, { target: string; name: string }> = { [A]: { target: "hub:a", name: "lead" }, [R]: { target: "node:r", name: "r" } };
  const hub = createRoomHub({
    store, log, now: () => clock, wizardOf: (u) => hubWiz[u], nameOf: (w) => (w.kind === "wizard" ? "." + (hubWiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, interrupt: async () => undefined, paste: async () => "ok",
  });
  let remotes: Array<{ uid: string; node?: string }> = [{ uid: A }, { uid: R, node: NODE }];
  let idsCalls = 0;
  feed = createHubFeed({
    ids: () => { idsCalls++; return store.ids(); }, opsAfter: store.opsAfter, roomState: (r) => store.get(r),
    archived: (r) => (store.archived().has(r) ? store.peek(r) : undefined), nameOf: (u) => hubWiz[u]?.name,
    remotes: () => remotes, write: (room, ops) => { hub.write(room, ops); }, log, now: () => clock,
  });
  const mk = (room: string, seatR: boolean): void => {
    store.ensure(room, { at: 1, kind: room.startsWith("adhoc:") ? "adhoc" : "wecom-group", by: DAEMON });
    hub.write(room, [{ op: "join", at: 2, room, who: W(A), ord: 1, via: "founder", by: DAEMON }]);
    if (seatR) hub.write(room, [{ op: "join", at: 3, room, who: W(R), ord: 2, via: "invite", by: DAEMON, role: "remote" }]);
    assert.ok(hub.append(room, { author: W(A), kind: "say", origin: "tool", text: "秘密 " + room }).ok);
  };
  const SEAT = "chat:wrSEAT", OTHER = "chat:wrOTHER", LEFT = "chat:wrLEFT";
  mk(SEAT, true); mk(OTHER, false); mk(LEFT, true);

  // 从没入座的 room: 游标报 0 也拿不到一个 op。
  const r1 = roomsOf(await feed.pull(NODE, { cursors: { [SEAT]: 0, [OTHER]: 0, "chat:wrNONE": 0 }, waitMs: 0 }));
  const by = (xs: Entry[], room: string): Entry | undefined => xs.find((x) => x.room === room);
  assert.equal(by(r1, SEAT)!.ops.length, 4);
  assert.deepEqual([by(r1, OTHER)!.ops.length, by(r1, OTHER)!.gone, by(r1, OTHER)!.rev], [0, true, 0], "没入座 = gone 空段, rev 也不漏");
  assert.deepEqual([by(r1, "chat:wrNONE")!.ops.length, by(r1, "chat:wrNONE")!.gone], [0, true]);
  assert.deepEqual(by(r1, OTHER)!.names, {}, "没入座的 room 不漏成员名");
  assert.deepEqual(by(r1, SEAT)!.names, { [A]: "lead", [R]: "r" }, "names 只含本节点入座 room 的成员");
  ok("pull: 游标报一个从没入座的 room = gone 空段 (0 op、rev 0), 不是全量账本");

  // 正常离座: 给到 leave op 为止, 之后写的不给。
  hub.write(LEFT, [{ op: "leave", at: clock, room: LEFT, who: W(R), by: DAEMON }]);
  const leaveAt = store.get(LEFT)!.rev;
  clock += 1000;
  assert.ok(hub.append(LEFT, { author: W(A), kind: "say", origin: "tool", text: "离座后的话" }).ok);
  const r2 = by(roomsOf(await feed.pull(NODE, { cursors: { [LEFT]: 2 }, waitMs: 0 })), LEFT)!;
  assert.deepEqual([r2.from, r2.ops.length, r2.gone, r2.ops[r2.ops.length - 1]!.op], [3, leaveAt - 2, true, "leave"]);
  assert.ok(!JSON.stringify(r2.ops).includes("离座后的话"));
  // 游标超过 leave (节点抄过别的账本) = 只回 gone, 不从 1 重读。
  const r3 = by(roomsOf(await feed.pull(NODE, { cursors: { [LEFT]: leaveAt + 5 }, waitMs: 0 })), LEFT)!;
  assert.deepEqual([r3.ops.length, r3.gone], [0, true]);
  // 远端记录已删 (认不出这个 uid 属本节点) = gone 空段。
  remotes = [{ uid: A }];
  const r4 = by(roomsOf(await feed.pull(NODE, { cursors: { [LEFT]: 2, [SEAT]: 4 }, waitMs: 0 })), LEFT)!;
  assert.deepEqual([r4.ops.length, r4.gone], [0, true]);
  remotes = [{ uid: A }, { uid: R, node: NODE }];
  ok("离座: 给到本节点 uid 的 leave op 为止再 gone, 之后的写入不给; 游标超前不重读; 记录删了 = gone 空段");

  // 归档的 room: 不在座 = 不解档直接 gone; 在座 = 照常给。
  const ARC = "adhoc:arc";
  mk(ARC, false);
  const arc = await store.archive(ARC, { idleMs: 1, now: Date.now() + 60_000 });
  assert.ok(arc.ok, JSON.stringify(arc));
  const r5 = by(roomsOf(await feed.pull(NODE, { cursors: { [ARC]: 0 }, waitMs: 0 })), ARC)!;
  assert.deepEqual([r5.ops.length, r5.gone], [0, true]);
  assert.ok(store.archived().has(ARC), "判权限没把归档 room 解出来");
  const ARC2 = "adhoc:arc2";
  mk(ARC2, true);
  assert.ok((await store.archive(ARC2, { idleMs: 1, now: Date.now() + 60_000 })).ok);
  const r6 = by(roomsOf(await feed.pull(NODE, { cursors: { [ARC2]: 2 }, waitMs: 0 })), ARC2)!;
  assert.equal(r6.gone, undefined); assert.equal(r6.ops.length, 2, "归档快照里在座 = 照常续给");
  ok("归档 room: 不在座不解档、回 gone; 归档快照里在座的照常给");

  const cur = (): Record<string, number> => ({ [SEAT]: store.get(SEAT)!.rev, [ARC2]: store.get(ARC2)!.rev });
  // 入座缓存: uid 集合不变时不再全量扫 room 目录; 新入座 (join) 增量进缓存并唤醒挂着的 pull。
  const before = idsCalls;
  await feed.pull(NODE, { cursors: { ...cur() }, waitMs: 0 });
  await feed.pull(NODE, { cursors: { ...cur() }, waitMs: 0 });
  assert.equal(idsCalls, before, "名下 uid 没变 = 不扫目录");
  const NEW = "chat:wrNEW";
  mk(NEW, false);
  const hang = feed.pull(NODE, { cursors: { ...cur() }, waitMs: 5_000 });
  await tick();
  remotes = [...remotes, { uid: R2, node: NODE }]; // 入座: 记录与 join 同一拍
  hub.write(NEW, [{ op: "join", at: clock, room: NEW, who: W(R2), ord: 3, via: "invite", by: DAEMON, role: "remote" }]);
  const got = roomsOf(await hang);
  assert.ok(by(got, NEW)?.ops.length, "新入座 room 下行 " + JSON.stringify(got.map((x) => [x.room, x.from, x.ops.length, x.gone])));
  ok("入座缓存: 名下 uid 不变不重扫目录; 挂着时入座的 join 唤醒并下行");

  // 每节点一个挂起 pull: 新的顶掉旧的, 旧的当场回空 rows。
  const old = feed.pull(NODE, { cursors: { ...cur(), [NEW]: store.get(NEW)!.rev }, waitMs: 5_000 });
  await tick();
  assert.equal(feed.waiting(), 1);
  const t0 = Date.now();
  const neu = feed.pull(NODE, { cursors: { ...cur(), [NEW]: store.get(NEW)!.rev }, waitMs: 5_000 });
  assert.deepEqual(await old, { type: "rows", rooms: [] });
  assert.ok(Date.now() - t0 < 1_000);
  await tick();
  assert.equal(feed.waiting(), 1, "只剩新的那个在挂");
  clock += 1000;
  assert.ok(hub.append(SEAT, { author: W(A), kind: "say", origin: "tool", text: "收尾" }).ok);
  assert.equal(by(roomsOf(await neu), SEAT)!.ops.length, 1);
  ok("同一节点新 pull 顶掉旧的 (旧的当场回空), 挂着的只有一个");
}

// ── 中枢 + 节点 (同进程假链路): ② 跳过 / 退避 / reset 归档, ④ assign 不重投 + batchAt, amend 409 ──
{
  let clock = 2_000_000;
  let feed: ReturnType<typeof createHubFeed> | undefined;
  const hubStore = openRoomStore(tmp("rv2-hub-"), { onAppend: (id, ops) => feed?.notify(id, ops) });
  const hubWiz: Record<string, { target: string; name: string }> = { [A]: { target: "hub:a", name: "lead" }, [R]: { target: "node:r", name: "r" } };
  const hub = createRoomHub({
    store: hubStore, log, now: () => clock, wizardOf: (u) => hubWiz[u], nameOf: (w) => (w.kind === "wizard" ? "." + (hubWiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, interrupt: async () => undefined, paste: async () => "ok",
  });
  feed = createHubFeed({
    ids: hubStore.ids, opsAfter: hubStore.opsAfter, roomState: (r) => hubStore.get(r),
    remotes: () => [{ uid: A }, { uid: R, node: NODE }], write: (room, ops) => { hub.write(room, ops); }, log, now: () => clock,
  });
  const ROOM = "chat:wrASSIGN", ROOM2 = "chat:wrASSIGN2", ADH = "adhoc:rv";
  for (const room of [ROOM, ROOM2, ADH]) {
    hubStore.ensure(room, { at: 1, kind: room.startsWith("adhoc:") ? "adhoc" : "wecom-group", by: DAEMON });
    hub.write(room, [{ op: "join", at: 2, room, who: W(A), ord: 1, via: "founder", by: DAEMON },
      { op: "join", at: 3, room, who: W(R), ord: 2, via: "invite", by: DAEMON, role: "remote" }]);
  }

  const nodeDir = tmp("rv2-node-");
  const table = openReplicaTable(nodeDir, log);
  const arcDir = join(nodeDir, "rooms-archive");
  const nodeStore = openRoomStore(join(nodeDir, "rooms"), { isReplica: table.is, archiveDir: arcDir });
  const seenSent: Array<Record<string, unknown>> = [];
  const link = {
    status: () => ({ state: "up", hubId: "hub1" }),
    request: async (f: Record<string, unknown>) => {
      if (f.type === "seen") { seenSent.push(f); return { ok: true as const, frame: feed!.seen(NODE, { v: 1, ...f, seq: 999 }) }; }
      if (f.type === "pull") return { ok: true as const, frame: await feed!.pull(NODE, { ...f, waitMs: 0 }) };
      return { ok: false as const, reason: "?" };
    },
  };
  const uplink = createUplink({ link, outbox: openOutbox(nodeDir, log), log, now: () => clock });
  let seatedRooms = [ROOM, ROOM2, ADH];
  const down = createNodeDownlink({
    link, table, get: (r) => nodeStore.get(r), appendDownlink: (r, ops) => { nodeStore.appendDownlink(r, ops); }, resetReplica: (r) => nodeStore.resetReplica(r),
    seatedRooms: () => seatedRooms, kick: () => undefined, uplink, log, now: () => clock,
  });
  const pasted: string[] = [];
  const nodeHub = createRoomHub({
    store: nodeStore, log, now: () => clock, wizardOf: (u) => (u === R ? { target: "local:r", name: "r" } : undefined), nameOf: (w) => (w.kind === "wizard" ? "." + w.id : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, live: async () => true, interrupt: async () => undefined,
    paste: async (_t, text) => { pasted.push(text); return "ok"; },
    replica: { is: table.is, seenFloor: down.seenFloor, reportSeen: down.reportSeen },
  });
  const pullOnce = async (): Promise<number> => {
    const r = await link.request({ type: "pull", cursors: down.cursors("hub1") });
    return r.ok ? down.applyRows("hub1", r.frame) : 0;
  };
  const drain = async (): Promise<void> => { uplink.kick(); await tick(20); };
  const assign = (room: string, duty: string): void => {
    const op: AssignOp = { op: "assign", at: clock, room, duty, to: W(R), asker: HUMAN, by: W(A) };
    hub.write(room, [op]);
  };
  const lastBatch = (store: typeof hubStore, room: string): number => {
    const m = store.get(room)!.members.get(whoKey(W(R)))!;
    return m.batches[m.batches.length - 1] ?? 0;
  };

  // 人话 + monitor assign 给 R (没有 trigger 行, 行本身在未读里)。
  clock += 1000;
  const h1 = hub.append(ROOM, { author: HUMAN, kind: "say", origin: "inbound", text: "谁来接一下" });
  assert.ok(h1.ok);
  clock += 1000;
  assign(ROOM, h1.row.id);
  // 另一个 room 同一批也有要投的 (测 batchAt 跨 room 共用)。
  assert.ok(hub.append(ROOM2, { author: W(A), kind: "ask", origin: "tool", to: [W(R)], text: "另一边" }).ok);
  await pullOnce();
  clock += 1000;
  const batchAt = clock;
  await nodeHub.pump();
  assert.equal(pasted.length, 1); assert.ok(pasted[0]!.includes("谁来接一下") && pasted[0]!.includes("另一边"));
  // 中枢 seen 下行之前再 kick: 不重投 (以前覆盖层只抬 seen, batches 没动, d.at > batches 末项仍成立)。
  clock += 1000;
  await nodeHub.pump(); await nodeHub.pump();
  assert.equal(pasted.length, 1, "seen 下行前 assign 行不重投");
  await drain();
  assert.deepEqual(seenSent.map((f) => f.batchAt), [batchAt, batchAt], "seen 帧带同一批的 batchAt");
  assert.equal(lastBatch(hubStore, ROOM), batchAt); assert.equal(lastBatch(hubStore, ROOM2), batchAt, "中枢 seen.at = 节点 batchAt (跨 room 同一个)");
  await pullOnce();
  assert.equal(down.seenFloor(R, ROOM), undefined, "下行后覆盖层撤");
  await nodeHub.pump();
  assert.equal(pasted.length, 1, "下行后也不重投");
  ok("副本 assign 行: 覆盖层连批次一起挡, seen 下行前后都不重投; seen 帧带 batchAt, 中枢两个 room 记同一个 at");

  // 已读过的行被后来的 assign 补投: 游标不前进、批次更新 —— 要报、中枢要记, 否则每次 kick 都补投。
  clock += 1000;
  const h2 = hub.append(ROOM, { author: HUMAN, kind: "say", origin: "inbound", text: "第二句人话" });
  assert.ok(h2.ok);
  assert.ok(hub.append(ROOM, { author: W(A), kind: "ask", origin: "tool", to: [W(R)], text: "顺带" }).ok);
  await pullOnce(); clock += 1000; await nodeHub.pump(); await drain(); await pullOnce();
  const n0 = pasted.length;
  const seenBefore = hubStore.get(ROOM)!.members.get(whoKey(W(R)))!.seen;
  clock += 5000;
  assign(ROOM, h2.row.id); // 判决晚于它读到这行的那一批
  await pullOnce(); clock += 1000;
  const batch2 = clock;
  await nodeHub.pump();
  assert.equal(pasted.length, n0 + 1, "补投一次");
  await nodeHub.pump();
  assert.equal(pasted.length, n0 + 1);
  await drain();
  assert.equal(hubStore.get(ROOM)!.members.get(whoKey(W(R)))!.seen, seenBefore, "游标没动");
  assert.equal(lastBatch(hubStore, ROOM), batch2, "游标相等但批次更新: 中枢记了这一批 (不是 dup)");
  await pullOnce(); clock += 1000;
  await nodeHub.pump(); await nodeHub.pump();
  assert.equal(pasted.length, n0 + 1, "下行后不再补投");
  // 同一帧重发 = dup, 不写第二行。
  const seens = hubStore.opsAfter(ROOM, 0).filter((o) => o.op === "seen").length;
  const again = feed.seen(NODE, { uid: R, room: ROOM, upTo: seenBefore, batchAt: batch2 });
  assert.equal(again.dup, true); assert.equal(again.at, batch2);
  assert.equal(hubStore.opsAfter(ROOM, 0).filter((o) => o.op === "seen").length, seens);
  // 节点时钟超前: 中枢夹到自己的 now。
  clock += 1000;
  assert.ok(hub.append(ROOM, { author: W(A), kind: "ask", origin: "tool", to: [W(R)], text: "再来" }).ok);
  const s2 = hubStore.get(ROOM)!.seq;
  const ahead = feed.seen(NODE, { uid: R, room: ROOM, upTo: s2, batchAt: clock + 10 * 60_000 });
  assert.equal(ahead.at, clock); assert.equal(lastBatch(hubStore, ROOM), clock);
  await pullOnce();
  ok("已读行被 assign 补投: 报同 seq + 新批次, 中枢记这一批, 之后不再补投; 重发 dup; 节点时钟超前夹到中枢 now");

  // amend 副本 = 409 (写之前就拒, 不抛)。
  const av = nodeHub.amend(ROOM, { msg: h1.row.id, by: W(R), text: "改" } as Parameters<typeof nodeHub.amend>[1]);
  assert.ok(!av.ok && av.status === 409 && av.reason.startsWith("replica-readonly"));
  ok("节点 amend 副本 room = 409 replica-readonly");

  // ② 跳过的 room 摘出游标: 属另一个中枢 / 本地同 id 非副本 / gone 却没有副本。
  table.put("chat:wrFOREIGN", { hubId: "hub2", n: 0, at: 1 });
  nodeStore.ensure("adhoc:local", { at: 1, kind: "adhoc", by: DAEMON });
  seatedRooms = [ROOM, ROOM2, ADH, "chat:wrFOREIGN", "adhoc:local", "chat:wrGHOST"];
  const c0 = down.cursors("hub1");
  assert.ok("chat:wrFOREIGN" in c0 && "adhoc:local" in c0 && "chat:wrGHOST" in c0);
  const op = (room: string): RoomOp => ({ op: "notice", at: 1, room, text: "x", by: DAEMON } as RoomOp);
  down.applyRows("hub1", { rooms: [
    { room: "chat:wrFOREIGN", from: 1, ops: [op("chat:wrFOREIGN")], rev: 1 },
    { room: "adhoc:local", from: 1, ops: [op("adhoc:local")], rev: 1 },
    { room: "chat:wrGHOST", from: 1, ops: [], rev: 0, gone: true },
  ] });
  const c1 = down.cursors("hub1");
  assert.ok(!("chat:wrFOREIGN" in c1) && !("adhoc:local" in c1) && !("chat:wrGHOST" in c1), JSON.stringify(c1));
  assert.deepEqual(Object.keys(down.status().skipped ?? {}).sort(), ["adhoc:local", "chat:wrFOREIGN", "chat:wrGHOST"]);
  assert.equal(table.is("chat:wrGHOST"), false, "gone 空段不建副本");
  down.seated("chat:wrGHOST", "hub1");
  assert.ok("chat:wrGHOST" in down.cursors("hub1"), "再入座放回游标");
  seatedRooms = [ROOM, ROOM2, ADH];
  ok("跳过的 room (另一个中枢 / 本地非副本 / gone 无副本) 摘出游标、进 status.skipped; 再入座放回");

  // ② resetReplica 连归档一起丢: 否则 load 从 gz 恢复旧内容, resync 不收敛。
  assert.ok(hub.append(ADH, { author: W(A), kind: "say", origin: "tool", text: "冷 room" }).ok);
  await pullOnce();
  assert.equal(nodeStore.get(ADH)!.rev, hubStore.get(ADH)!.rev);
  const a = await nodeStore.archive(ADH, { idleMs: 1, now: Date.now() + 60_000 });
  assert.ok(a.ok, JSON.stringify(a));
  nodeStore.resetReplica(ADH);
  assert.equal(nodeStore.get(ADH), undefined, "reset 后不从归档恢复");
  assert.equal(nodeStore.archived().has(ADH), false);
  await pullOnce();
  assert.equal(nodeStore.get(ADH)!.rev, hubStore.get(ADH)!.rev);
  assert.deepEqual(nodeStore.opsAfter(ADH, 0), hubStore.opsAfter(ADH, 0), "重拉后逐 op 与中枢一致");
  ok("归档了的副本 reset = 连 gz + 索引行一起丢, 重拉收敛到中枢");
}

// ── ② 拉取循环: 非空 rows 没进展 = 指数退避 ──────────────────────────
{
  const nodeDir = tmp("rv3-node-");
  const table = openReplicaTable(nodeDir, log);
  table.put("chat:wrFOREIGN", { hubId: "hub2", n: 0, at: 1 });
  const nodeStore = openRoomStore(join(nodeDir, "rooms"), { isReplica: table.is });
  const sleeps: number[] = [];
  let pulls = 0;
  // 故障中枢: 不管游标, 每次都立刻回同一段 (属另一个中枢的 room)。
  const stuck = { rooms: [{ room: "chat:wrFOREIGN", from: 1, ops: [{ op: "notice", at: 1, room: "chat:wrFOREIGN", text: "x", by: DAEMON }], rev: 1 }] };
  const link = {
    status: () => ({ state: "up", hubId: "hub1" }),
    request: async (f: Record<string, unknown>) => { if (f.type === "pull") pulls++; return { ok: true as const, frame: f.type === "pull" ? { type: "rows", ...stuck } : { type: "ack" } }; },
  };
  let down: ReturnType<typeof createNodeDownlink> | undefined;
  down = createNodeDownlink({
    link, table, get: (r) => nodeStore.get(r), appendDownlink: (r, ops) => { nodeStore.appendDownlink(r, ops); }, resetReplica: (r) => nodeStore.resetReplica(r),
    seatedRooms: () => ["chat:wrFOREIGN"], kick: () => undefined, uplink: createUplink({ link, outbox: openOutbox(nodeDir, log), log }), log,
    sleep: async (ms) => { sleeps.push(ms); if (sleeps.length >= 5) down!.stop(); await tick(1); },
  });
  down.start();
  for (let i = 0; i < 100 && down.status().running; i++) await tick(5);
  assert.equal(down.status().running, false);
  // 第 1 轮跳过 (有进展: 新跳过) 不睡; 之后每轮没进展, 退避 500 → 1000 → 2000 …
  assert.deepEqual(sleeps, [500, 1000, 2000, 4000, 8000]);
  assert.equal(pulls, 6);
  ok("拉取循环: 中枢反复立刻回同一段 = 指数退避 (500ms 起, 30s 封顶), 不紧循环");
}

// ── ③ 断链: 挂着的请求当场 ok:false (真 client + 真 ws) ───────────────
{
  const key = generateNodeKey();
  const nodeId = nodeIdOf(key.pubkey);
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const sockets: import("ws").WebSocket[] = [];
  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString()) as Record<string, unknown>;
      if (f.type === "hello") ws.send(JSON.stringify({ v: 1, seq: 1, type: "ack", re: f.seq, hubId: "hub1" }));
      // pull: 故意不回 (挂着), 等连接被掐
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const sd = tmp("rv-link-");
  writeFileSync(nodeKeyFileOf(sd), key.privatePem, { mode: 0o600 });
  writeNodeLink(sd, { url: `http://127.0.0.1:${port}`, nodeId, hubId: "hub1", owner: "o", label: "l", attachedAt: Date.now() });
  const cfg = { daemon: { stateDir: sd } } as unknown as Config;
  const c = createNodeLinkClient({ cfg: () => cfg, log, version: "test", pollMs: 100 });
  for (let i = 0; i < 200 && c.status().state !== "up"; i++) await tick(10);
  assert.equal(c.status().state, "up");
  const pending = c.request({ type: "pull", cursors: {}, waitMs: 20_000 }, 28_000);
  await tick(50);
  const t0 = Date.now();
  sockets.forEach((s) => s.terminate());
  const r = await pending;
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 2_000, `断链 ${Date.now() - t0}ms 内回 ok:false (以前要等 28s 超时)`);
  assert.match((r as { reason: string }).reason, /链路断了/);
  c.stop();
  wss.close(); server.close();
  ok("真 client: 断链时挂着的 pull 当场 ok:false, 不等 28s 超时 (上行队列同理)");
}

console.log("node-review ok");
