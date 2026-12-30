// 取消沿 `for` 血缘级联 (duty 评审 P0-①): cascadeTargets 纯函数 + hub.cancelDescendants 落账 (跨 room / 不叫醒提问方 / 已关与成环不重复)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { cascadeTargets } from "../src/shared/room-cascade.js";
import { DAEMON, openDuties, SYS_PARENT_CANCELED, type RoomOp, type RoomState, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const [A, B, C, D] = [uid(1), uid(2), uid(3), uid(4)];
const W = (id: string): Who => ({ kind: "wizard", id });
const wiz: Record<string, { target: string; name: string }> = {
  [A]: { target: "chat:wrA", name: "a" }, [B]: { target: "chat:wrB", name: "b" },
  [C]: { target: "chat:wrC", name: "c" }, [D]: { target: "chat:wrD", name: "d" },
};
let t = 10_000;
const mirrored: string[] = [];
const store = openRoomStore(mkdtempSync(join(tmpdir(), "cascade-")));
const hub = createRoomHub({
  store, now: () => t,
  wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r,
  mirror: async (row) => { mirrored.push(row.id); return true; }, idle: async () => true, interrupt: async () => {}, paste: async () => "ok",
});
const mk = (room: string, members: Who[]) => hub.write(room, [
  { op: "open", at: t, room, kind: "adhoc", by: members[0]! },
  ...members.map((w, i) => ({ op: "join", at: t, room, who: w, ord: i + 1, via: "founder", by: members[0]! } as RoomOp)),
]);
const R1 = "adhoc:0000d001", R2 = "adhoc:0000d002", R3 = "adhoc:0000d003";
mk(R1, [W(A), W(B)]); mk(R2, [W(B), W(C)]); mk(R3, [W(C), W(D)]);
const tick = () => { t += 1000; };
let n = 0; // 正文各不相同: 同作者同正文 10 分钟内会被 judge 去重成同一行
const ask = (room: string, from: string, to: string, forId?: string): string => {
  tick();
  const v = hub.append(room, { author: W(from), kind: "task", origin: "tool", to: [W(to)], text: "活 " + (++n), ...(forId ? { for: forId } : {}) });
  assert.ok(v.ok, v.ok ? "" : v.reason);
  return v.ok ? v.row.id : "";
};
const stateOf = (room: string): RoomState => store.get(room)!;
const openMsgs = (room: string): string[] => openDuties(stateOf(room)).map((d) => d.msg);

// A →(R1) B: P;  B →(R2) C: X (for P);  C →(R3) D: Y (for X);  B →(R2) C: X2 (for P, 已 done 后被关)
const P = ask(R1, A, B);
const X = ask(R2, B, C, P);
const Y = ask(R3, C, D, X);
const X2 = ask(R2, B, C, P);
// X2 先被 C 做完 (done 关账): 已关的子件不该再被取消
tick();
{ const v = hub.append(R2, { author: W(C), kind: "reply", origin: "tool", re: [X2], status: "done", statusGiven: true, text: "完成" }); assert.ok(v.ok, v.ok ? "" : v.reason); }

// 纯函数: 深度 / 跨 room / 已关不收
{
  const all = [R1, R2, R3].map(stateOf);
  const ts = cascadeTargets(all, [P]);
  assert.deepEqual(ts.map((x) => [x.msg, x.depth, x.parent, x.room]), [[X, 1, P, R2], [Y, 2, X, R3]], "X2 已关不收, 孙辈 Y 带出");
  assert.deepEqual(ts[0]!.holders, [W(C)]);
  assert.deepEqual(cascadeTargets(all, [P], 1).map((x) => x.msg), [X], "maxDepth=1 只到直接子件");
  assert.deepEqual(cascadeTargets(all, [Y]), [], "叶子没有子件");
  assert.deepEqual(cascadeTargets(all, [P, P]).map((x) => x.msg), [X, Y], "重复根不重复收");
}

// hub: A 撤回 P → 级联 X、Y; 各落 daemon canceled 行 (sys=parent-canceled), 叫醒各自处理人, 不叫醒 asker
{
  tick();
  const v = hub.append(R1, { author: W(A), kind: "reply", origin: "tool", re: [P], status: "canceled", statusGiven: true, text: "不要了" });
  assert.ok(v.ok);
  const r = hub.cancelDescendants([P], W(A), ".a", "不要了");
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.canceled.map((c) => [c.msg, c.depth]), [[X, 1], [Y, 2]]);
  assert.deepEqual(openMsgs(R2), [], "X / X2 都不再开着");
  assert.deepEqual(openMsgs(R3), [], "Y 关了");
  const rowX = stateOf(R2).msgs.filter((m) => m.sys === SYS_PARENT_CANCELED)[0]!;
  assert.equal(rowX.author.kind, "daemon");
  assert.equal(rowX.status, "canceled");
  assert.deepEqual(rowX.re, [X]);
  assert.deepEqual(rowX.wake, [C], "只叫醒被取消的处理人 C, 不叫醒 asker B");
  const rowY = stateOf(R3).msgs.filter((m) => m.sys === SYS_PARENT_CANCELED)[0]!;
  assert.deepEqual(rowY.wake, [D], "Y 的处理人 D 被叫醒, 不叫醒 asker C");
  assert.ok(rowY.closes?.length, "行上落了 closes");
  // 幂等: 再来一次没有可取消的了
  assert.deepEqual(hub.cancelDescendants([P], W(A), ".a").canceled, []);
}

// 处理人自己 canceled 自己的 duty: 级联的子件不叫醒它自己 (它是写 canceled 的人)
{
  const P2 = ask(R1, A, B);
  const X3 = ask(R2, B, C, P2);
  tick(); assert.ok(hub.append(R1, { author: W(B), kind: "reply", origin: "tool", re: [P2], status: "canceled", statusGiven: true, text: "做不了" }).ok);
  const r = hub.cancelDescendants([P2], W(B), ".b");
  assert.deepEqual(r.canceled.map((c) => c.msg), [X3]);
  assert.deepEqual(r.canceled[0]!.woke, [C]);
}

// 已关的中间节点只穿过: X4 被 C canceled 后 (带着孙辈 Y4 没关), 上游 P3 取消仍能带出 Y4
{
  const P3 = ask(R1, A, B);
  const X4 = ask(R2, B, C, P3);
  const Y4 = ask(R3, C, D, X4);
  tick(); assert.ok(hub.append(R2, { author: W(C), kind: "reply", origin: "tool", re: [X4], status: "canceled", statusGiven: true, text: "我不做" }).ok);
  assert.deepEqual(openMsgs(R3), [Y4]);
  tick(); assert.ok(hub.append(R1, { author: W(A), kind: "reply", origin: "tool", re: [P3], status: "canceled", statusGiven: true, text: "撤" }).ok); // 真实路径: 先落上游的关账行, 再级联
  const r = hub.cancelDescendants([P3], W(A), ".a");
  assert.deepEqual(r.canceled.map((c) => c.msg), [Y4], "X4 已关不重复取消, 孙辈 Y4 仍被收");
}

// 多槽位 duty: 一条 msg 点名 B、C 两人 (两个槽位), B 只撤回自己的槽位 → C 还在干, C 派出去的子件不能被连坐
{
  const R4 = "adhoc:0000d004";
  mk(R4, [W(A), W(B), W(C)]);
  tick();
  const vm = hub.append(R4, { author: W(A), kind: "task", origin: "tool", to: [W(B), W(C)], text: "多槽位活" });
  assert.ok(vm.ok); const M = vm.ok ? vm.row.id : "";
  const child = ask(R3, C, D, M); // C 为这条 duty 派给 D 的子件
  tick(); assert.ok(hub.append(R4, { author: W(B), kind: "reply", origin: "tool", re: [M], status: "canceled", statusGiven: true, text: "我这份不做" }).ok);
  assert.deepEqual(openDuties(stateOf(R4)).map((d) => d.msg), [M], "C 的槽位还开着");
  const r1 = hub.cancelDescendants([M], W(B), ".b");
  assert.deepEqual(r1.canceled, [], "还有开着的槽位: 不级联");
  assert.deepEqual(openMsgs(R3).includes(child), true, "C 派的子件还活着");
  // C 也撤回 → 最后一个槽位关了, 这时才往下传
  tick(); assert.ok(hub.append(R4, { author: W(C), kind: "reply", origin: "tool", re: [M], status: "canceled", statusGiven: true, text: "我也不做" }).ok);
  const r2 = hub.cancelDescendants([M], W(C), ".c");
  assert.deepEqual(r2.canceled.map((c) => c.msg), [child], "槽位全关后才级联");
}

// 人名下的子件: 被级联关掉时那一行要镜像出去 (人才知道这条问话作废了); 纯 wizard 持账的不镜像
{
  const RH = "chat:wrH";
  const H: Who = { kind: "human", id: "feishu:ou_h" };
  hub.write(RH, [
    { op: "open", at: t, room: RH, kind: "wecom-group", by: DAEMON },
    { op: "join", at: t, room: RH, who: W(B), ord: 1, via: "founder", by: DAEMON } as RoomOp,
    { op: "join", at: t, room: RH, who: H, ord: 2, via: "founder", by: DAEMON } as RoomOp,
  ]);
  const P5 = ask(R1, A, B);
  tick();
  const vh = hub.append(RH, { author: W(B), kind: "task", origin: "tool", to: [H], text: "要你拍板", for: P5 });
  assert.ok(vh.ok, vh.ok ? "" : vh.reason);
  const HM = vh.ok ? vh.row.id : "";
  tick(); assert.ok(hub.append(R1, { author: W(B), kind: "reply", origin: "tool", re: [P5], status: "canceled", statusGiven: true, text: "撤" }).ok);
  mirrored.length = 0;
  const r = hub.cancelDescendants([P5], W(B), ".b");
  assert.deepEqual(r.canceled.map((c) => c.msg), [HM]);
  assert.deepEqual(r.canceled[0]!.woke, [], "人不被当 wizard 叫醒");
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(mirrored.length, 1, "人名下的子件被关: 这一行镜像出去");
  assert.equal(stateOf(RH).msgs.at(-1)!.sys, SYS_PARENT_CANCELED);
  // 对照: 纯 wizard 持账 (前面 X / Y) 的级联行不镜像 (adhoc 本就不镜像, 这里以 mirrors() 之外的 noMirror 路径另测见上)
}

// 防环: 手搓一个 for 成环的账 (账本是输入, 不信) 不死循环
{
  const s = (id: string, room: string, forId: string, holder: string): RoomState => {
    const st = openRoomStore(mkdtempSync(join(tmpdir(), "cascade-cyc-")));
    st.ensure(room, { at: 1, kind: "adhoc", by: W(A) });
    return st.append(room, [
      { op: "join", at: 2, room, who: W(holder), ord: 1, via: "founder", by: W(A) },
      { op: "msg", at: 3, room, id: id, seq: 1, author: W(A), ord: 0, speak: "member", kind: "task", text: "x", to: [W(holder)], for: forId, wake: [], origin: "tool" },
    ]);
  };
  const s1 = s("m1", "adhoc:0000e001", "m2", B), s2 = s("m2", "adhoc:0000e002", "m1", C);
  const ts = cascadeTargets([s1, s2], ["m1"]);
  assert.deepEqual(ts.map((x) => x.msg), ["m2"], "环上不重复收, 根自己不收");
}
console.log("room-cascade ok");
