// §8.9 s4 节点成员本机退役 → 中枢离座 (docs/design/multi-deploy-cochannel.md §8.9、附录 A.2 `seat.decline`):
// 节点 busy 那一拍扫座位表, 已结束 (endedAt) / 记录没了的成员经上行队列发 seat.decline{why:"retired"} —— 中枢按成员结束各 room 离座
// (名下 duty 落 canceled 叫醒提问方 / 人问的转 host), 删远端记录、清忙闲快照; 节点收 ack 后从 node-seats.json 去掉它, 不再进 busy 快照。
// 断链时退役 → 恢复后补发 (队列落盘, 重启后同一 idem 重发) · 重复 decline 幂等 · 中枢半途写失败 → 冷却后重发补完。
// 运行: npx tsx tests/node-retire.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { busyEntryOf, type BusyEntry } from "../src/shared/node-busy.js";
import { EMPTY_NODES, nodeIdOf, registerNode, serializeNodes, type NodeTable } from "../src/shared/node-registry.js";
import { retireReason } from "../src/shared/node-seat.js";
import { DAEMON, dutiesHeldBy, openDuties, whoKey, type RoomOp, type Who } from "../src/shared/room.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createLeaveRooms } from "../src/daemon/room-leave.js";
import { createNodeAttach, nodesFileOf } from "../src/daemon/node-attach.js";
import { createHubSeat, createSeatAuthority, nodeSeatsFileOf, readNodeSeats } from "../src/daemon/node-seat.js";
import { createUplink, openOutbox } from "../src/daemon/node-outbox.js";
import { createBusyReporter } from "../src/daemon/node-busy.js";
import { loadWizardStore } from "../src/daemon/wizard.js";

delete process.env.CORPS_DAEMON_SOCK;
delete process.env.CORPS_STATE_DIR;
const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const W = (id: string): Who => ({ kind: "wizard", id });
const H = (id: string): Who => ({ kind: "human", id });
const until = async (what: string, cond: () => boolean, ms = 3_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`等不到: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const call = async (h: (...a: never[]) => unknown, body: unknown): Promise<Record<string, unknown>> => {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, socket: {} }) as unknown as IncomingMessage;
  let text = "";
  const res = { statusCode: 0, setHeader: () => undefined, end: (s: string) => { text = s; } } as unknown as ServerResponse;
  await (h as unknown as (rq: IncomingMessage, rs: ServerResponse, u: URL) => Promise<void>)(req, res, new URL("http://corps/x"));
  return JSON.parse(text) as Record<string, unknown>;
};

// ── 纯规则 ────────────────────────────────────────────────────────────
{
  const live = { name: "foo", uid: "w000000000001" };
  assert.equal(retireReason(live), undefined);
  assert.match(retireReason(undefined)!, /没有它/);
  assert.match(retireReason({ ...live, endedAt: 5 })!, /结束/);
  assert.match(retireReason({ ...live, ordinal: 2 })!, /分身/);
  assert.match(retireReason({ ...live, kind: "me" })!, /\.me/);
  assert.match(retireReason({ ...live, node: "nX" })!, /远端记录/);
  ok("retireReason: 记录没了 / endedAt / 变成不可入座 / 别处的远端记录 = 退役");
}

const dir = mkdtempSync(join(tmpdir(), "corps-node-retire-"));
try {
  const hubDir = join(dir, "hub");
  const nodeDir = join(dir, "node");
  mkdirSync(hubDir, { recursive: true });
  mkdirSync(nodeDir, { recursive: true });
  const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: hubDir } });
  const pk = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const reg = registerNode(EMPTY_NODES, { pubkey: pk, owner: "wecom:alice", label: "laptop" }, 1);
  assert.ok(reg.ok);
  writeFileSync(nodesFileOf(cfg), serializeNodes(reg.table as NodeTable));
  const NODE = nodeIdOf(pk);
  const HUB = "hub1";
  const [U1, U2, U3] = ["w0000000000a1", "w0000000000a2", "w0000000000a3"];
  const [G1, G2] = ["chat:wrG1", "chat:wrG2"];

  // 中枢
  const hubW = loadWizardStore(join(hubDir, "wizards.json"));
  const A = hubW.upsert("chat:wrA#lead", { name: "lead" }).uid!;
  for (const [u, n] of [[U1, "one"], [U2, "two"], [U3, "three"]] as const) hubW.upsert(`node:${NODE}/${u}`, { uid: u, name: n, node: NODE, kind: "worker" });
  let clock = 1_000_000;
  const hubStore = openRoomStore(join(hubDir, "rooms"));
  const hub = createRoomHub({
    store: hubStore, log, now: () => clock,
    wizardOf: (u) => { const w = hubW.byUid(u); return w ? { target: w.target, name: w.name, ...(w.node ? { remote: { node: w.node, linkUp: true } } : {}) } : undefined; },
    nameOf: (w) => (w.kind === "wizard" ? "." + (hubW.byUid(w.id)?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, interrupt: async () => undefined, paste: async () => "ok",
  });
  const failOnce = new Set<string>();
  const leaveRooms = createLeaveRooms({
    uidOf: (t) => hubW.get(t)?.uid, roomIds: hubStore.ids, roomState: (r) => hubStore.get(r), log,
    write: (r, ops) => { if (failOnce.delete(r)) throw new Error("ENOSPC"); hub.write(r, ops); },
  });
  const busyBoard = new Map<string, BusyEntry>();
  const hs = createHubSeat({
    wizards: hubW, roomState: (r) => hubStore.get(r), log, write: (r, ops) => { hub.write(r, ops); }, systemSay: (r, o) => { hub.systemSay(r, o); }, operatorsOf: () => [], leaveRooms,
    forgetBusy: (nodeId, uid) => { const e = busyBoard.get(nodeId); if (e) { const { [uid]: _g, ...uids } = e.uids; busyBoard.set(nodeId, { ...e, uids }); } },
  });
  const na = createNodeAttach({
    cfg: () => cfg, log, decline: (d, node) => hs.decline(d, node),
    busy: (nodeId, f) => { const e = busyEntryOf(f, nodeId, (u) => hubW.byUid(u)?.node, clock); busyBoard.set(nodeId, e); return { type: "ack", n: Object.keys(e.uids).length }; },
  });
  const frame = async (f: Record<string, unknown>): Promise<Record<string, unknown>> =>
    ((await call(na.routes["POST /node/frame"]!, { nodeId: NODE, connId: "c1", frame: { v: 1, ...f, seq: 7 } })).frames as Array<Record<string, unknown>>)[0]!;
  let ord = 10;
  for (const r of [G1, G2]) {
    hubStore.ensure(r, { at: 1, kind: "wecom-group", by: DAEMON });
    hub.write(r, [{ op: "join", at: 2, room: r, who: W(A), ord: 1, via: "founder", by: DAEMON }]);
    hub.write(r, [U1, U2, U3].map((u): RoomOp => ({ op: "join", at: 3, room: r, who: W(u), ord: ord++, via: "invite", by: DAEMON, role: "remote" })));
  }
  const ask = (r: string, to: string, text: string) => { const v = hub.append(r, { author: W(A), kind: "ask", origin: "tool", to: [W(to)], text }); assert.ok(v.ok); return v.row; };
  const d1g1 = ask(G1, U1, "G1 给 one");
  const d1g2 = ask(G2, U1, "G2 给 one");
  const human = hub.append(G1, { author: H("alice"), kind: "say", origin: "inbound", to: [W(U1)], text: "人点名 one" });
  assert.ok(human.ok);
  const d2 = ask(G1, U2, "G1 给 two");
  const d3 = ask(G2, U3, "G2 给 three");

  // 节点: 名册 (三个本机成员) + 座位表 + 上行队列 + 座位权威 + busy 上报
  const nodeW = loadWizardStore(join(nodeDir, "wizards.json"));
  const T = { [U1]: "chat:wrN#one", [U2]: "chat:wrN#two", [U3]: "chat:wrN#three" };
  for (const [u, n] of [[U1, "one"], [U2, "two"], [U3, "three"]] as const) nodeW.upsert(T[u], { uid: u, name: n });
  writeFileSync(nodeSeatsFileOf(nodeDir), JSON.stringify({ version: 1, seats: Object.fromEntries([U1, U2, U3].map((u) => [u, { hubId: HUB, name: u, rooms: [G1, G2], at: 1 }])) }));
  let up = true;
  let since = 100;
  let dropDecline = 0; // 链路在飞途中断: seat.decline 这几次拿不到回答
  const sent: Array<Record<string, unknown>> = [];
  const link = {
    status: () => ({ state: up ? "up" as const : "backoff" as const, since, attempts: 0, hubId: HUB }),
    request: async (f: Record<string, unknown>) => {
      if (!up) return { ok: false as const, reason: "down" };
      sent.push(f);
      if (f.type === "seat.decline" && dropDecline > 0) { dropDecline--; return { ok: false as const, reason: "link broke" }; }
      return { ok: true as const, frame: await frame(f) };
    },
  };
  const boot = () => {
    const uplink = createUplink({ link, outbox: openOutbox(nodeDir, log), log, now: () => clock });
    const auth = createSeatAuthority({ stateDir: () => nodeDir, wizards: () => nodeW, replica: () => undefined, uplink, log, now: () => clock });
    const busy = createBusyReporter({ link, seatedUids: auth.sweep, probe: async () => ({ busy: false, parked: false }), log, now: () => clock });
    return { uplink, auth, busy };
  };
  let n = boot();
  const seatUids = () => Object.keys(readNodeSeats(nodeDir)).sort();
  const lastBusy = () => Object.keys((sent.filter((f) => f.type === "busy").at(-1)?.uids ?? {}) as Record<string, unknown>).sort();
  const declines = () => sent.filter((f) => f.type === "seat.decline");
  const member = (r: string, u: string) => hubStore.get(r)!.members.has(whoKey(W(u)));

  assert.equal(await n.busy.tick(), true);
  assert.deepEqual(Object.keys(busyBoard.get(NODE)!.uids).sort(), [U1, U2, U3], "起先三个都在 busy 快照里");
  const fullBoard = busyBoard.get(NODE)!;

  // ① 节点上 stop_wizard end 了 one → 下一拍 decline → 中枢各 room 离座 + canceled + 人问的转 host, 删记录, 清忙闲; 节点表去掉
  nodeW.upsert(T[U1], { endedAt: clock });
  await n.busy.tick();
  assert.deepEqual(lastBusy(), [U2, U3], "退役的不再进 busy 快照");
  await until("one 在中枢退干净", () => !hubW.byUid(U1) && !seatUids().includes(U1));
  assert.ok(!member(G1, U1) && !member(G2, U1), "各 room 都离座");
  for (const [r, d] of [[G1, d1g1], [G2, d1g2]] as const) {
    const rows = hubStore.get(r)!.msgs.filter((m) => m.re?.includes(d.id) && m.author.kind === "daemon");
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.status, rows[0]!.wake], ["canceled", [A]], "名下 duty 落 canceled 叫醒提问方");
  }
  assert.ok(hubStore.get(G1)!.msgs.some((m) => m.re?.includes(human.ok ? human.row.id : "") && m.sys === "left-handoff"), "人问的转 host");
  assert.ok(dutiesHeldBy(hubStore.get(G1)!, W(A)).some((d) => d.msg === (human.ok ? human.row.id : "")));
  assert.deepEqual(Object.keys(busyBoard.get(NODE)!.uids).sort(), [U2, U3], "busy 快照里它的条目清掉");
  assert.equal(declines().length, 1);
  assert.deepEqual([declines()[0]!.uid, declines()[0]!.room, declines()[0]!.why], [U1, undefined, "retired"]);
  assert.ok(openDuties(hubStore.get(G1)!).some((d) => d.msg === d2.id), "别的成员的 duty 不动");
  ok("节点结束已入座成员 → 中枢各 room leave + canceled (人问的转 host) + 删记录 + 清 busy; 节点表去掉, busy 不再报它");

  // ② 重复 decline (回答丢了按同 idem 重发): 幂等, 不再落行
  const revs = () => [G1, G2].map((r) => hubStore.get(r)!.rev).join(",");
  const r0 = revs();
  const replay = await frame({ ...declines()[0]! });
  assert.deepEqual([replay.type, replay.already], ["ack", true]);
  assert.equal(revs(), r0);
  ok("重复 decline 幂等");

  // ③ 断链时 two 的记录没了 → 断着不扫; 恢复后那一拍发出, 但在飞途中又断 → 留在队列 (落盘); 节点重启后同一 idem 补完, 不重复进队
  up = false;
  nodeW.drop(T[U2]);
  assert.equal(await n.busy.tick(), false);
  assert.equal(declines().length, 1, "断链时不发");
  up = true; since = 200; dropDecline = 1;
  await n.busy.tick();
  await until("decline 发过一次没拿到回答", () => declines().length === 2);
  assert.equal(n.uplink.status().queued, 1, "留在上行队列");
  assert.ok(hubW.byUid(U2) && member(G1, U2), "中枢还没处理");
  n.uplink.stop(); n.busy.stop();
  n = boot(); // 节点 daemon 重启: 队列从盘上读回
  assert.equal(n.auth.open(), 1, "未结的 decline 从队列重建");
  n.auth.sweep(HUB);
  assert.equal(n.uplink.status().queued, 1, "重扫不重复进队");
  // 忙闲快照里它的条目只能靠 decline 的 forgetBusy 清: 上面那拍 busy 已不报它 (整块覆盖), 这里按断链前的快照塞回去, 重发期间不再有 busy 帧
  busyBoard.set(NODE, { ...busyBoard.get(NODE)!, uids: { ...busyBoard.get(NODE)!.uids, [U2]: fullBoard.uids[U2]! } });
  n.uplink.kick();
  await until("two 在中枢退干净", () => !hubW.byUid(U2) && !seatUids().includes(U2));
  const twoIdems = new Set(declines().filter((f) => f.uid === U2).map((f) => f.idem));
  assert.equal(twoIdems.size, 1, "同一个 idem 重发");
  const c2 = hubStore.get(G1)!.msgs.filter((m) => m.re?.includes(d2.id) && m.author.kind === "daemon");
  assert.deepEqual(c2.map((m) => m.status), ["canceled"]);
  assert.equal(busyBoard.get(NODE)!.uids[U2], undefined, "decline 清掉它在 busy 快照里的条目 (forgetBusy)");
  assert.ok(busyBoard.get(NODE)!.uids[U3], "别的成员的条目不动");
  ok("断链时退役 → 恢复后补发; 在飞途中断 → 落盘的队列在重启后按同一 idem 补完");

  // ④ 中枢半途写失败 (G2 ENOSPC): write-failed (不可重试, 不堵 write lane) —— 记录留着, 节点冷却后重新提交补完
  failOnce.add(G2);
  nodeW.drop(T[U3]);
  await n.busy.tick();
  await until("第一次 decline 被回 write-failed", () => declines().filter((f) => f.uid === U3).length >= 1 && !member(G1, U3));
  assert.ok(hubW.byUid(U3) && member(G2, U3), "G2 没写成: 记录和座位留着");
  await until("队列结掉 (不占队头)", () => !n.uplink.pending().some((e) => e.frame.type === "seat.decline"));
  assert.ok(seatUids().includes(U3), "座位照留, 等重发");
  await n.busy.tick();
  assert.equal(declines().filter((f) => f.uid === U3).length, 1, "冷却内不重发");
  clock += 61_000;
  await n.busy.tick();
  await until("three 补完", () => !hubW.byUid(U3) && !member(G2, U3) && !seatUids().includes(U3));
  assert.equal(new Set(declines().filter((f) => f.uid === U3).map((f) => f.idem)).size, 2, "冷却后以新的 idem 重新提交");
  assert.deepEqual(hubStore.get(G2)!.msgs.filter((m) => m.re?.includes(d3.id) && m.author.kind === "daemon").map((m) => m.status), ["canceled"], "G2 只一行 canceled");
  assert.deepEqual(seatUids(), []);
  assert.equal(await n.busy.tick(), false, "座位表空了: busy 不再报");
  ok("中枢半途写失败 → write-failed 不堵队头, 记录留着, 冷却后重发补完且不重复落行");
  n.uplink.stop();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("node-retire: all passed");
