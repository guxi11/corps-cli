// 远端入座步骤 8 (撤销): 中枢 `POST /node/revoke` 与节点 detach 帧走同一个清理 —— 该节点每个远端成员按成员结束离座
// (leaveOps: 名下 duty 落 canceled 叫醒提问者, 人问的转 host), 删名册远端记录, 清忙闲快照; 重复撤销空操作;
// 别的节点 / 本地成员不受影响。
// 运行: npx tsx tests/node-revoke.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { EMPTY_NODES, nodeIdOf, registerNode, serializeNodes, type NodeTable } from "../src/shared/node-registry.js";
import { applyOp, dutiesHeldBy, openDuties, whoKey, type RoomOp, type RoomState } from "../src/shared/room.js";
import { createLeaveRooms } from "../src/daemon/room-leave.js";
import { createNodeAttach, nodesFileOf } from "../src/daemon/node-attach.js";
import { createHubSeat } from "../src/daemon/node-seat.js";
import { loadWizardStore } from "../src/daemon/wizard.js";
import { H, room, say, W } from "./room-fixture.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });

type Res = { status: number; body: Record<string, unknown> };
const call = async (h: (...a: never[]) => unknown, body?: unknown): Promise<Res> => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {}, socket: {} }) as unknown as IncomingMessage;
  let status = 0;
  let text = "";
  const res = { statusCode: 0, setHeader: () => undefined, end: (s: string) => { status = res.statusCode; text = s; } } as unknown as ServerResponse & { statusCode: number };
  await (h as unknown as (rq: IncomingMessage, rs: ServerResponse, u: URL) => Promise<void>)(req, res, new URL("http://corps/x"));
  return { status, body: JSON.parse(text) as Record<string, unknown> };
};

const dir = mkdtempSync(join(tmpdir(), "corps-node-revoke-"));
try {
  const hubDir = join(dir, "hub");
  mkdirSync(hubDir, { recursive: true });
  const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: hubDir } });
  const pk = () => generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const [pk1, pk2] = [pk(), pk()];
  const r1 = registerNode(EMPTY_NODES, { pubkey: pk1, owner: "wecom:alice", label: "n-one" }, 1);
  assert.ok(r1.ok);
  const r2 = registerNode(r1.table as NodeTable, { pubkey: pk2, owner: "wecom:alice", label: "n-two" }, 1);
  assert.ok(r2.ok);
  writeFileSync(nodesFileOf(cfg), serializeNodes(r2.table as NodeTable));
  const [n1, n2] = [nodeIdOf(pk1), nodeIdOf(pk2)];

  // 名册: 本地 lead + 节点 1 的 far (远端) + 节点 2 的 other (远端)
  const hub = loadWizardStore(join(hubDir, "wizards.json"));
  const lead = hub.upsert("chat:wrG#lead", { name: "lead" });
  const far = hub.upsert(`node:${n1}/w0000000000f1`, { uid: "w0000000000f1", name: "far", node: n1, kind: "worker" });
  const other = hub.upsert(`node:${n2}/w0000000000f2`, { uid: "w0000000000f2", name: "other", node: n2, kind: "worker" });
  const [L, F, O, A] = [W(lead.uid!), W(far.uid!), W(other.uid!), H("alice")];

  // 两间 room: far 在两间都坐着 (role remote 不影响离座语义), other 只在 G
  const G = room("chat:wrG", [L, A, F, O]);
  const D = room("dm:x", [L, F]);
  const states = new Map<string, RoomState>([[G.id, G], [D.id, D]]);
  const dLeadToFar = say(G, { author: L, kind: "ask", to: [F], text: "lead 派给 far" });
  const dHumanToFar = say(G, { author: A, origin: "inbound", to: [F], text: "人点名 far" });
  const dFarToLead = say(G, { author: F, kind: "ask", to: [L], text: "far 派给 lead" });
  const dLeadToFarDm = say(D, { author: L, kind: "ask", to: [F], text: "dm 里的活" });
  const dLeadToOther = say(G, { author: L, kind: "ask", to: [O], text: "lead 派给 other" });

  // 与 index.ts 同一个 leaveRooms (daemon/room-leave.ts); failOnce 里的 room 下一次写抛错 (模拟 ENOSPC / EIO)
  const failOnce = new Set<string>();
  const write = (id: string, ops: readonly RoomOp[]) => {
    if (failOnce.delete(id)) throw new Error("ENOSPC: no space left on device");
    ops.forEach((o) => applyOp(states.get(id)!, o));
  };
  const leaveRooms = createLeaveRooms({ uidOf: (t) => hub.get(t)?.uid, roomIds: () => [...states.keys()], roomState: (id) => states.get(id), write, log, now: () => 9_000 });
  const hs = createHubSeat({ wizards: hub, roomState: (id) => states.get(id), log, write, systemSay: () => undefined, operatorsOf: () => [], leaveRooms });
  const busyBoard = new Map<string, unknown>([[n1, { at: 1 }], [n2, { at: 1 }]]);
  const na = createNodeAttach({ cfg: () => cfg, log, revoked: (id) => { busyBoard.delete(id); hs.revoke(id); } });
  const rows = () => [...states.values()].reduce((n, s) => n + s.msgs.length, 0);
  const sysRows = (s: RoomState, re: string) => s.msgs.filter((m) => m.re?.includes(re) && m.author.kind === "daemon");

  // ① revoke 节点 1 → far 离座, 每条 duty 一行 (wizard 问的 canceled 叫醒提问者; 人问的按成员结束转 host)
  const rv = await call(na.routes["POST /node/revoke"]!, { node: "n-one" });
  assert.equal(rv.status, 200);
  assert.equal(rv.body.already, false);
  assert.ok(!G.members.has(whoKey(F)) && !D.members.has(whoKey(F)), "far 两间 room 都离座");
  for (const [s, d] of [[G, dLeadToFar], [D, dLeadToFarDm]] as const) {
    const got = sysRows(s, d.id);
    assert.equal(got.length, 1, "每条 duty 只一行");
    assert.deepEqual({ status: got[0]!.status, wake: got[0]!.wake, sys: got[0]!.sys }, { status: "canceled", wake: [L.id], sys: "left" }, "canceled 给提问人, 叫醒它");
  }
  const handoff = sysRows(G, dHumanToFar.id);
  assert.equal(handoff.length, 1);
  assert.equal(handoff[0]!.sys, "left-handoff", "人问的转给 host (成员结束的现有语义)");
  assert.ok(dutiesHeldBy(G, L).some((d) => d.msg === dHumanToFar.id));
  assert.ok(openDuties(G).some((d) => d.msg === dFarToLead.id), "它作为提问方派出的件照成员结束语义不动 (lead 照常答)");
  assert.equal(hub.get(far.target), undefined, "名册里的远端记录删了");
  assert.equal(busyBoard.has(n1), false, "忙闲快照清掉");
  // 别的节点 / 本地成员不受影响
  assert.ok(G.members.has(whoKey(O)) && G.members.has(whoKey(L)) && hub.get(other.target) && busyBoard.has(n2));
  assert.ok(openDuties(G).some((d) => d.msg === dLeadToOther.id), "other 的 duty 还开着");
  ok("revoke: 离座 · 每条 duty 一行 canceled 叫醒提问人 (人问的转 host) · 删远端记录 · 清忙闲; 别的节点 / 本地成员不动");

  // ② 第二次 revoke: 空操作 (不再落行)
  const before = rows();
  const again = await call(na.routes["POST /node/revoke"]!, { node: n1 });
  assert.equal(again.status, 200);
  assert.equal(again.body.already, true);
  assert.equal(rows(), before, "重复 revoke 不再落行");
  ok("重复 revoke 幂等");

  // ③ 节点 2 经链路 detach 帧 → 同一清理; 之后它的帧 403
  const det = await call(na.routes["POST /node/frame"]!, { nodeId: n2, connId: "c2", frame: { type: "detach", seq: 5 } });
  assert.equal(det.status, 200);
  assert.deepEqual(det.body.close, { code: 1000, reason: "detached" });
  assert.ok(!G.members.has(whoKey(O)), "other 离座");
  const c = sysRows(G, dLeadToOther.id);
  assert.equal(c.length, 1);
  assert.deepEqual({ status: c[0]!.status, wake: c[0]!.wake }, { status: "canceled", wake: [L.id] });
  assert.equal(hub.get(other.target), undefined);
  assert.equal(busyBoard.size, 0);
  assert.ok(G.members.has(whoKey(L)) && hub.get(lead.target), "本地成员不动");
  const n = rows();
  const post = await call(na.routes["POST /node/frame"]!, { nodeId: n2, connId: "c2", frame: { type: "detach", seq: 6 } });
  assert.equal(post.status, 403, "已撤销的节点再发 detach 被拒");
  assert.equal(rows(), n);
  ok("detach 帧: 同结果; 之后的帧 403 不落行");

  // ④ 撤销半途失败: 一个 room 写不进去 → 记录留着、那间 room 里还坐着; 第二次 revoke 补完 (评审 I1)
  {
    const pk3 = pk();
    const r3 = registerNode(na.nodes().length ? { version: 1, nodes: [...na.nodes()] } as NodeTable : EMPTY_NODES, { pubkey: pk3, owner: "wecom:alice", label: "n-three" }, 1);
    assert.ok(r3.ok);
    writeFileSync(nodesFileOf(cfg), serializeNodes(r3.table as NodeTable));
    const n3 = nodeIdOf(pk3);
    const x = hub.upsert(`node:${n3}/w0000000000f3`, { uid: "w0000000000f3", name: "xx", node: n3, kind: "worker" });
    const X = W(x.uid!);
    const G3 = room("chat:wrG3", [L, X]);
    const D3 = room("dm:y", [L, X]);
    states.set(G3.id, G3); states.set(D3.id, D3);
    const dG = say(G3, { author: L, kind: "ask", to: [X], text: "G3 的活" });
    const dD = say(D3, { author: L, kind: "ask", to: [X], text: "D3 的活" });
    const boardless = createNodeAttach({ cfg: () => cfg, log, revoked: (id) => { hs.revoke(id); } });
    failOnce.add(D3.id);
    const first = await call(boardless.routes["POST /node/revoke"]!, { node: n3 });
    assert.equal(first.status, 200);
    assert.ok(!G3.members.has(whoKey(X)) && sysRows(G3, dG.id).length === 1, "写得进的 room 照常离座 + canceled");
    assert.ok(D3.members.has(whoKey(X)) && openDuties(D3).some((d) => d.msg === dD.id), "写失败的 room: 还坐着, duty 还开着");
    assert.ok(hub.get(x.target), "有残留 → 远端记录留着");
    const n = rows();
    const second = await call(boardless.routes["POST /node/revoke"]!, { node: n3 });
    assert.equal(second.body.already, true);
    assert.ok(!D3.members.has(whoKey(X)) && sysRows(D3, dD.id).length === 1, "第二次 revoke 补完 D3");
    assert.equal(sysRows(G3, dG.id).length, 1, "已退的 G3 不再落行");
    assert.equal(rows(), n + 1, "只多了 D3 的一行 canceled");
    assert.equal(hub.get(x.target), undefined, "补完才删记录");
    states.delete(G3.id); states.delete(D3.id);
  }
  ok("半途失败: 记录保留 → 第二次 revoke 补完, 已退的 room 不重复落行");

  // ⑤ 启动对账: hubSeat 就位前收到的 revoke (只清了快照) —— reconcile 对已撤销节点补 revoke; 没撤销的 / 没残留的不动 (评审 nit)
  {
    const pk4 = pk();
    const r4 = registerNode({ version: 1, nodes: [...na.nodes()] } as NodeTable, { pubkey: pk4, owner: "wecom:alice", label: "n-four" }, 1);
    assert.ok(r4.ok);
    writeFileSync(nodesFileOf(cfg), serializeNodes(r4.table as NodeTable));
    const n4 = nodeIdOf(pk4);
    const y = hub.upsert(`node:${n4}/w0000000000f4`, { uid: "w0000000000f4", name: "yy", node: n4, kind: "worker" });
    const Y = W(y.uid!);
    const G4 = room("chat:wrG4", [L, Y]);
    states.set(G4.id, G4);
    const dY = say(G4, { author: L, kind: "ask", to: [Y], text: "G4 的活" });
    const early = createNodeAttach({ cfg: () => cfg, log }); // 没接 revoked = hubSeat 还没就位
    assert.equal((await call(early.routes["POST /node/revoke"]!, { node: n4 })).status, 200);
    assert.ok(hub.get(y.target) && G4.members.has(whoKey(Y)), "只改了登记表, 远端记录和座位都还在");
    const live = hub.upsert(`node:nLive0000000001/w0000000000f5`, { uid: "w0000000000f5", name: "zz", node: "nLive0000000001", kind: "worker" });
    assert.equal(hs.reconcile([...early.nodes(), { nodeId: "nLive0000000001" }]), 1, "补上 1 个");
    assert.ok(!G4.members.has(whoKey(Y)) && sysRows(G4, dY.id)[0]?.status === "canceled" && hub.get(y.target) === undefined);
    assert.ok(hub.get(live.target), "没撤销的节点不动");
    const n = rows();
    assert.equal(hs.reconcile(early.nodes()), 0, "再对账一遍 = 空操作");
    assert.equal(rows(), n);
  }
  ok("启动对账: 已撤销节点的残留补完; 没撤销的不动; 幂等");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("node-revoke: all passed");
