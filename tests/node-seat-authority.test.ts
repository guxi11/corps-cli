// §8.9-3 在座表以中枢为准 (docs/design/multi-deploy-cochannel.md §8.9、附录 A.2 `rows.seats` / `seat.decline`):
// 纯规则 reconcileSeats · 中枢新增座位 → 节点 node-seats.json 出现并开副本从 n=0 拉到行 · 中枢离座 → 节点去掉、副本 gone 冻结 ·
// 本地同 id 非副本 room → seat.decline (先落上行队列) → 中枢 leave + canceled + 提示行 · 老中枢 rows 不带 seats → 原表不动。
// 运行: npx tsx tests/node-seat-authority.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { EMPTY_NODES, nodeIdOf, registerNode, serializeNodes, type NodeTable } from "../src/shared/node-registry.js";
import { parseHubSeats, reconcileSeats, type NodeSeats } from "../src/shared/node-seat.js";
import { DAEMON, openDuties, whoKey, type Who } from "../src/shared/room.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createLeaveRooms } from "../src/daemon/room-leave.js";
import { createHubFeed } from "../src/daemon/node-feed.js";
import { createNodeAttach, nodesFileOf } from "../src/daemon/node-attach.js";
import { createHubSeat, createSeatAuthority, nodeSeatsFileOf, readNodeSeats } from "../src/daemon/node-seat.js";
import { createNodeDownlink, openReplicaTable } from "../src/daemon/node-replica.js";
import { createUplink, openOutbox } from "../src/daemon/node-outbox.js";
import { loadWizardStore } from "../src/daemon/wizard.js";

delete process.env.CORPS_DAEMON_SOCK;
delete process.env.CORPS_STATE_DIR;
const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const W = (id: string): Who => ({ kind: "wizard", id });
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
  const U1 = "w000000000001", U2 = "w000000000002", U3 = "w000000000003", U9 = "w000000000009";
  const t: NodeSeats = {
    [U1]: { hubId: "h", name: "a", rooms: ["chat:x", "chat:gone"], at: 10 },
    [U2]: { hubId: "h", name: "b", rooms: ["chat:y"], at: 10 },
    [U3]: { hubId: "h", name: "c", rooms: ["chat:new"], at: 50 }, // since=40 之后本地 corps seat 记的: 这份 seats 拍在它之前
    [U9]: { hubId: "other", name: "z", rooms: ["chat:q"], at: 1 },
  };
  const r = reconcileSeats(t, {
    hubId: "h", at: 100, since: 40, refuse: (room) => (room === "chat:local" ? "本地有同 id 的 room" : undefined),
    seats: [{ uid: U1, name: "a2", rooms: ["chat:x", "chat:add", "chat:local"] }, { uid: U3, name: "c", rooms: [] }],
  });
  assert.deepEqual(r.table[U1], { hubId: "h", name: "a2", rooms: ["chat:x", "chat:add"], at: 100 }, "中枢说的为准: 加 chat:add、去 chat:gone、拒 chat:local; 名字跟中枢");
  assert.equal(r.table[U2], undefined, "中枢名下没有的 uid 去掉");
  assert.deepEqual(r.table[U3]!.rooms, ["chat:new"], "pull 发出之后本地新记的座位保留");
  assert.deepEqual(r.table[U9], t[U9], "别的中枢的座位不动");
  assert.deepEqual(r.added, [{ uid: U1, room: "chat:add" }]);
  assert.deepEqual(r.removed.sort((a, b) => a.room.localeCompare(b.room)), [{ uid: U1, room: "chat:gone" }, { uid: U2, room: "chat:y" }]);
  assert.deepEqual(r.declines, [{ uid: U1, room: "chat:local", reason: "本地有同 id 的 room" }]);
  assert.equal(parseHubSeats(undefined), undefined, "rows 不带 seats = 老中枢");
  assert.deepEqual(parseHubSeats([{ uid: "bad" }, { uid: U1, rooms: ["chat:x", 3, "chat:x"] }]), [{ uid: U1, name: "", rooms: ["chat:x"] }]);
  ok("reconcileSeats: 中枢为准 (增 / 删 / 改名), 本地同 id 拒成 decline, 并发的本地新座位与别的中枢不动; 没有 seats = 老中枢");
}

// ── 中枢 + 节点 端到端 (真 frameRoute, 真下行循环) ────────────────────
const dir = mkdtempSync(join(tmpdir(), "corps-seat-authority-"));
let stopDown: (() => void) | undefined;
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

  // 中枢: 名册 (本地 lead + 远端 foo) · room 账本 · hub · leaveRooms · feed · seat · attach
  const hubW = loadWizardStore(join(hubDir, "wizards.json"));
  const lead = hubW.upsert("chat:wrA#lead", { name: "lead" });
  const U = "w00000000f00d";
  hubW.upsert(`node:${NODE}/${U}`, { uid: U, name: "foo", node: NODE, kind: "worker" });
  const A = lead.uid!;
  let feed: ReturnType<typeof createHubFeed> | undefined;
  const hubStore = openRoomStore(join(hubDir, "rooms"), { onAppend: (id, ops) => feed?.notify(id, ops) });
  let clock = 1_000_000;
  const hub = createRoomHub({
    store: hubStore, log, now: () => clock,
    wizardOf: (u) => { const w = hubW.byUid(u); return w ? { target: w.target, name: w.name, ...(w.node ? { remote: { node: w.node, linkUp: true } } : {}) } : undefined; },
    nameOf: (w) => (w.kind === "wizard" ? "." + (hubW.byUid(w.id)?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, interrupt: async () => undefined, paste: async () => "ok",
  });
  const leaveRooms = createLeaveRooms({ uidOf: (t) => hubW.get(t)?.uid, roomIds: hubStore.ids, roomState: (r) => hubStore.get(r), write: (r, ops) => { hub.write(r, ops); }, log });
  feed = createHubFeed({
    ids: hubStore.ids, opsAfter: hubStore.opsAfter, roomState: (r) => hubStore.get(r), remotes: () => hubW.all(), nameOf: (u) => hubW.byUid(u)?.name,
    write: (room, ops) => { hub.write(room, ops); }, log, now: () => clock,
  });
  const hs = createHubSeat({ wizards: hubW, roomState: (r) => hubStore.get(r), log, write: (r, ops) => { hub.write(r, ops); }, systemSay: (r, o) => { hub.systemSay(r, o); }, operatorsOf: () => [], leaveRooms });
  const na = createNodeAttach({ cfg: () => cfg, log, feed: () => feed, seatsOf: (n) => feed!.seatTable(n), decline: (d, node) => hs.decline(d, node) });
  const frame = async (f: Record<string, unknown>, nodeId = NODE): Promise<Record<string, unknown>> =>
    ((await call(na.routes["POST /node/frame"]!, { nodeId, connId: "c1", frame: { v: 1, ...f, seq: 7 } })).frames as Array<Record<string, unknown>>)[0]!;

  const [G1, G2, G3] = ["chat:wrG1", "chat:wrG2", "chat:wrG3"];
  let ord = 10;
  const seatOnHub = (room: string): void => { hub.write(room, [{ op: "join", at: clock, room, who: W(U), ord: ord++, via: "invite", by: DAEMON, role: "remote" }]); };
  for (const r of [G1, G2, G3]) {
    hubStore.ensure(r, { at: 1, kind: "wecom-group", by: DAEMON });
    hub.write(r, [{ op: "join", at: 2, room: r, who: W(A), ord: 1, via: "founder", by: DAEMON }]);
  }

  // 节点: 副本表 / room 账本 (G3 在本地已有同 id 的非副本 room) / 上行队列 / 座位权威 / 下行循环
  const table = openReplicaTable(nodeDir, log);
  const nodeStore = openRoomStore(join(nodeDir, "rooms"), { isReplica: table.is });
  nodeStore.ensure(G3, { at: 1, kind: "wecom-group", by: DAEMON });
  const nodeW = loadWizardStore(join(nodeDir, "wizards.json"));
  nodeW.upsert("chat:wrN#foo", { uid: U, name: "foo" });
  const sent: Array<Record<string, unknown>> = [];
  let oldHub = false;
  const link = {
    status: () => ({ state: "up", hubId: HUB }),
    request: async (f: Record<string, unknown>) => {
      sent.push(f);
      const fr = await frame(f.type === "pull" ? { ...f, waitMs: 20 } : f);
      if (oldHub && fr.type === "rows") delete fr.seats;
      return { ok: true as const, frame: fr };
    },
  };
  const uplink = createUplink({ link, outbox: openOutbox(nodeDir, log), log, now: () => clock });
  let down: ReturnType<typeof createNodeDownlink> | undefined;
  const auth = createSeatAuthority({ stateDir: () => nodeDir, wizards: () => nodeW, replica: () => down, uplink, log, now: () => clock });
  down = createNodeDownlink({
    link, table, get: (r) => nodeStore.get(r), appendDownlink: (r, ops) => { nodeStore.appendDownlink(r, ops); }, resetReplica: (r) => nodeStore.resetReplica(r),
    seatedRooms: (h) => Object.values(readNodeSeats(nodeDir)).filter((x) => x.hubId === h).flatMap((x) => x.rooms),
    onSeats: (h, raw, since) => { auth.applySeats(h, raw, since); },
    kick: () => undefined, uplink, log, now: () => clock, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  });
  stopDown = down.stop;
  const seats = () => readNodeSeats(nodeDir)[U]?.rooms.slice().sort() ?? [];

  // ① 中枢新增座位 (节点上没敲 corps seat) → 节点表出现 → 开副本从 0 拉到行
  assert.deepEqual(readNodeSeats(nodeDir), {}, "节点起先没有座位");
  seatOnHub(G1);
  assert.ok(hub.append(G1, { author: W(A), kind: "ask", origin: "tool", to: [W(U)], text: "G1 的活" }).ok);
  down.start();
  await until("G1 进座位表并拉到副本", () => seats().includes(G1) && (nodeStore.get(G1)?.rev ?? 0) === hubStore.get(G1)!.rev);
  assert.ok(table.is(G1), "G1 是副本");
  assert.ok(nodeStore.get(G1)!.msgs.some((m) => m.text === "G1 的活"), "副本里有中枢的行");
  assert.equal(readNodeSeats(nodeDir)[U]!.name, "foo");
  const hello = await frame({ type: "hello", node: { nodeId: NODE, label: "laptop", corps: "t" } });
  assert.deepEqual(hello.seats, [{ uid: U, name: "foo", rooms: [G1] }], "hello ack 的 seats 出自同一份入座缓存");
  ok("中枢新增座位 → 节点 node-seats.json 出现, 开副本从 n=0 拉到行; hello ack 同口径");

  // ② 再坐一间, 然后中枢离座 → 节点表去掉, 副本 gone 冻结
  seatOnHub(G2);
  await until("G2 进座位表", () => seats().includes(G2) && table.is(G2));
  hub.write(G2, [{ op: "leave", at: clock, room: G2, who: W(U), by: DAEMON }]);
  await until("G2 从座位表去掉且副本冻结", () => !seats().includes(G2) && !!table.get(G2)?.frozen);
  assert.deepEqual(seats(), [G1]);
  ok("中枢离座 → 节点 node-seats.json 去掉该 room, 副本照 gone 冻结");

  // ③ 中枢说在座 G3、节点本地有同 id 的非副本 room → seat.decline (local-room) → 中枢 leave + canceled + 提示行
  const dG3 = (() => { seatOnHub(G3); const v = hub.append(G3, { author: W(A), kind: "ask", origin: "tool", to: [W(U)], text: "G3 的活" }); assert.ok(v.ok); return v.row; })();
  await until("中枢 G3 里 foo 离座", () => !hubStore.get(G3)!.members.has(whoKey(W(U))));
  const d1 = sent.filter((f) => f.type === "seat.decline");
  assert.equal(d1.length, 1, "只发一次");
  assert.deepEqual([d1[0]!.uid, d1[0]!.room, d1[0]!.why, typeof d1[0]!.idem], [U, G3, "local-room", "string"]);
  const g3 = hubStore.get(G3)!;
  const cancel = g3.msgs.find((m) => m.re?.includes(dG3.id) && m.author.kind === "daemon");
  assert.deepEqual([cancel?.status, cancel?.wake], ["canceled", [A]], "名下 duty 落 canceled 叫醒提问方");
  assert.ok(!openDuties(g3).some((d) => d.msg === dG3.id));
  assert.ok(g3.msgs.some((m) => m.author.kind === "daemon" && (m.text ?? "").includes("远端离座 @laptop")), "一行系统提示, 不静默");
  assert.ok(!seats().includes(G3) && !table.is(G3), "节点不记这个座位, 也没给它开副本");
  assert.equal(nodeStore.get(G3)!.rev, 1, "本地同 id 的 room 没被动");
  assert.equal(uplink.status().queued, 0, "decline 已结掉出队");
  // 之后几轮 pull: 中枢 seats 不再列 G3 → 不再发 decline
  const n0 = sent.length;
  await until("再跑几轮 pull", () => sent.filter((f, i) => i >= n0 && f.type === "pull").length >= 3);
  assert.equal(sent.filter((f) => f.type === "seat.decline").length, 1, "不重复发");
  // 同一帧重放 (回答丢了、按同 idem 重发): 幂等, 不再落行
  const rows0 = g3.rev;
  const again = await frame({ ...d1[0]! });
  assert.deepEqual([again.type, again.already], ["ack", true]);
  assert.equal(hubStore.get(G3)!.rev, rows0);
  ok("本地同 id 非副本 → seat.decline 经上行队列 → 中枢 leave + canceled + 提示行; 不重复发, 重放幂等");

  // ④ 老中枢: rows 不带 seats → 节点原表不动 (哪怕中枢那边又动了座位)
  oldHub = true;
  const before = readFileSync(nodeSeatsFileOf(nodeDir), "utf8");
  hub.write(G1, [{ op: "leave", at: clock, room: G1, who: W(U), by: DAEMON }]);
  const n1 = sent.length;
  await until("老中枢几轮 pull", () => sent.filter((f, i) => i >= n1 && f.type === "pull").length >= 3);
  assert.equal(readFileSync(nodeSeatsFileOf(nodeDir), "utf8"), before, "座位表一个字节都没改");
  assert.equal(auth.applySeats(HUB, undefined, clock), false);
  ok("老中枢 rows 不带 seats → 节点保持原表");
  down.stop();

  // ⑤ 别的节点替这个 uid 发 decline → not-yours, 中枢不动
  const pk2 = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const reg2 = registerNode(reg.table as NodeTable, { pubkey: pk2, owner: "wecom:alice", label: "other" }, 1);
  assert.ok(reg2.ok);
  writeFileSync(nodesFileOf(cfg), serializeNodes(reg2.table as NodeTable));
  const na2 = createNodeAttach({ cfg: () => cfg, log, decline: (d, node) => hs.decline(d, node) });
  seatOnHub(G2);
  const foreign = ((await call(na2.routes["POST /node/frame"]!, { nodeId: nodeIdOf(pk2), connId: "c2", frame: { v: 1, type: "seat.decline", seq: 1, idem: "x-1", uid: U, why: "retired" } })).frames as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual([foreign.type, foreign.code, foreign.retry], ["error", "not-yours", false]);
  assert.ok(hubW.byUid(U) && hubStore.get(G2)!.members.has(whoKey(W(U))), "记录与座位都还在");
  const bad = ((await call(na2.routes["POST /node/frame"]!, { nodeId: nodeIdOf(pk2), connId: "c2", frame: { v: 1, type: "seat.decline", seq: 2, uid: U, why: "local-room" } })).frames as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual([bad.type, bad.code], ["error", "bad-request"], "local-room 不带 room = bad-request");
  ok("别的节点的 uid 被拒 (not-yours); 形状不对 bad-request");
} finally {
  stopDown?.();
  rmSync(dir, { recursive: true, force: true });
}
console.log("node-seat-authority: all passed");
