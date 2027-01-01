// 远端入座 (阶段 2 步骤 3): seat.req 纯判定 · 中枢 frame 处理 (名册记录 / join 行 / 幂等) · 节点就地改名与 node-seats.json ·
// 中枢不替远端成员起 pane 的判据 · 主人模型对远端成员的打断闸。
// 运行: npx tsx tests/node-seat.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import {
  dropUnseatedRemoteJoins, humansOfRoom, keepSeats, isNodeTarget, judgeSeat, mentionRoute, localSeatRefusal, nodeTargetOf, parseNodeSeats, parseNodeTarget, parseSeatReq, recordSeat, seatAdmission, type SeatReq,
} from "../src/shared/node-seat.js";
import { EMPTY_NODES, nodeIdOf, registerNode, serializeNodes } from "../src/shared/node-registry.js";
import { busyEntryOf, type BusyEntry } from "../src/shared/node-busy.js";
import { driveRefusal } from "../src/shared/owner-model.js";
import { DAEMON, foldRoom, roomHost, whoKey, type RoomOp } from "../src/shared/room.js";
import { createNodeAttach, nodesFileOf } from "../src/daemon/node-attach.js";
import { createHubSeat, createNodeSeat, nodeSeatsFileOf, pruneNodeSeats, readNodeSeats } from "../src/daemon/node-seat.js";
import { makeOwnerView } from "../src/daemon/owners.js";
import { coldStartVerdict, isStewardTarget } from "../src/daemon/steward.js";
import { loadWizardStore, pickName } from "../src/daemon/wizard.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const UID = "w0123456789ab";

// ── 纯核 ──────────────────────────────────────────────────────────────
{
  const t = nodeTargetOf("n1234", UID);
  assert.equal(t, `node:n1234/${UID}`);
  assert.ok(isNodeTarget(t) && !isNodeTarget("chat:wrX") && !isNodeTarget(undefined));
  assert.deepEqual(parseNodeTarget(t), { nodeId: "n1234", uid: UID });

  const p = parseSeatReq({ type: "seat.req", uid: UID, name: " foo ", room: "chat:wrG", description: "x".repeat(400), avoid: ["a", 1, ""], idem: "k1" });
  assert.ok(p.ok && p.req.name === "foo" && p.req.description.length === 300 && p.req.avoid.length === 1 && p.req.idem === "k1");
  const bad = parseSeatReq({ uid: "nope", name: "foo", room: "r" });
  assert.ok(!bad.ok && bad.code === "bad-request");
  const noName = parseSeatReq({ uid: UID, name: "!!!", room: "chat:wrG" });
  assert.ok(!noName.ok && noName.code === "name-invalid", "名字规整后为空 = name-invalid");

  const adm = (room: string, humans: string[], owner = "wecom:alice", operators: string[] = []) => seatAdmission({ room, owner, humans, operators });
  const aToB = adm("chat:wrB", ["bob", "carol"]);
  assert.ok(!aToB.ok && aToB.code === "room-refused" && /节点主人 \S*alice\S* 不在该 room/.test(aToB.reason), "A 的节点往 B 的群入座 → 拒, 原因写明主人不在: " + JSON.stringify(aToB));
  assert.ok(adm("chat:wrB", ["bob", "alice"]).ok, "主人在群里说过话 (人类成员) → 放行; 裸 userid 与 wecom:alice 归一比较");
  assert.ok(adm("chat:wrB", [], "wecom:alice", ["user:alice"]).ok, "主人是中枢运营者 → 放行");
  assert.ok(!adm("chat:wrB", [], "wecom:alice", ["user:boss"]).ok, "运营者是别人 → 拒");
  assert.ok(adm("feishu:thread:oc_c/om_r", ["feishu:ou_x"], "feishu:ou_x").ok, "飞书话题: 主人在话题 room 里");
  assert.ok(!adm("feishu:thread:oc_c/om_r", ["feishu:ou_y"], "feishu:ou_x").ok);
  assert.ok(adm("user:alice", []).ok && !adm("user:bob", ["alice", "bob"]).ok && !adm("user:bob", [], "wecom:alice", ["user:alice"]).ok, "单聊只能是主人自己的 (运营者也不例外)");
  for (const r of ["dm:wa|wb", "adhoc:abc"]) { const v = adm(r, ["alice"], "wecom:alice", ["user:alice"]); assert.ok(!v.ok && v.code === "room-refused", `${r} MVP 拒`); }
  // 人类成员口径 = 人类成员表 ∪ 账本里人写的行的作者
  {
    const ops: RoomOp[] = [
      { op: "join", at: 1, room: "chat:wrB", who: { kind: "human", id: "bob" }, ord: 1, via: "inbound", by: DAEMON },
      { op: "join", at: 1, room: "chat:wrB", who: { kind: "wizard", id: UID }, ord: 2, via: "founder", by: DAEMON },
      { op: "msg", at: 2, room: "chat:wrB", id: "x.1", seq: 1, author: { kind: "human", id: "alice" }, kind: "msg", text: "hi", origin: "inbound" } as RoomOp,
    ];
    assert.deepEqual(humansOfRoom(foldRoom("chat:wrB", ops)).sort(), ["alice", "bob"]);
  }

  const req: SeatReq = { uid: UID, name: "foo", room: "chat:wrG", description: "", avoid: ["foo-2"] };
  const base = { req, nodeId: "n1", existing: undefined, roomExists: true, isMember: false, admission: { ok: true as const }, hubNames: ["foo"], pick: (w: string, t: readonly string[]) => pickName(w, t) };
  assert.deepEqual(judgeSeat(base), { ok: true, fresh: true, name: "foo-3", renamed: true, join: true }, "撞中枢名 + 避开节点已有名");
  assert.equal((judgeSeat({ ...base, existing: { name: "foo" } }) as { code: string }).code, "uid-taken", "uid 是中枢本地成员");
  assert.equal((judgeSeat({ ...base, existing: { node: "n2", name: "x" } }) as { code: string }).code, "uid-taken", "uid 属于别的节点");
  assert.deepEqual(judgeSeat({ ...base, existing: { node: "n1", name: "foo-3" }, isMember: true }), { ok: true, fresh: false, name: "foo-3", renamed: true, join: false }, "幂等: 沿用名字, 已在 room 不再 join");
  assert.equal((judgeSeat({ ...base, roomExists: false }) as { code: string }).code, "room-unknown");

  assert.match(localSeatRefusal({ ordinal: 2, name: "x-2", uid: UID }, "x-2") ?? "", /分身/);
  assert.match(localSeatRefusal(undefined, "nope") ?? "", /没有/);
  assert.match(localSeatRefusal({ kind: "me", name: "me", uid: UID }, "me") ?? "", /不能入座/);
  assert.equal(localSeatRefusal({ name: "foo", uid: UID }, "foo"), undefined);

  const s1 = recordSeat({}, { uid: UID, hubId: "h1", name: "foo-3", room: "chat:a", at: 1 });
  const s2 = recordSeat(s1, { uid: UID, hubId: "h1", name: "foo-3", room: "chat:b", at: 2 });
  assert.deepEqual(s2[UID]!.rooms, ["chat:a", "chat:b"]);
  assert.deepEqual(recordSeat(s2, { uid: UID, hubId: "h2", name: "foo", room: "chat:c", at: 3 })[UID]!.rooms, ["chat:c"], "换中枢 = 旧座位作废");
  assert.deepEqual(parseNodeSeats({ version: 1, seats: { ...s2, bad: { hubId: "x" } } }), s2);
  const s3 = recordSeat(s2, { uid: "w00000000000e", hubId: "h2", name: "e", room: "chat:e", at: 4 });
  assert.deepEqual(Object.keys(keepSeats(s3, (h) => h !== "h1")), ["w00000000000e"], "detach h1: 只删 h1 的座位");
  assert.deepEqual(keepSeats(s3, () => false), {}, "新 nodeId / 没有链接配置: 全删");
  ok("纯核: 合成 target · seat.req 形状 · 准入 · 判定 · 节点本地检查 · 座位表");
}

// ── 评审 I1: 人在群里点名远端成员不拉它进 room、不开账 (落点退回聊天自己); 漏网的非入座 join 落盘前丢掉 ──
{
  const remote = { node: "n1", name: "foo-2", target: `node:n1/${UID}` };
  const local = { name: "bar", target: "chat:wrB#bar" };
  assert.deepEqual(mentionRoute(remote, remote.target, "chat:wrB"), { principal: "chat:wrB", routed: undefined, remote }, "点名远端 = 按没点名处理");
  assert.deepEqual(mentionRoute(local, local.target, "chat:wrB"), { principal: local.target, routed: local, remote: undefined }, "本地成员照旧");
  assert.deepEqual(mentionRoute(undefined, "chat:wrB", "chat:wrB"), { principal: "chat:wrB", routed: undefined, remote: undefined });
  const W = (id: string) => ({ kind: "wizard" as const, id });
  const ops: RoomOp[] = [
    { op: "join", at: 1, room: "chat:wrB", who: W(UID), ord: 2, via: "mention", by: { kind: "human", id: "zs" } },
    { op: "join", at: 1, room: "chat:wrB", who: W(UID), ord: 2, via: "invite", by: DAEMON, role: "remote" },
    { op: "join", at: 1, room: "chat:wrB", who: W("wlocal0000001"), ord: 3, via: "invite", by: DAEMON },
    { op: "join", at: 1, room: "chat:wrB", who: { kind: "human", id: "zs" }, ord: 4, via: "inbound", by: DAEMON },
  ];
  const kept = dropUnseatedRemoteJoins(ops, (u) => u === UID);
  assert.deepEqual(kept.map((o) => (o as { via: string }).via), ["invite", "invite", "inbound"], "只丢远端成员的非入座 join (mention / 普通 invite); 入座行、本地成员、人照旧");
  assert.equal((kept[0] as { role?: string }).role, "remote");
  ok("I1: 点名远端成员不算数 · 非入座 join 兜底丢弃");
}

// ── 评审 I2: 远端成员不当 host ───────────────────────────────────────────
{
  const room = "chat:wrH";
  const R = { kind: "wizard" as const, id: UID }, L = { kind: "wizard" as const, id: "w00000000aaaa" };
  const base: RoomOp[] = [
    { op: "open", at: 1, room, kind: "group", by: DAEMON },
    { op: "join", at: 2, room, who: { kind: "human", id: "zs" }, ord: 1, via: "inbound", by: DAEMON },
    { op: "join", at: 3, room, who: R, ord: 2, via: "invite", by: DAEMON, role: "remote" },
  ];
  assert.equal(roomHost(foldRoom(room, base)), undefined, "只有远端成员 + 人: 没有 host");
  const withLocal = [...base, { op: "join" as const, at: 4, room, who: L, ord: 3, via: "invite" as const, by: DAEMON }];
  assert.deepEqual(roomHost(foldRoom(room, withLocal)), L, "本地成员后入座 (ord 更大) 也是它当 host");
  const reseat = [...withLocal, { op: "join" as const, at: 5, room, who: R, ord: 2, via: "invite" as const, by: DAEMON, reseat: true as const }];
  assert.deepEqual(roomHost(foldRoom(room, reseat)), L, "不带 role 的重入座行不洗掉 remote");
  ok("I2: 远端成员 (role remote) 不当 host");
}

// ── 中枢 frame + 节点 seat 串起来 ────────────────────────────────────────
type Res = { status: number; body: Record<string, unknown> };
const call = async (h: (...a: never[]) => unknown, body?: unknown): Promise<Res> => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {}, socket: {} }) as unknown as IncomingMessage;
  let status = 0;
  let text = "";
  const res = { statusCode: 0, setHeader: () => undefined, end: (s: string) => { status = res.statusCode; text = s; } } as unknown as ServerResponse & { statusCode: number };
  await (h as unknown as (rq: IncomingMessage, rs: ServerResponse, u: URL) => Promise<void>)(req, res, new URL("http://corps/x"));
  return { status, body: JSON.parse(text) as Record<string, unknown> };
};

const dir = mkdtempSync(join(tmpdir(), "corps-node-seat-"));
try {
  const hubDir = join(dir, "hub");
  const nodeDir = join(dir, "node");
  const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: hubDir } });
  const pk = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const reg = registerNode(EMPTY_NODES, { pubkey: pk, owner: "wecom:alice", label: "devnode" }, 1);
  assert.ok(reg.ok);
  const nodeId = nodeIdOf(pk);
  // nodes.json 先落好 (createNodeAttach 读它)
  const nf = nodesFileOf(cfg);
  rmSync(nf, { force: true });
  await import("node:fs").then((fs) => fs.mkdirSync(hubDir, { recursive: true }));
  writeFileSync(nf, serializeNodes(reg.table));

  // 中枢: 本地成员 foo 和主人 alice 都在群 chat:wrG; 另有一个 room chat:wrOther 主人没进过
  const hub = loadWizardStore(join(hubDir, "wizards.json"));
  const hubFoo = hub.upsert("chat:wrG", { name: "foo", kind: "steward" });
  const rooms = new Map<string, RoomOp[]>([
    ["chat:wrG", [{ op: "join", at: 1, room: "chat:wrG", who: { kind: "wizard", id: hubFoo.uid! }, ord: 1, via: "founder", by: DAEMON },
      { op: "join", at: 1, room: "chat:wrG", who: { kind: "human", id: "alice" }, ord: 2, via: "inbound", by: DAEMON }]],
    ["chat:wrOther", []],
  ]);
  const said: Array<{ room: string; text: string }> = [];
  let operators: string[] = [];
  const roomState = (id: string) => (rooms.has(id) ? foldRoom(id, rooms.get(id)!) : undefined);
  const hs = createHubSeat({
    wizards: hub, roomState, log, now: () => 1000,
    write: (room, ops) => { rooms.get(room)!.push(...ops); },
    systemSay: (room, o) => { said.push({ room, ...o }); },
    operatorsOf: () => operators,
  });
  const na = createNodeAttach({ cfg: () => cfg, log, seat: hs.seat, seatsOf: (n) => hs.seatsOf(n, () => [...rooms.keys()]) });
  const frame = (f: Record<string, unknown>) => call(na.routes["POST /node/frame"]!, { nodeId, connId: "c1", frame: f });
  // busy 帧 (附录 A.7): 接了 busy 的中枢回 ack 带 re; 没接的 (老中枢) 回 unknown-type, 连接不断。
  {
    const got: string[] = [];
    const nb = createNodeAttach({ cfg: () => cfg, log, busy: (n, f) => { got.push(n); return { type: "ack", n: Object.keys(f.uids as object).length }; } });
    const r = await call(nb.routes["POST /node/frame"]!, { nodeId, connId: "c1", frame: { type: "busy", seq: 3, uids: { a: { busy: true } } } });
    assert.deepEqual((r.body.frames as unknown[])[0], { type: "ack", n: 1, re: 3 });
    assert.deepEqual(got, [nodeId], "nodeId 取登记过的链路, 不收帧里自报");
    const old = await frame({ type: "busy", seq: 4, uids: {} });
    assert.equal(((old.body.frames as Record<string, unknown>[])[0]!).code, "unknown-type");
    // 评审: 经 frameRoute, 帧里夹带别的节点 / 中枢本地 / 不认识的 uid 一律丢掉, ack.n 只数收下的 (index.ts 同一个 busyEntryOf)
    const board = new Map<string, BusyEntry>();
    const owner: Record<string, string> = { w00000000000a: nodeId, w00000000000b: "nOtherNode000001" };
    const nc = createNodeAttach({ cfg: () => cfg, log, busy: (n, f) => { const e = busyEntryOf(f, n, (u) => owner[u], 9); board.set(n, e); return { type: "ack", n: Object.keys(e.uids).length }; } });
    const mixed = await call(nc.routes["POST /node/frame"]!, { nodeId, connId: "c1", frame: { type: "busy", seq: 8, uids: { w00000000000a: { busy: false }, w00000000000b: { busy: false }, w00000000000c: { busy: false } } } });
    assert.deepEqual((mixed.body.frames as unknown[])[0], { type: "ack", n: 1, re: 8 }, "只收本节点的 1 个");
    assert.deepEqual(board.get(nodeId), { at: 9, uids: { w00000000000a: { busy: false, parked: false } } });
    assert.equal(board.has("nOtherNode000001"), false, "别的节点的 uid 不写进它的格子");
  }

  // 节点: 本地 foo (要入座的) + foo-2 (别的身份, 中枢挑名要避开) + 分身 bar-1
  const node = loadWizardStore(join(nodeDir, "wizards.json"));
  const nFoo = node.upsert("user:nodeuser#foo", { name: "foo", description: "本地 foo", tier: "standard" });
  node.upsert("user:nodeuser#foo2", { name: "foo-2" });
  node.upsert("user:nodeuser#bar", { name: "bar-1", ordinal: 1 });
  let linkState = "up";
  const link = {
    status: () => ({ state: linkState, hubId: na.hubId, label: "devnode" }),
    request: async (f: Record<string, unknown>) => {
      const r = await frame({ ...f, seq: 7 });
      return { ok: true as const, frame: (r.body.frames as Record<string, unknown>[])[0]! };
    },
  };
  const ns = createNodeSeat({ wizards: () => node, link, stateDir: () => nodeDir, log, now: () => 2000 });

  const r1 = await ns.seat("foo", "chat:wrG");
  assert.ok(r1.ok, JSON.stringify(r1));
  assert.equal(r1.ok && r1.name, "foo-3", "中枢 foo 已占 + 节点 foo-2 已占 → foo-3");
  assert.equal(r1.ok && r1.localName, "foo-3", "节点就地改名, 两侧一致");
  assert.equal(node.get("user:nodeuser#foo")!.name, "foo-3");
  assert.equal(node.get("user:nodeuser#foo")!.uid, nFoo.uid, "改名不换会话键 / uid");
  const remoteT = nodeTargetOf(nodeId, nFoo.uid!);
  const rec = hub.get(remoteT)!;
  assert.ok(rec, "中枢建了远端记录");
  assert.deepEqual({ uid: rec.uid, name: rec.name, node: rec.node, owner: rec.owner, kind: rec.kind, parent: rec.parent, tier: rec.tier, description: rec.description },
    { uid: nFoo.uid, name: "foo-3", node: nodeId, owner: "wecom:alice", kind: "worker", parent: undefined, tier: "standard", description: "本地 foo" });
  assert.equal(hub.byUid(nFoo.uid!)?.target, remoteT);
  const st = roomState("chat:wrG")!;
  const joinOp = rooms.get("chat:wrG")!.find((o) => o.op === "join" && o.who.id === nFoo.uid) as { by: unknown; via: string; role?: string } | undefined;
  assert.ok(st.members.has(whoKey({ kind: "wizard", id: nFoo.uid! })) && joinOp && JSON.stringify(joinOp.by) === JSON.stringify(DAEMON), "账本有 join 行, 作者 corps");
  assert.equal(joinOp!.role, "remote", "入座行带 role remote (I2)");
  assert.equal(st.members.get(whoKey({ kind: "wizard", id: nFoo.uid! }))!.role, "remote");
  assert.match(said[0]?.text ?? "", /foo-3 远端入座 @devnode \(主人 wecom:alice\)/);
  const seats = readNodeSeats(nodeDir);
  assert.deepEqual(seats[nFoo.uid!], { hubId: na.hubId, name: "foo-3", rooms: ["chat:wrG"], at: 2000 }, "节点记下 {room, hubId}");
  assert.equal(statSync(nodeSeatsFileOf(nodeDir)).mode & 0o777, 0o600);
  ok("入座: 中枢定名 foo-3 (撞名 + avoid) · 远端记录 owner 取登记表 · join 行 · 节点改名 + 座位表");
  // 评审 I2: 座位表修剪 (detach / 新 nodeId 再 attach 调): 没有要删的不写盘; 删的是那个中枢的
  {
    const before = statSync(nodeSeatsFileOf(nodeDir)).mtimeMs;
    assert.equal(pruneNodeSeats(nodeDir, (h) => h === na.hubId), 0, "都是当前中枢的: 不删");
    assert.equal(statSync(nodeSeatsFileOf(nodeDir)).mtimeMs, before, "没变化不写盘");
  }

  // 幂等: 同 uid 同 room 再入座 = 同一结果, 不再写 join / 系统行
  const opsBefore = rooms.get("chat:wrG")!.length;
  const r2 = await ns.seat("foo-3", "chat:wrG");
  assert.ok(r2.ok && r2.name === "foo-3" && !r2.renamed, JSON.stringify(r2));
  assert.equal(rooms.get("chat:wrG")!.length, opsBefore, "幂等不多写行");
  assert.equal(said.length, 1);
  assert.equal(hub.all().filter((w) => w.node).length, 1, "不出第二条远端记录");
  ok("幂等: 同 uid 同 room 再入座回同一结果");

  // hello ack 带中枢视角的已入座
  const hello = await frame({ type: "hello", seq: 1, node: { nodeId, label: "devnode", corps: "t" } });
  assert.deepEqual((hello.body.frames as Array<{ seats: unknown }>)[0]!.seats, [{ uid: nFoo.uid, name: "foo-3", rooms: ["chat:wrG"] }]);

  // 拒绝: 分身 / 链路不通 / room 不存在 / 未放行 / uid 已是中枢本地成员
  const inst = await ns.seat("bar-1", "chat:wrG");
  assert.ok(!inst.ok && inst.code === "not-seatable" && /分身/.test(inst.reason), "分身入座被拒");
  linkState = "backoff";
  const down = await ns.seat("foo-2", "chat:wrG");
  assert.ok(!down.ok && down.code === "link-down" && /没连上中枢/.test(down.reason), "链路不通时报错说明");
  linkState = "up";
  const unk = await ns.seat("foo-2", "chat:wrNope");
  assert.ok(!unk.ok && unk.code === "room-unknown");
  const refused = await ns.seat("foo-2", "chat:wrOther");
  assert.ok(!refused.ok && refused.code === "room-refused" && /不在该 room/.test(refused.reason), "主人没进过的群 → 拒 (allowFrom 里有他也不算): " + JSON.stringify(refused));
  rooms.get("chat:wrOther")!.push({ op: "msg", at: 3, room: "chat:wrOther", id: "o.1", seq: 1, author: { kind: "human", id: "alice" }, kind: "msg", text: "我来了", origin: "inbound" } as RoomOp);
  const afterSpoke = await ns.seat("foo-2", "chat:wrOther");
  assert.ok(afterSpoke.ok, "主人在群里说过话后放行: " + JSON.stringify(afterSpoke));
  rooms.set("chat:wrOps", []);
  operators = ["user:alice"];
  const asOp = await ns.seat("foo-3", "chat:wrOps");
  assert.ok(asOp.ok, "主人是中枢运营者 → 放行: " + JSON.stringify(asOp));
  operators = [];
  const taken = await frame({ type: "seat.req", seq: 9, uid: hubFoo.uid, name: "x", room: "chat:wrG" });
  assert.equal((taken.body.frames as Array<{ code: string }>)[0]!.code, "uid-taken");
  const badReq = await frame({ type: "seat.req", seq: 10, uid: "bad", name: "x", room: "chat:wrG" });
  assert.ok((badReq.body.frames as Array<{ type: string; ok: boolean; re: number }>)[0]!.type === "seat.res" && (badReq.body.frames as Array<{ re: number }>)[0]!.re === 10);
  assert.equal(node.get("user:nodeuser#foo2")!.name, "foo-2", "失败的入座不动本地名字");
  ok("拒绝: 分身 · 链路不通 · room 不存在 · 主人不在该 room (说过话后 / 运营者放行) · uid 撞中枢本地成员 · 坏请求");

  // 中枢不替它起 pane / 不当领主 / 打断走主人闸
  assert.equal(coldStartVerdict({ rec, spoke: false, hasBinding: false, spawning: false }), "declined", "冷启动判据: 远端成员 declined");
  assert.equal(isStewardTarget(cfg, hub, remoteT), false, "合成 target 不被当成某群的默认会话 / 领主");
  const bob = hub.upsert("chat:wrG#bob", { name: "bob", owner: "wecom:bob" });
  const ali = hub.upsert("chat:wrG#ali", { name: "ali", owner: "wecom:alice" });
  const ov = makeOwnerView({ ...cfg, owners: { enforce: "on" } }, () => hub);
  const drive = (self: string) => driveRefusal({ enforced: ov.enforced(), self, target: remoteT, selfOwner: ov.ownerOf(self), targetOwner: ov.ownerOf(remoteT), upstream: ov.isUpstreamOf(self, remoteT), targetName: ov.nameOf(remoteT) });
  assert.ok(drive(bob.target).length > 0, "别的主人的成员打断远端成员 → 拒");
  assert.equal(drive(ali.target), "", "同主人放行");
  ok("远端成员: 冷启动 declined · 非领主 · 主人闸对它生效");

  // 一跳、不传递信任 (§8.8): 本部署作为节点拿到的副本 room, 中枢侧在 upsert 之前就拒 —— 不留半截远端记录、不写 join。
  {
    const replicaRooms = new Set(["chat:wrG"]);
    const hs2 = createHubSeat({ wizards: hub, roomState, log, now: () => 3000, write: (room, ops) => { rooms.get(room)!.push(...ops); },
      systemSay: (room, o) => { said.push({ room, ...o }); }, operatorsOf: () => ["wecom:alice"], isReplica: (r) => replicaRooms.has(r) });
    const uid2 = "w0123456789ab";
    const before = [rooms.get("chat:wrG")!.length, hub.all().length, said.length];
    const v = hs2.seat({ uid: uid2, name: "down", room: "chat:wrG", description: "", avoid: [] }, { nodeId: "nddddddddddddddd1", label: "down", owner: "wecom:alice" });
    assert.ok(!v.ok && v.code === "room-refused" && /只读副本, 不能再转给下游入座/.test(v.reason ?? ""), JSON.stringify(v));
    assert.equal(hub.byUid(uid2), undefined, "没 upsert 远端记录");
    assert.deepEqual([rooms.get("chat:wrG")!.length, hub.all().length, said.length], before, "账本 / 名册 / 系统行都没动");
    const seatedIn = (ids: () => string[]) => hs2.seatsOf(nodeId, ids).flatMap((x) => x.rooms);
    assert.ok(seatedIn(() => [...rooms.keys()]).includes("chat:wrG"));
    assert.ok(!seatedIn(() => [...rooms.keys()].filter((r) => !replicaRooms.has(r))).includes("chat:wrG"), "seatsOf 按 localRoomIds (副本排除)");
  }
  ok("一跳: 副本 room 在 upsert 之前 room-refused, 不留半截记录; seatsOf 不数副本");

  JSON.parse(readFileSync(join(hubDir, "wizards.json"), "utf8"));
  // 评审 I2: detach 后座位表删掉该中枢的座位 (节点重新 attach 拿到新 nodeId 时中枢不认旧座位)
  assert.ok(Object.keys(readNodeSeats(nodeDir)).length > 0);
  assert.ok(pruneNodeSeats(nodeDir, (h) => h !== na.hubId) > 0, "删掉了这个中枢的座位");
  assert.deepEqual(readNodeSeats(nodeDir), {});
  assert.equal(statSync(nodeSeatsFileOf(nodeDir)).mode & 0o777, 0o600, "写回仍是 0600");
  ok("座位表修剪: 只删指定中枢的, 没变化不写盘");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("node-seat: all passed");
