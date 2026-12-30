// monitor 判断 detail 的读模型: 成员表不含 monitor / RoomFact 带 monitor / monitorRounds 收每轮输入+判决 (含空判决 why / 旧 activate / trigger)。
import assert from "node:assert/strict";
import { applyOp, DAEMON, type Who } from "../src/shared/room.js";
import { buildRoomFact, buildRoomFacts, monitorRounds } from "../src/shared/room-view.js";
import { H, room as mkRoom, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), M = W(uid(9)), H1 = H("u1");
const names = { nameOf: (w: Who) => w.kind === "wizard" ? "." + w.id : w.kind === "human" ? "人" + w.id : "corps", roomLabel: (r: string) => r };

const withMonitor = () => {
  const s = mkRoom("chat:wrG", [A, B]);
  applyOp(s, { op: "join", at: 2_000, room: s.id, who: M, ord: s.nextOrd, via: "invite", by: A, role: "monitor" });
  return s;
};

// ① 成员表不含 monitor; RoomFact 单独带 monitor (名字 / who)
{
  const s = withMonitor();
  const f = buildRoomFact(s, names);
  assert.deepEqual(f.members.map((m) => m.name).sort(), ["." + A.id, "." + B.id].sort(), "monitor 不列进 members");
  assert.equal(f.members.some((m) => m.who.id === M.id), false, "members 里没有 monitor");
  assert.deepEqual(f.monitor, { who: M, name: "." + M.id }, "monitor 单独放 RoomFact.monitor");
}

// ② perceive 判决 (含空判决 + why) → monitorRounds 每轮输入与判决
{
  const s = withMonitor();
  const h1 = say(s, { author: H1, kind: "say", origin: "inbound", text: "这句话谁来接" });
  assert.deepEqual(h1.wake, [M.id], "人话交给 monitor");
  assert.equal(h1.monitor, true);
  applyOp(s, { op: "perceive", at: 3_000, room: s.id, duty: h1.id, to: [B], asker: H1, by: M, why: "B 在管这块" });
  const h2 = say(s, { author: H1, kind: "say", origin: "inbound", text: "随口一句" });
  applyOp(s, { op: "perceive", at: 4_000, room: s.id, duty: h2.id, to: [], asker: H1, by: M, why: "不需要任何人回应" });
  const rs = monitorRounds(s, names);
  assert.equal(rs.length, 2, "两轮输入");
  assert.equal(rs[0]!.id, h1.id);
  assert.equal(rs[0]!.room, "chat:wrG");
  assert.equal(rs[0]!.roomLabel, "chat:wrG");
  assert.equal(rs[0]!.kind, "say");
  assert.equal(rs[0]!.text, "这句话谁来接");
  assert.deepEqual(rs[0]!.verdict && { to: rs[0]!.verdict.toNames, why: rs[0]!.verdict.why }, { to: ["." + B.id], why: "B 在管这块" });
  assert.equal(rs[1]!.id, h2.id);
  assert.deepEqual(rs[1]!.verdict && { to: rs[1]!.verdict.toNames, why: rs[1]!.verdict.why }, { to: [], why: "不需要任何人回应" }, "空判决连 why 一起出");
}

// ③ 未判 = verdict 缺省; daemon 兜底标记 byDaemon; trigger 行也是输入 (re 指回待判人话)
{
  const s = withMonitor();
  const h1 = say(s, { author: H1, kind: "say", origin: "inbound", text: "没人判这句" });
  const trig = say(s, { author: DAEMON, kind: "trigger", origin: "daemon", sys: "monitor-recheck", to: [M], re: [h1.id], text: "重判 " + h1.id });
  const rs = monitorRounds(s, names);
  assert.equal(rs.length, 2, "人话 + trigger 各一轮");
  assert.equal(rs[0]!.verdict, undefined, "还没判");
  assert.equal(rs[1]!.kind, "trigger");
  assert.equal(rs[1]!.sys, "monitor-recheck");
  assert.equal(rs[1]!.re, h1.id);
  applyOp(s, { op: "perceive", at: 5_000, room: s.id, duty: h1.id, to: [A], asker: H1, by: DAEMON, why: "兜底转 host" });
  const rs2 = monitorRounds(s, names);
  assert.equal(rs2[0]!.verdict && rs2[0]!.verdict.byDaemon, true, "daemon 代判标 byDaemon");
  assert.equal(rs2[1]!.verdict && rs2[1]!.verdict.why, "兜底转 host", "trigger 轮也看到同一判决");
}

// ④ 旧账本: activate trigger 行也算判决; 没有 monitor 的 room 没有 rounds
{
  const s = withMonitor();
  const h = say(s, { author: H1, kind: "say", origin: "inbound", text: "老账" });
  say(s, { author: M, kind: "trigger", sys: "activate", re: [h.id], to: [B], text: "因为 B 管这块" });
  const rs = monitorRounds(s, names);
  assert.equal(rs.length, 1);
  assert.deepEqual(rs[0]!.verdict && { to: rs[0]!.verdict.toNames, why: rs[0]!.verdict.why }, { to: ["." + B.id], why: "因为 B 管这块" });
  const plain = mkRoom("chat:wrG2", [A, B]);
  assert.deepEqual(monitorRounds(plain, names), [], "没有 monitor 没有判断记录");
}

// ⑤ 频道共享 monitor: 同频道有 monitor 的兄弟 room 让未 join 的 topic room 也带 monitor; 无频道隔离
{
  const CH = "chat:T1";
  const topic1 = withMonitor(); topic1.id = "topic:T1/p1";
  const topic2 = mkRoom("topic:T1/p2", [A, B]);
  const other = withMonitor(); other.id = "chat:wrOther";
  const chOf = (id: string) => id.startsWith("chat:T1") || id.startsWith("topic:T1") ? { channel: "T1", post: id.startsWith("topic:") ? "p" : "", host: { identity: "chat:T1", name: "corps" } } : undefined;
  const facts = buildRoomFacts([topic1, topic2, other], names, chOf);
  const f2 = facts.find((f) => f.id === "topic:T1/p2");
  assert.deepEqual(f2?.monitor, { who: M, name: "." + M.id }, "同频道 topic room 继承频道 monitor");
  assert.equal(facts.find((f) => f.id === "chat:wrOther")?.monitor?.who.id, M.id);
  assert.equal(buildRoomFacts([topic2], names, chOf)[0]!.monitor, undefined, "频道没有 monitor 时不凭空造");
}

console.log("monitor-detail ok");
