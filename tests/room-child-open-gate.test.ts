// 父 duty 的子件未关时不能 done: `room-hub.append` 把跨 room 的 `buildOpenChildren` 注入 `judge` 的 `openChildren`。
// 同 room 子件 / 跨 room 子件拦 done 409; 子件关掉后放行; 孤儿 (处理人已不在册 / 已离开) 不拦; canceled 放行。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { buildOpenChildren } from "../src/shared/room-overdue.js";
import { applyOp, foldRoom, judge, type RoomOp, type RoomState, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const A = uid(1), B = uid(2), C = uid(3);
const WA: Who = { kind: "wizard", id: A }, WB: Who = { kind: "wizard", id: B }, WC: Who = { kind: "wizard", id: C };
const wiz: Record<string, { target: string; name: string }> = {
  [A]: { target: "chat:wrA", name: "a" },
  [B]: { target: "chat:wrB", name: "b" },
  [C]: { target: "chat:wrC", name: "c" },
};
let t = 10_000;
const store = openRoomStore(mkdtempSync(join(tmpdir(), "child-gate-")));
const hub = createRoomHub({
  store, now: () => t,
  wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r,
  mirror: async () => true,
  idle: async () => true,
  interrupt: async () => {},
  paste: async () => "ok",
});
const mk = (room: string, members: Who[]) => {
  const who = members[0]!;
  hub.write(room, [
    { op: "open", at: t, room, kind: "adhoc", by: who },
    ...members.map((w, i) => ({ op: "join", at: t, room, who: w, ord: i + 1, via: "founder", by: who } as RoomOp)),
  ]);
};
const R1 = "adhoc:0000c001", R2 = "adhoc:0000c002";
mk(R1, [WA, WB]);
mk(R2, [WA, WC]);
const step = () => { t += 1000; };

// 同 room 子件: B 持有父 duty, 在 R1 再派给 C? C 不在 R1 —— 让 C 也进 R1
hub.write(R1, [{ op: "join", at: t, room: R1, who: WC, ord: 3, via: "invite", by: WA }]);

const parentSame = (() => { step(); const v = hub.append(R1, { author: WA, kind: "task", origin: "tool", to: [WB], text: "父活 (同 room 子件)" }); assert.ok(v.ok); return v.ok ? v.row.id : ""; })();
step();
const kidSame = hub.append(R1, { author: WB, kind: "task", origin: "tool", to: [WC], text: "子活", for: parentSame });
assert.ok(kidSame.ok);
step();
{
  const v = hub.append(R1, { author: WB, kind: "reply", origin: "tool", re: [parentSame], status: "done", statusGiven: true, text: "转出去了" });
  assert.equal(v.ok, false, "同 room 子件未关 → done 拒");
  assert.match(v.ok ? "" : v.reason, /^子件未关: \.c \(/);
  assert.ok(!v.ok && v.reason.includes(kidSame.ok ? kidSame.row.id : ""), v.ok ? "" : v.reason);
  // progress 不受拦
  step();
  assert.ok(hub.append(R1, { author: WB, kind: "reply", origin: "tool", re: [parentSame], status: "progress", statusGiven: true, text: "等 c 子件" }).ok);
  // 子件关掉后放行
  step();
  assert.ok(hub.append(R1, { author: WC, kind: "reply", origin: "tool", re: [kidSame.ok ? kidSame.row.id : ""], status: "done", statusGiven: true, text: "子件做完了" }).ok);
  step();
  const ok = hub.append(R1, { author: WB, kind: "reply", origin: "tool", re: [parentSame], status: "done", statusGiven: true, text: "完成" });
  assert.ok(ok.ok, "子件已关 → 父 done 放行");
}

// 跨 room 子件: B 持有父 duty (R1), 在 R2 派给 C (R2 里没有 B? 让 B 也进 R2 才有发言权 —— 由 A 或让 B 加盟)
hub.write(R2, [{ op: "join", at: t, room: R2, who: WB, ord: 3, via: "invite", by: WA }]);
const parentCross = (() => { step(); const v = hub.append(R1, { author: WA, kind: "ask", origin: "tool", to: [WB], text: "父活 (跨 room 子件)" }); assert.ok(v.ok); return v.ok ? v.row.id : ""; })();
step();
const kidCross = hub.append(R2, { author: WB, kind: "task", origin: "tool", to: [WC], text: "跨 room 子活", for: parentCross });
assert.ok(kidCross.ok);
step();
{
  const v = hub.append(R1, { author: WB, kind: "reply", origin: "tool", re: [parentCross], status: "done", statusGiven: true, text: "完" });
  assert.equal(v.ok, false, "跨 room 子件未关 → done 拒");
  assert.ok(!v.ok && v.reason.includes(kidCross.ok ? kidCross.row.id : ""), v.ok ? "" : v.reason);
  // canceled 放行并带 note
  step();
  const c = hub.append(R1, { author: WB, kind: "reply", origin: "tool", re: [parentCross], status: "canceled", statusGiven: true, text: "不做了" });
  assert.ok(c.ok, "canceled 放行");
  assert.ok(c.ok && c.note && c.note.includes("还有未关子件") && c.note.includes(kidCross.ok ? kidCross.row.id : ""), c.ok ? String(c.note) : "");
}

// buildOpenChildren: 孤儿 (处理人不在册 / 已离开) 不拦; 同口径筛选可催的未关 wizard duty
{
  const mkState = (id: string): RoomState => foldRoom(id, [
      { op: "open", at: 1, room: id, kind: "adhoc", by: WA },
      { op: "join", at: 2, room: id, who: WA, ord: 1, via: "founder", by: WA },
    ]);
  const r1 = mkState("adhoc:0000c010");
  const put = (s: RoomState, d: Parameters<typeof judge>[1]): string => {
    const v = judge(s, { origin: "tool", text: "x", ...d }, { now: 100 });
    assert.ok(v.ok, v.ok ? "" : v.reason);
    if (v.ok && !v.duplicate) applyOp(s, v.row);
    return v.ok ? v.row.id : "";
  };
  // r1: WB 入座后 A 向 WB 派活 (B 在册), 再挂一个子件, 随后 WB leave 变孤儿
  applyOp(r1, { op: "join", at: 3, room: r1.id, who: WB, ord: 2, via: "invite", by: WA });
  const p = put(r1, { author: WA, kind: "task", to: [WB], text: "父" });
  put(r1, { author: WA, kind: "task", to: [WB], text: "孤儿候选", for: p });
  const kidsWhileMember = buildOpenChildren([r1], () => true)(p);
  assert.equal(kidsWhileMember.length, 1, "在册且未关 → 算子件");
  assert.equal(kidsWhileMember[0]!.holder.id, B);
  // 不在册 (known 否) → 孤儿不拦
  assert.equal(buildOpenChildren([r1], (u) => u !== B)(p).length, 0, "处理人不在册 → 不算子件");
  // 离开 room → 孤儿不拦
  applyOp(r1, { op: "leave", at: 4, room: r1.id, who: WB });
  assert.equal(buildOpenChildren([r1], () => true)(p).length, 0, "已离开 → 不算子件");
  // 处理人是人的未关 duty (人名下) 不拦
  const r3 = mkState("adhoc:0000c012");
  applyOp(r3, { op: "join", at: 3, room: r3.id, who: { kind: "human", id: "T9" }, ord: 2, via: "invite", by: WA });
  const ph = put(r3, { author: WA, kind: "task", to: [{ kind: "human", id: "T9" }], text: "父" });
  put(r3, { author: WA, kind: "task", to: [{ kind: "human", id: "T9" }], text: "人子件", for: ph });
  assert.equal(buildOpenChildren([r3], () => true)(ph).length, 0, "人名下子件不拦");
}
console.log("room-child-open-gate ok");
