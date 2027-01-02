// 阶段 2 步骤 4 (下行 + 节点只读副本 + seen 上报, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 / A.3 / A.6):
// 纯规则 (游标续传 / gone / 上限截断 / from 不连续 / seen 校验) · RoomStore 副本闸 · 中枢 feed (挂起唤醒 / seen 写 op) ·
// 节点端到端 (中枢 hub → feed → 节点副本 → 节点 pump 投递 → seen 帧 → 覆盖层挡重投 → 中枢 seen op 下行撤覆盖层) · 扫描器跳过副本。
// 运行: npx tsx tests/node-downlink.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import {
  clampWait, cursorsFor, effectiveSeen, frameTimeoutMs, judgeRows, judgeSeen, parseCursors, parseReplicas, planRows, serializeReplicas, type FeedRoom,
} from "../src/shared/node-replica.js";
import { DAEMON, whoKey, type RoomOp, type Who } from "../src/shared/room.js";
import { openRoomStore, ReplicaReadonly } from "../src/daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../src/daemon/room-hub.js";
import { createHubFeed } from "../src/daemon/node-feed.js";
import { createNodeDownlink, openReplicaTable } from "../src/daemon/node-replica.js";
import { createUplink, openOutbox } from "../src/daemon/node-outbox.js";
import { uid } from "./room-fixture.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const W = (id: string): Who => ({ kind: "wizard", id });
const tmp = (p: string): string => mkdtempSync(join(tmpdir(), p));

// ── 纯规则 ────────────────────────────────────────────────────────────
{
  const op = (room: string, i: number): RoomOp => ({ op: "notice", at: i, room, text: "x".repeat(10), by: DAEMON } as RoomOp);
  const feed = (room: string, rev: number): FeedRoom => ({ room, rev, opsAfter: (n) => Array.from({ length: rev - n }, (_, i) => op(room, n + i + 1)) });
  // 游标续传: 游标 3 → 从 4 起; 缺游标 = 0 从头。
  const p1 = planRows([feed("a", 5), feed("b", 2)], [], { a: 3 });
  assert.deepEqual(p1.rooms.map((r) => [r.room, r.from, r.ops.length, r.rev]), [["a", 4, 2, 5], ["b", 1, 2, 2]]);
  assert.equal(p1.more, false);
  // 没有新 op 的 room 不出现。
  assert.deepEqual(planRows([feed("a", 5)], [], { a: 5 }).rooms, []);
  ok("游标续传 (n+1 起) / 新入座 room 从 0 起 / 无新 op 不出现");
  // 节点游标比中枢 rev 大 = 从 1 重给 (节点按 from 不连续丢副本)。
  assert.equal(planRows([feed("a", 2)], [], { a: 9 }).rooms[0]!.from, 1);
  ok("节点游标超前 = 从 1 重给");
  // 截断: 总 op 数上限。
  const p2 = planRows([feed("a", 5), feed("b", 5)], [], {}, { maxOps: 7, maxBytes: 1e9 });
  assert.deepEqual(p2.rooms.map((r) => [r.room, r.ops.length]), [["a", 5], ["b", 2]]);
  assert.equal(p2.more, true);
  // 截断: 字节上限, 但至少给一个 op (单个大 op 不卡死下行)。
  const one = JSON.stringify(op("a", 1)).length;
  const p3 = planRows([feed("a", 5)], [], {}, { maxOps: 1000, maxBytes: one * 2 + 1 });
  assert.equal(p3.rooms[0]!.ops.length, 2); assert.equal(p3.more, true);
  const p4 = planRows([feed("a", 5)], [], {}, { maxOps: 1000, maxBytes: 1 });
  assert.equal(p4.rooms[0]!.ops.length, 1); assert.equal(p4.more, true);
  ok("上限截断: op 数 / 字节, 至少一个 op, more=true");
  // gone: 不再入座的 room 先把剩下的 op 给完再标 gone; 截断时不标。
  const g = planRows([], [feed("c", 4)], { c: 2 });
  assert.deepEqual(g.rooms.map((r) => [r.room, r.from, r.ops.length, r.gone]), [["c", 3, 2, true]]);
  const g2 = planRows([], [feed("c", 4)], { c: 4 });
  assert.deepEqual(g2.rooms.map((r) => [r.room, r.ops.length, r.gone]), [["c", 0, true]]);
  const g3 = planRows([], [feed("c", 4)], { c: 0 }, { maxOps: 2, maxBytes: 1e9 });
  assert.equal(g3.rooms[0]!.gone, undefined); assert.equal(g3.more, true);
  ok("gone: 先给完离座那段再标, 截断时不标");
  // judgeRows
  assert.equal(judgeRows(3, { from: 4, ops: [op("a", 4)] }).act, "append");
  assert.equal(judgeRows(3, { from: 6, ops: [op("a", 6)] }).act, "resync");
  assert.equal(judgeRows(3, { from: 1, ops: [op("a", 1)] }).act, "resync");
  assert.deepEqual(judgeRows(3, { from: 4, ops: [], gone: true }), { act: "none", gone: true });
  ok("from 不连续 = resync");
  // judgeSeen
  const base = { uidNode: "n1", nodeId: "n1", roomExists: true, isMember: true, seq: 5, maxSeq: 9, curSeen: 3 };
  assert.deepEqual(judgeSeen(base), { ok: true, dup: false });
  assert.deepEqual(judgeSeen({ ...base, seq: 3 }), { ok: true, dup: true });
  for (const [patch, code] of [[{ uidNode: "n2" }, "not-seated"], [{ uidNode: undefined }, "not-seated"], [{ roomExists: false }, "room-unknown"], [{ isMember: false }, "not-seated"],
    [{ seq: 10 }, "seen-ahead"], [{ seq: 2 }, "seen-regress"], [{ seq: 0 }, "bad-request"]] as const) {
    const v = judgeSeen({ ...base, ...patch });
    assert.ok(!v.ok && v.code === code, JSON.stringify(patch));
  }
  ok("seen 校验: 非本节点 / 不在座 / 超前 / 回退 / 非法 一律拒");
  // 杂项
  assert.equal(clampWait(undefined), 20_000); assert.equal(clampWait(99_999), 20_000); assert.equal(clampWait(-5), 0);
  assert.equal(frameTimeoutMs({ type: "pull", waitMs: 20_000 }), 25_000); assert.equal(frameTimeoutMs({ type: "seen" }), 5_000);
  assert.deepEqual(parseCursors({ a: 1, b: -1, c: "2", d: 1.5 }), { a: 1 });
  const t = parseReplicas(JSON.parse(serializeReplicas({ a: { hubId: "h", n: 3, at: 1 }, b: { hubId: "h", n: 1, frozen: true, at: 1 }, c: { hubId: "x", n: 0, at: 1 } })));
  assert.deepEqual(cursorsFor(t, "h", ["d", "b"], (r) => ({ a: 7 })[r] ?? 0), { a: 7, d: 0 });
  assert.equal(effectiveSeen(3, 5), 5); assert.equal(effectiveSeen(6, 5), 6); assert.equal(effectiveSeen(2, undefined), 2);
  ok("waitMs 夹值 / svr 对 pull 放宽超时 / 游标 = 未冻结副本 ∪ 入座 room");
}

// ── RoomStore 副本闸 ──────────────────────────────────────────────────
{
  const dir = tmp("replica-store-");
  const replicas = new Set(["chat:wrR"]);
  const seen: string[] = [];
  const st = openRoomStore(dir, { isReplica: (id) => replicas.has(id), onAppend: (id, ops) => seen.push(`${id}:${ops.length}`) });
  const open: RoomOp = { op: "open", at: 1, room: "chat:wrR", kind: "wecom-group", by: DAEMON };
  assert.throws(() => st.append("chat:wrR", [open]), (e) => e instanceof ReplicaReadonly && e.code === "replica-readonly");
  assert.throws(() => st.ensure("chat:wrR", { at: 1, kind: "wecom-group", by: DAEMON }), ReplicaReadonly);
  st.appendDownlink("chat:wrR", [open]);
  assert.equal(st.get("chat:wrR")?.rev, 1);
  assert.throws(() => st.appendDownlink("adhoc:x", [{ ...open, room: "adhoc:x" }]), /不是副本/);
  st.ensure("adhoc:x", { at: 1, kind: "adhoc", by: DAEMON });
  assert.deepEqual(seen, ["chat:wrR:1", "adhoc:x:1"]);
  assert.equal(st.opsAfter("chat:wrR", 0).length, 1); assert.equal(st.opsAfter("chat:wrR", 1).length, 0);
  st.resetReplica("chat:wrR");
  assert.equal(st.get("chat:wrR"), undefined);
  ok("副本拒本地 append (replica-readonly), 只认下行写口; onAppend 两路都报; resetReplica 丢文件");
}

// ── 中枢 + 节点 端到端 (同进程, 假链路直通 feed) ─────────────────────
{
  const NODE = "n0123456789abcdef";
  const A = uid(1), R = uid(2);
  const ROOM = "chat:wrTEST";
  let clock = 1_000_000;
  // 中枢
  let feed: ReturnType<typeof createHubFeed> | undefined;
  const hubStore = openRoomStore(tmp("hub-rooms-"), { onAppend: (id) => feed?.notify(id) });
  const hubWiz: Record<string, { target: string; name: string; remote?: { node: string; linkUp: boolean } }> = {
    [A]: { target: "hub:a", name: "lead" },
    [R]: { target: `node:${NODE}/${R}`, name: "foo", remote: { node: NODE, linkUp: true } },
  };
  const hubPasted: string[] = [];
  let seatedR = false; // 远端记录与 join 同一拍新建 (实测: 挂起时拍的名册快照里还没有它, 不能靠快照判唤醒)
  const hub = createRoomHub({
    store: hubStore, log, now: () => clock, wizardOf: (u) => hubWiz[u], nameOf: (w) => (w.kind === "wizard" ? "." + (hubWiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, interrupt: async () => undefined,
    paste: async (t) => { hubPasted.push(t); return "ok"; },
  });
  feed = createHubFeed({
    ids: hubStore.ids, opsAfter: hubStore.opsAfter, roomState: (r) => hubStore.get(r),
    remotes: () => [{ uid: A }, ...(seatedR ? [{ uid: R, node: NODE }] : [])], write: (room, ops) => { hub.write(room, ops); }, log, now: () => clock,
  });
  hubStore.ensure(ROOM, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(ROOM, [{ op: "join", at: 2, room: ROOM, who: W(A), ord: 1, via: "founder", by: DAEMON }]);
  // 没入座: pull 挂到 waitMs (短) 回空。
  const empty = await feed.pull(NODE, { cursors: {}, waitMs: 30 });
  assert.deepEqual(empty, { type: "rows", rooms: [], seats: [] }, "rows 带在座全量 seats (§8.9-3), 没入座 = 空");
  // 挂起中入座 (join) = 唤醒, 不等 waitMs。
  const t0 = Date.now();
  const pending = feed.pull(NODE, { cursors: {}, waitMs: 5_000 });
  assert.equal(feed.waiting(), 1);
  seatedR = true;
  hub.write(ROOM, [{ op: "join", at: 3, room: ROOM, who: W(R), ord: 2, via: "invite", by: DAEMON, role: "remote" }]);
  const first = await pending;
  assert.ok(Date.now() - t0 < 2_000, "被 join 写入唤醒");
  const e1 = (first.rooms as Array<{ room: string; from: number; ops: RoomOp[]; rev: number }>)[0]!;
  assert.deepEqual([e1.room, e1.from, e1.ops.length, e1.rev], [ROOM, 1, 3, 3]);
  ok("中枢 pull: 没入座挂到点回空; 挂起中入座的 join 当场唤醒, 从 op 1 起给");
  // 挂着 → 点名它的一行 → 唤醒。
  const p2 = feed.pull(NODE, { cursors: { [ROOM]: 3 }, waitMs: 5_000 });
  clock += 1000;
  const v = hub.append(ROOM, { author: W(A), kind: "ask", origin: "tool", to: [W(R)], text: "远端你好" });
  assert.ok(v.ok);
  const second = await p2;
  const e2 = (second.rooms as Array<{ from: number; ops: RoomOp[] }>)[0]!;
  assert.equal(e2.from, 4);
  assert.deepEqual(e2.ops.map((o) => o.op), ["msg"]);
  assert.ok((e2.ops[0] as { wake: string[] }).wake.includes(R), "行上带中枢 judge 算好的 wake");
  await hub.pump();
  assert.deepEqual(hubPasted, [], "中枢 pump 不投远端成员");
  ok("挂起中 room 写入 = 唤醒 (不轮询), 下行原样 op 带 wake; 中枢不投远端成员");

  // 节点
  const nodeDir = tmp("node-state-");
  const table = openReplicaTable(nodeDir, log);
  const nodeStore = openRoomStore(join(nodeDir, "rooms"), { isReplica: table.is });
  const sent: Array<Record<string, unknown>> = [];
  let linkUp = true;
  const link = {
    status: () => ({ state: linkUp ? "up" : "backoff", hubId: "hub1" }),
    request: async (f: Record<string, unknown>) => {
      sent.push(f);
      if (!linkUp) return { ok: false as const, reason: "down" };
      // 真链路发帧时 `{v:1, ...f, seq: <帧序号>}` 盖掉 f.seq (实测踩过): 这里照样盖, 载荷的 upTo 不能受影响。
      if (f.type === "seen") return { ok: true as const, frame: feed!.seen(NODE, { v: 1, ...f, seq: 999 }) };
      if (f.type === "pull") return { ok: true as const, frame: await feed!.pull(NODE, { ...f, waitMs: 0 }) };
      return { ok: false as const, reason: "?" };
    },
  };
  let kicks = 0;
  const uplink = createUplink({ link, outbox: openOutbox(nodeDir, log), log, now: () => clock });
  const down = createNodeDownlink({
    link, table, get: (r) => nodeStore.get(r), appendDownlink: (r, ops) => { nodeStore.appendDownlink(r, ops); }, resetReplica: (r) => nodeStore.resetReplica(r),
    seatedRooms: () => [ROOM], kick: () => { kicks++; }, uplink, log, now: () => clock,
  });
  const nodeWiz: Record<string, { target: string; name: string }> = { [R]: { target: "local:foo", name: "foo" } };
  const pasted: string[] = [];
  let pasteResult: PasteResult = "ok";
  let idle = true;
  const nodeHub = createRoomHub({
    store: nodeStore, log, now: () => clock, wizardOf: (u) => nodeWiz[u], nameOf: (w) => (w.kind === "wizard" ? "." + (nodeWiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => idle, live: async () => true, interrupt: async () => undefined,
    paste: async (_t, text) => { pasted.push(text); return pasteResult; },
    replica: { is: table.is, seenFloor: down.seenFloor, reportSeen: down.reportSeen },
  });
  const pullOnce = async (): Promise<number> => {
    const r = await link.request({ type: "pull", cursors: down.cursors("hub1") });
    return r.ok ? down.applyRows("hub1", r.frame) : 0;
  };
  assert.deepEqual(down.cursors("hub1"), { [ROOM]: 0 }, "入座过的 room 没副本 = 游标 0");
  assert.equal(await pullOnce(), 4);
  assert.ok(table.is(ROOM) && nodeStore.get(ROOM)?.rev === 4 && kicks === 1);
  assert.equal(JSON.parse(readFileSync(table.file, "utf8")).replicas[ROOM].n, 4);
  ok("节点: 拉到 rows → 建副本 (node-replicas.json) → 追加 → 推游标 → kick pump");
  // 副本拒本地写 (上行写是步骤 5)。
  const rv = nodeHub.append(ROOM, { author: W(R), kind: "say", origin: "tool", text: "我来了" });
  assert.ok(!rv.ok && rv.status === 409 && rv.reason.startsWith("replica-readonly") && rv.reason.includes("chat_reply / chat_say"));
  assert.throws(() => nodeHub.write(ROOM, [{ op: "seen", at: 1, room: ROOM, who: W(R), seq: 1 }]), ReplicaReadonly);
  ok("节点 hub.append / write 到副本 = replica-readonly");

  // 节点 pump: 照行上的 wake 投递; 不写本地 seen, 发 seen 帧 + 覆盖层。
  await nodeHub.pump();
  assert.equal(pasted.length, 1);
  assert.ok(pasted[0]!.includes("远端你好"));
  const seenFrames = sent.filter((f) => f.type === "seen");
  assert.equal(seenFrames.length, 1);
  assert.deepEqual([seenFrames[0]!.uid, seenFrames[0]!.room, seenFrames[0]!.upTo], [R, ROOM, 1]);
  assert.equal(nodeStore.get(ROOM)!.members.get(whoKey(W(R)))!.seen, 0, "副本上没有节点写的 seen");
  assert.equal(down.seenFloor(R, ROOM)?.seq, 1);
  // 中枢 seen op 还没下行之前再 pump: 覆盖层挡重投。
  await nodeHub.pump();
  assert.equal(pasted.length, 1, "覆盖层挡重投");
  // 中枢那边: seen op 由中枢写。
  assert.equal(hubStore.get(ROOM)!.members.get(whoKey(W(R)))!.seen, 1, "中枢账本上出现中枢写的 seen");
  const hubSeenOps = hubStore.opsAfter(ROOM, 0).filter((o) => o.op === "seen");
  assert.equal(hubSeenOps.length, 1);
  // 重发同一个 seen = dup ack, 不写第二行。
  const lastBatch = hubStore.get(ROOM)!.members.get(whoKey(W(R)))!.batches.at(-1);
  assert.deepEqual(feed.seen(NODE, { uid: R, room: ROOM, upTo: 1, idem: "k" }), { type: "ack", idem: "k", at: lastBatch, dup: true });
  assert.equal(hubStore.opsAfter(ROOM, 0).filter((o) => o.op === "seen").length, 1);
  // 别的节点 / 回退 / 超前被拒, 不落行。
  assert.equal(feed.seen("nffffffffffffffff", { uid: R, room: ROOM, upTo: 1 }).code, "not-seated");
  assert.equal(feed.seen(NODE, { uid: A, room: ROOM, upTo: 1 }).code, "not-seated");
  assert.equal(feed.seen(NODE, { uid: R, room: ROOM, upTo: 99 }).code, "seen-ahead");
  // 中枢 seen op 下行 → 覆盖层撤掉。
  assert.equal(await pullOnce(), 1);
  assert.equal(nodeStore.get(ROOM)!.members.get(whoKey(W(R)))!.seen, 1);
  assert.equal(down.seenFloor(R, ROOM), undefined);
  ok("节点 pump 投递 → seen 帧 → 中枢写 seen op (重发 dup、别人 / 超前拒) → 下行后覆盖层撤; 其间不重投");

  // uncertain: 不回报, 本地重投并标「可能已读」。
  clock += 1000;
  assert.ok(hub.append(ROOM, { author: W(A), kind: "ask", origin: "tool", to: [W(R)], text: "第二件" }).ok);
  await pullOnce();
  const before = sent.filter((f) => f.type === "seen").length;
  pasteResult = "uncertain";
  await nodeHub.pump();
  assert.equal(sent.filter((f) => f.type === "seen").length, before, "uncertain 不回报 seen");
  pasteResult = "ok";
  await nodeHub.pump();
  assert.ok(pasted[pasted.length - 1]!.includes("上次投递不确定"), "重投标可能已读");
  assert.equal(sent.filter((f) => f.type === "seen").length, before + 1);
  await pullOnce();
  ok("uncertain: 不报 seen, 本地重投带「可能已读」, 之后 ok 才报");

  // 扫描器跳过副本: gone / 判忙告警不在副本上写系统行 (也不抛)。
  clock += 1000;
  assert.ok(hub.append(ROOM, { author: W(A), kind: "ask", origin: "tool", to: [W(R)], text: "第三件" }).ok);
  await pullOnce();
  pasteResult = "gone";
  await nodeHub.pump();
  idle = false; pasteResult = "ok";
  clock += 60 * 60_000;
  await nodeHub.pump(); // 判忙超时 → 强制 Esc 投递 (本地 Esc), 不写告警行
  idle = true;
  const nodeSys = nodeStore.opsAfter(ROOM, 0).filter((o) => o.op === "msg" && (o as { author: Who }).author.kind === "daemon");
  const hubSys = hubStore.opsAfter(ROOM, 0).filter((o) => o.op === "msg" && (o as { author: Who }).author.kind === "daemon");
  assert.equal(nodeSys.length, hubSys.length, "副本里的系统行都是中枢写的 (节点没写)");
  assert.equal(hub.reconcileAfter().written.length, 0);
  assert.equal(nodeHub.reconcileAfter().due.length, 0, "after 补唤醒不扫副本");
  ok("副本 room: undelivered / 判忙告警 / after 补唤醒都不写 (也不抛)");

  // 断链: pull / seen 都失败, 覆盖层留着; 恢复后 flush 重发。
  await pullOnce();
  linkUp = false;
  clock += 1000;
  assert.ok(hub.append(ROOM, { author: W(A), kind: "ask", origin: "tool", to: [W(R)], text: "断链期间" }).ok);
  assert.equal(await pullOnce(), 0, "断链拉不到");
  linkUp = true;
  const revBefore = nodeStore.get(ROOM)!.rev!;
  const got = await pullOnce();
  assert.equal(nodeStore.get(ROOM)!.rev, revBefore + got);
  assert.equal(nodeStore.get(ROOM)!.rev, hubStore.get(ROOM)!.rev, "重连从游标续, 不丢不重 (副本 op 数 = 中枢)");
  assert.deepEqual(nodeStore.opsAfter(ROOM, 0), hubStore.opsAfter(ROOM, 0), "副本逐 op 与中枢相同");
  ok("断链重连: 从游标续, 副本逐 op 与中枢一致");

  // from 不连续 (例如节点副本被截断 / 中枢换了账本): 丢副本从 0 重拉。
  const full = hubStore.get(ROOM)!.rev!;
  down.applyRows("hub1", { rooms: [{ room: ROOM, from: full + 5, ops: [{ op: "notice", at: 1, room: ROOM, text: "x", by: DAEMON }], rev: full + 5 }] });
  assert.equal(nodeStore.get(ROOM), undefined, "丢掉副本");
  assert.equal(down.cursors("hub1")[ROOM], 0);
  await pullOnce();
  assert.equal(nodeStore.get(ROOM)!.rev, full);
  ok("from 不连续 = 丢副本 n=0 重拉, 重拉后与中枢一致");

  // gone: 离座 → 先给完 leave 再冻结, 之后不再拉。
  hub.write(ROOM, [{ op: "leave", at: clock, room: ROOM, who: W(R), by: DAEMON }]);
  await pullOnce();
  assert.equal(table.get(ROOM)?.frozen, true);
  assert.equal(nodeStore.get(ROOM)!.rev, hubStore.get(ROOM)!.rev, "离座那条 op 给完了");
  assert.deepEqual(down.cursors("hub1"), {}, "冻结的副本不再报游标");
  assert.equal(down.seatRefusal(ROOM), undefined, "副本 id 可以再入座");
  assert.equal(down.seatRefusal(ROOM, "hub1"), undefined, "同一个中枢的副本可以再入座");
  assert.match(down.seatRefusal(ROOM, "hub2") ?? "", /是中枢 hub1 的副本 \(现在连的是 hub2\)/, "换 attach 到别的中枢: 不续写旧副本");
  down.seated(ROOM, "hub1");
  assert.equal(table.get(ROOM)?.frozen, undefined, "再入座解冻");
  nodeStore.ensure("adhoc:mine", { at: 1, kind: "adhoc", by: DAEMON });
  assert.match(down.seatRefusal("adhoc:mine") ?? "", /不是副本/);
  ok("gone: 给完离座 op 后冻结、不再拉; 再入座解冻; 本地同 id 非副本 room / 别的中枢的副本 拒入座");
}

console.log("node-downlink ok");
