// 无感入座 §8.9-1: 节点 hello 预登记可入座成员 —— 开关 / 白名单 / 分身被滤 · 中枢建远端记录 (不进 room) + seatable 标记 ·
// 撞名 -N 经 ack 回节点就地改名 · uid-taken 跳过 · 重复 hello 幂等 · 下次没列的清标记 (记录不删) · 老节点不带 = 照旧。
// 运行: npx tsx tests/node-seatable.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { nodeTargetOf, parseHelloSeatable, planSeatable, seatableOf } from "../src/shared/node-seat.js";
import { EMPTY_NODES, nodeIdOf, registerNode, serializeNodes } from "../src/shared/node-registry.js";
import { DAEMON, foldRoom, type RoomOp } from "../src/shared/room.js";
import { createNodeAttach, nodesFileOf } from "../src/daemon/node-attach.js";
import { createHubSeat, createNodeSeat } from "../src/daemon/node-seat.js";
import { foldName, loadWizardStore, pickName } from "../src/daemon/wizard.js";

delete process.env.CORPS_DAEMON_SOCK;
delete process.env.CORPS_STATE_DIR;
const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const U = (n: number): string => `w${n.toString(16).padStart(12, "0")}`;

// ── 纯核 ──────────────────────────────────────────────────────────────
{
  const recs = [
    { uid: U(1), name: "foo", description: "d", tier: "standard" },
    { uid: U(2), name: "Bar" },
    { uid: U(3), name: "lead-1", ordinal: 1 },
    { uid: U(4), name: "me", kind: "me" },
    { uid: U(5), name: "watch", kind: "monitor" },
    { uid: U(6), name: "far", node: "n9" },
    { name: "nouid" },
  ];
  assert.deepEqual(seatableOf(recs, true, foldName).map((e) => e.name), ["foo", "Bar"], "true = 全部自由成员; 分身 / .me / perceptron / 远端记录 / 没 uid 都滤掉");
  assert.deepEqual(seatableOf(recs, true, foldName)[0], { uid: U(1), name: "foo", description: "d", tier: "standard" });
  assert.deepEqual(seatableOf(recs, false, foldName), [], "false = 不报");
  assert.deepEqual(seatableOf(recs, [".bar", "lead-1", "nope"], foldName).map((e) => e.name), ["Bar"], "白名单: 大小写不敏感、可带点; 分身即便在名单里也不报");
  assert.deepEqual(seatableOf(recs, [], foldName), [], "空白名单 = 一个都不报");
  assert.deepEqual(seatableOf([{ uid: U(1), name: "foo", endedAt: 1 }, { uid: U(2), name: "bar" }], true, foldName).map((e) => e.name), ["bar"], "已结束 (endedAt) 的不报 —— 否则与退役 decline 来回");

  assert.equal(parseHelloSeatable({ type: "hello" }), undefined, "老节点不带 seatable");
  const p = parseHelloSeatable({ seatable: [{ uid: U(1), name: " foo " }, { uid: "bad", name: "x" }, { uid: U(2), name: "!!!" }, { uid: U(1), name: "dup" }, null], avoid: ["a", 3, ""] });
  assert.deepEqual(p, { entries: [{ uid: U(1), name: "foo" }], avoid: ["a"] }, "坏项 / 重复 uid 丢掉, 不拒整帧");

  const pick = (w: string, t: readonly string[]) => pickName(w, t);
  const plans = planSeatable({
    entries: [{ uid: U(1), name: "foo" }, { uid: U(2), name: "foo-2" }, { uid: U(3), name: "bar" }, { uid: U(4), name: "baz" }, { uid: U(5), name: "qux" }, { uid: U(6), name: "same" }],
    avoid: ["foo-3"], nodeId: "n1", hubNames: ["foo", "qux", "baz-2", "q5", "same"], pick,
    existing: (u) => (u === U(3) ? { name: "hubbar" } : u === U(4) ? { node: "n1", name: "baz-2" } : u === U(5) ? { node: "n1", name: "q5" } : u === U(6) ? { node: "n1", name: "same" } : undefined),
  });
  assert.deepEqual(plans.map((x) => (x.ok ? [x.uid, x.name, x.renamed, x.fresh] : [x.uid, x.code])), [
    [U(1), "foo-4", true, true], // 中枢 foo 占 · 本帧 foo-2 · avoid foo-3
    [U(2), "foo-2", false, true],
    [U(3), "uid-taken"],
    [U(4), "baz", false, false], // 已属本节点、节点上改过名: 中枢跟着改成节点名 (避开的不含它自己的旧名)
    [U(5), "qux-2", true, false], // 节点新名在中枢被占: 退 -N, 回 renamed 让节点跟
    [U(6), "same", false, false], // 名字一致: 不动
  ]);
  assert.deepEqual(plans.map((x) => (x.ok ? !!x.hubRename : null)), [false, false, null, true, true, false], "只有已有记录且名字变了才改中枢记录");
  ok("纯核: seatableOf 开关 / 白名单 / 过滤 · hello 解析 · planSeatable 撞名 / uid-taken / 幂等");
}

// ── 中枢 hello + 节点 ack 串起来 ─────────────────────────────────────────
type Res = { status: number; body: Record<string, unknown> };
const call = async (h: (...a: never[]) => unknown, body?: unknown): Promise<Res> => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {}, socket: {} }) as unknown as IncomingMessage;
  let status = 0;
  let text = "";
  const res = { statusCode: 0, setHeader: () => undefined, end: (s: string) => { status = res.statusCode; text = s; } } as unknown as ServerResponse & { statusCode: number };
  await (h as unknown as (rq: IncomingMessage, rs: ServerResponse, u: URL) => Promise<void>)(req, res, new URL("http://corps/x"));
  return { status, body: JSON.parse(text) as Record<string, unknown> };
};

const dir = mkdtempSync(join(tmpdir(), "corps-node-seatable-"));
process.env.CORPS_HOME = dir;
try {
  const hubDir = join(dir, "hub"), nodeDir = join(dir, "node");
  mkdirSync(hubDir, { recursive: true });
  const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: hubDir } });
  assert.equal(cfg.daemon.nodeLink.autoSeat, true, "autoSeat 缺省 true");
  assert.deepEqual(ConfigSchema.parse({ daemon: { nodeLink: { autoSeat: ["foo"] } } }).daemon.nodeLink.autoSeat, ["foo"]);
  const pk = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const reg = registerNode(EMPTY_NODES, { pubkey: pk, owner: "wecom:alice", label: "devnode" }, 1);
  assert.ok(reg.ok);
  const nodeId = nodeIdOf(pk);
  writeFileSync(nodesFileOf(cfg), serializeNodes(reg.table));

  const hub = loadWizardStore(join(hubDir, "wizards.json"));
  const hubFoo = hub.upsert("chat:wrG", { name: "foo", kind: "steward" });
  const rooms = new Map<string, RoomOp[]>([["chat:wrG", [{ op: "join", at: 1, room: "chat:wrG", who: { kind: "human", id: "alice" }, ord: 1, via: "inbound", by: DAEMON }]]]);
  const roomState = (id: string) => (rooms.has(id) ? foldRoom(id, rooms.get(id)!) : undefined);
  const said: string[] = [];
  const hs = createHubSeat({ wizards: hub, roomState, log, now: () => 1000, write: (r, ops) => { rooms.get(r)!.push(...ops); }, systemSay: (_r, o) => { said.push(o.text); }, operatorsOf: () => [] });
  const na = createNodeAttach({ cfg: () => cfg, log, seat: hs.seat, seatsOf: (n) => hs.seatsOf(n, () => [...rooms.keys()]), preregister: hs.preregister });
  const frame = async (f: Record<string, unknown>) => ((await call(na.routes["POST /node/frame"]!, { nodeId, connId: "c1", frame: f })).body.frames as Record<string, unknown>[])[0]!;

  // 节点: foo (撞中枢 foo) · helper · 分身 lead-1 · .me · 以及一个 uid 恰是中枢本地成员的 (uid-taken)
  const node = loadWizardStore(join(nodeDir, "wizards.json"));
  const nFoo = node.upsert("user:nu#foo", { name: "foo", description: "本地 foo", tier: "standard" });
  const nHelp = node.upsert("user:nu#helper", { name: "helper" });
  node.upsert("user:nu#lead", { name: "lead-1", ordinal: 1 });
  node.upsert("user:nu#me", { name: "me", kind: "me" });
  const link = { status: () => ({ state: "up", hubId: na.hubId }), request: async () => ({ ok: false as const, reason: "unused" }) };
  const ns = createNodeSeat({ wizards: () => node, link, stateDir: () => nodeDir, log });
  // uid-taken: 伪造一条 uid 与中枢本地 foo 相同的节点记录 (正常不会发生, 只测中枢跳过)
  const extra = parseHelloSeatable({ seatable: [{ uid: hubFoo.uid, name: "spy" }] })!.entries;

  const helloOf = (autoSeat: boolean | string[], more: typeof extra = []) => {
    const h = ns.helloSeatable(autoSeat);
    return { type: "hello", seq: 1, node: { nodeId, label: "devnode", corps: "t" }, ...(h ? { ...h, seatable: [...h.seatable, ...more] } : {}) };
  };
  const h1 = helloOf(true, extra);
  assert.deepEqual((h1.seatable as Array<{ name: string }>).map((e) => e.name), ["foo", "helper", "spy"]);
  assert.ok((h1.avoid as string[]).includes("lead-1") && (h1.avoid as string[]).includes("me") && !(h1.avoid as string[]).includes("foo"), "avoid = 不可入座的本地名");
  const ack1 = await frame(h1);
  assert.equal(ack1.type, "ack");
  assert.deepEqual(ack1.seatable, [{ uid: nFoo.uid, name: "foo-2", renamed: true }, { uid: nHelp.uid, name: "helper", renamed: false }], "uid-taken 的不回; 撞名 -N");
  const rFoo = hub.get(nodeTargetOf(nodeId, nFoo.uid!))!;
  assert.deepEqual({ name: rFoo.name, node: rFoo.node, owner: rFoo.owner, seatable: rFoo.seatable, kind: rFoo.kind, tier: rFoo.tier, description: rFoo.description },
    { name: "foo-2", node: nodeId, owner: "wecom:alice", seatable: true, kind: "worker", tier: "standard", description: "本地 foo" }, "远端记录 owner 取登记表, 带 seatable 标记");
  assert.equal(hub.get("chat:wrG")!.uid, hubFoo.uid, "uid-taken: 中枢本地成员原样");
  assert.equal(hub.all().filter((w) => w.node).length, 2);
  assert.equal(rooms.get("chat:wrG")!.length, 1, "预登记不进任何 room");
  assert.equal(said.length, 0, "不落系统行");
  assert.deepEqual(ack1.seats, [{ uid: nFoo.uid, name: "foo-2", rooms: [] }, { uid: nHelp.uid, name: "helper", rooms: [] }], "seats 同一拍算: 记录在、没入座");
  const renamed = ns.applySeatable(ack1.seatable);
  assert.deepEqual(renamed, [{ uid: nFoo.uid, from: "foo", to: "foo-2" }]);
  assert.equal(node.get("user:nu#foo")!.name, "foo-2", "节点就地改名 (会话键不变)");
  ok("hello 预登记: 远端记录 + 标记 · 不进 room · 撞名 -N 回改名 · uid-taken 跳过");

  // 重复 hello 幂等: 名字已一致, renamed false, 不多记录
  const ack2 = await frame(helloOf(true));
  assert.deepEqual(ack2.seatable, [{ uid: nFoo.uid, name: "foo-2", renamed: false }, { uid: nHelp.uid, name: "helper", renamed: false }]);
  assert.deepEqual(ns.applySeatable(ack2.seatable), []);
  // 节点上改名 (wizard_whoami name): 下一次 hello 中枢跟着改, 不把节点改回去
  node.rename("user:nu#helper", "aide");
  const ackR = await frame(helloOf(true));
  assert.deepEqual((ackR.seatable as Array<{ uid: string; name: string; renamed: boolean }>).find((x) => x.uid === nHelp.uid), { uid: nHelp.uid, name: "aide", renamed: false });
  assert.equal(hub.get(nodeTargetOf(nodeId, nHelp.uid!))!.name, "aide", "中枢记录跟节点改名");
  assert.deepEqual(ns.applySeatable(ackR.seatable), [], "节点不被改回去");
  node.rename("user:nu#helper", "helper");
  await frame(helloOf(true));
  assert.equal(hub.get(nodeTargetOf(nodeId, nHelp.uid!))!.name, "helper");
  assert.equal(hub.all().filter((w) => w.node).length, 2);
  ok("重复 hello 幂等");

  // foo-2 入座一个 room 后, 白名单只剩 helper: foo-2 清标记, 记录和座位都留着
  const seatRes = hs.seat({ uid: nFoo.uid!, name: "foo-2", room: "chat:wrG", description: "", avoid: [] }, { nodeId, label: "devnode", owner: "wecom:alice" });
  assert.ok(seatRes.ok);
  const ack3 = await frame(helloOf(["helper"]));
  assert.deepEqual((ack3.seatable as Array<{ uid: string }>).map((x) => x.uid), [nHelp.uid]);
  assert.equal(hub.get(nodeTargetOf(nodeId, nFoo.uid!))!.seatable, undefined, "没列的清标记");
  assert.ok(hub.get(nodeTargetOf(nodeId, nFoo.uid!)), "已入座的记录不删");
  assert.deepEqual((ack3.seats as Array<{ uid: string; rooms: string[] }>).find((x) => x.uid === nFoo.uid)!.rooms, ["chat:wrG"]);
  // autoSeat false: 报空表 —— 中枢清掉全部标记 (主人点名不再自动入座), 已入座的记录与座位不动
  assert.deepEqual(ns.helloSeatable(false), { seatable: [], avoid: [] });
  const ack4 = await frame(helloOf(false));
  assert.deepEqual(ack4.seatable, [], "空表的 hello: ack 回空 seatable");
  assert.equal(hub.get(nodeTargetOf(nodeId, nHelp.uid!))!.seatable, undefined, "关开关 = 清标记");
  assert.ok(hub.get(nodeTargetOf(nodeId, nFoo.uid!)), "已入座的记录不删");
  // 真老节点 (hello 根本不带 seatable): 中枢不动标记, ack 不带 seatable
  await frame(helloOf(["helper"]));
  const ack5 = await frame({ type: "hello", seq: 1, node: { nodeId, label: "devnode", corps: "t" } });
  assert.equal("seatable" in ack5, false, "不带 seatable 的 hello: ack 也不带");
  assert.equal(hub.get(nodeTargetOf(nodeId, nHelp.uid!))!.seatable, true, "不带 seatable 不清标记");
  // 老中枢 (不接 preregister): ack 不带 seatable, 节点 applySeatable 什么都不做
  const old = createNodeAttach({ cfg: () => cfg, log });
  const oldAck = ((await call(old.routes["POST /node/frame"]!, { nodeId, connId: "c1", frame: helloOf(true) })).body.frames as Record<string, unknown>[])[0]!;
  assert.equal(oldAck.type, "ack");
  assert.equal("seatable" in oldAck, false);
  assert.deepEqual(ns.applySeatable(oldAck.seatable), []);
  ok("白名单收窄清标记 (已入座不删) · 关开关报空表清标记 · 老节点不带不动 · 老中枢照旧");

  // 墓碑: 删掉的远端 uid 别的节点认领不了 (认领了能读到原成员离座前的账本), 原节点认回照常
  const tombs = new Map<string, string>();
  const ht = createHubSeat({ wizards: hub, roomState, log, now: () => 1000, write: (r, ops) => { rooms.get(r)!.push(...ops); }, systemSay: () => {}, operatorsOf: () => [],
    leaveRooms: () => 0, tombs: { add: (u, n) => { tombs.set(u, n); }, nodeOf: (u) => tombs.get(u) } });
  const d = ht.decline({ uid: nHelp.uid!, why: "retired", reason: "t" }, { nodeId, label: "devnode" });
  assert.ok(d.ok && d.dropped, JSON.stringify(d));
  assert.equal(tombs.get(nHelp.uid!), nodeId, "删记录先立墓碑");
  const other = { nodeId: "nffffffffffffffff", label: "other", owner: "wecom:alice" };
  assert.deepEqual(ht.preregister([{ uid: nHelp.uid!, name: "helper" }], [], other), [], "别的节点预登记墓碑 uid: 跳过");
  const sr = ht.seat({ uid: nHelp.uid!, name: "helper", room: "chat:wrG", description: "", avoid: [] }, other);
  assert.deepEqual([sr.ok, !sr.ok && sr.code], [false, "uid-taken"], "别的节点 corps seat 墓碑 uid: uid-taken");
  assert.equal(hub.byUid(nHelp.uid!), undefined);
  assert.deepEqual(ht.preregister([{ uid: nHelp.uid!, name: "helper" }], [], { nodeId, label: "devnode", owner: "wecom:alice" }).map((x) => x.uid), [nHelp.uid], "原节点认回自己的 uid 照常");
  ok("墓碑: 别的节点认领不了删掉的远端 uid, 原节点认回照常");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("node-seatable: all passed");
