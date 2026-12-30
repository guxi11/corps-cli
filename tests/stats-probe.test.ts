// 诊断埋点 (duty 评审 P0-④): 409 子件未关 / 空闲提醒 / 唤醒轮 (来源 + 是否落了账本行) 都走现有 stats `r` 行, 且不污染泳道。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { DAEMON, emptyRoom, applyOp, type MsgRow, type RoomOp, type Who } from "../src/shared/room.js";
import { wakeSourceOf, wakeTurnEvent } from "../src/shared/stats-events.js";
import { buildLanes, EVENT_NAMES, foldRows, isStatRow, PROBE_EVENT_NAMES, type EventRow } from "../src/shared/stats.js";
import { room as mkRoom, say, uid, W } from "./room-fixture.js";

// ── wakeSourceOf: 按行分类 ──
{
  const [a, b] = [uid(1), uid(2)];
  const s = mkRoom("dm:p|q", [W(a), W(b)]);
  const parent = say(s, { author: W(a), kind: "task", to: [W(b)], text: "父" });
  const kid = say(s, { author: W(b), kind: "task", to: [W(a)], text: "子", for: parent.id });
  const kidDone = say(s, { author: W(a), kind: "reply", re: [kid.id], status: "done", statusGiven: true, text: "子完成" });
  assert.equal(wakeSourceOf(s, parent), "task");
  assert.equal(wakeSourceOf(s, kidDone), "child-done", "被答的行带 for = 子件交代");
  const need = say(s, { author: W(b), kind: "reply", re: [parent.id], status: "need", statusGiven: true, text: "问" });
  assert.equal(wakeSourceOf(s, need), "reply-need");
  const plain = say(s, { author: W(b), kind: "reply", re: [parent.id], text: "线程话" }, {});
  assert.ok(["reply-done", "reply"].includes(wakeSourceOf(s, plain)));
  const human = { ...parent, author: { kind: "human", id: "T" } as Who, kind: "say" as const };
  assert.equal(wakeSourceOf(s, human), "human");
  const trig = { ...parent, author: DAEMON, kind: "trigger" as const, sys: "overdue-remind" };
  assert.equal(wakeSourceOf(s, trig), "trigger:overdue-remind");
  assert.equal(wakeSourceOf(s, { ...trig, sys: "overdue-group@w1", kind: "system" as const }), "system:overdue-group");
  assert.equal(wakeSourceOf(s, { ...parent, self: true }), "self-step");
  assert.equal(wakeSourceOf(emptyRoom("z"), { ...kidDone, re: ["nope"], status: "done" }), "reply-done", "被答的行不在 / 无 for → 普通回复");
  // wakeTurnEvent: 去重排序, 超 4 类折叠, 无来源 = unknown
  assert.deepEqual(wakeTurnEvent(5, "chat:x", "r", ["b", "a", "a"], 0), { k: "r", t: 5, e: "wake-turn", w: "chat:x", room: "r", src: "a+b", n: 0 });
  assert.equal(wakeTurnEvent(5, undefined, undefined, ["1", "2", "3", "4", "5"], 2).src, "1+2+3+4+…");
  assert.equal(wakeTurnEvent(5, undefined, undefined, [], 1).src, "unknown");
}

// ── hub: 埋点发射 ──
const [A, B] = [uid(1), uid(2)];
const wiz: Record<string, { target: string; name: string }> = { [A]: { target: "chat:wrG", name: "steward" }, [B]: { target: "chat:wrG#b", name: "b" } };
const ev: EventRow[] = [];
const pasted: string[] = [];
let t = 10_000;
const store = openRoomStore(mkdtempSync(join(tmpdir(), "probe-")));
const hub = createRoomHub({
  store, now: () => t, wizardOf: (u) => wiz[u], stat: (rows) => ev.push(...rows),
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r, mirror: async () => true, idle: async () => true, interrupt: async () => {},
  paste: async (_t, text) => { pasted.push(text); return "ok"; },
});
const room = "chat:wrG";
store.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
hub.write(room, [
  { op: "join", at: 1, room, who: W(A), ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room, who: W(B), ord: 2, via: "spawn", by: W(A) },
] as RoomOp[]);
const human: Who = { kind: "human", id: "T1" };
const probe = (e: EventRow["e"]) => ev.filter((r) => r.e === e);
const tick = () => { t += 1000; };

// 唤醒轮: 人话叫醒 A, A 没落任何行就闲了 → wake-turn(src=human, n=0) + 空闲路径提醒 (idle-remind)
{
  tick(); const h = hub.append(room, { author: human, kind: "say", origin: "inbound", text: "在吗" });
  assert.ok(h.ok);
  await hub.pump();
  await hub.onIdle(A);
  const wt = probe("wake-turn");
  assert.equal(wt.length, 1);
  assert.deepEqual([wt[0]!.w, wt[0]!.room, wt[0]!.src, wt[0]!.n], ["chat:wrG", room, "human", 0]);
  const ir = probe("idle-remind");
  assert.equal(ir.length, 1, "闲下来贴了一次提醒 = 一条 idle-remind");
  assert.deepEqual([ir[0]!.w, ir[0]!.room, ir[0]!.n], ["chat:wrG", room, 1]);
  assert.ok(pasted.at(-1)!.includes("还没交代"));
}
// 再来一轮: A 这一轮落了 2 行 → n=2; 提醒不再发 (已交代)
{
  tick(); const h = hub.append(room, { author: human, kind: "say", origin: "inbound", text: "再问一句" });
  assert.ok(h.ok);
  await hub.pump();
  tick(); assert.ok(hub.append(room, { author: W(A), kind: "say", origin: "tool", text: "先说一句" }).ok);
  tick(); assert.ok(hub.append(room, { author: W(A), kind: "reply", origin: "tool", re: [h.ok ? h.row.id : ""], text: "答" }).ok);
  const before = probe("idle-remind").length;
  await hub.onIdle(A);
  const wt = probe("wake-turn");
  assert.equal(wt.length, 2);
  assert.equal(wt[1]!.n, 2, "这一轮 A 自己写了 2 行");
  assert.equal(probe("idle-remind").length, before, "已交代, 没有新提醒");
}
// 409 子件未关: B 持有父 duty, 派子件给 A 后直接 done → 被拦 + child-open
{
  tick(); const p = hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(B)], text: "父活" });
  assert.ok(p.ok);
  tick(); const k = hub.append(room, { author: W(B), kind: "task", origin: "tool", to: [W(A)], text: "子活", for: p.ok ? p.row.id : "" });
  assert.ok(k.ok);
  tick(); const d = hub.append(room, { author: W(B), kind: "reply", origin: "tool", re: [p.ok ? p.row.id : ""], status: "done", statusGiven: true, text: "转出去了" });
  assert.equal(d.ok, false);
  const co = probe("child-open");
  assert.equal(co.length, 1);
  assert.deepEqual([co[0]!.w, co[0]!.room], ["chat:wrG#b", room]);
  // 别的 409 (如先读) 与 progress 不记
  tick(); assert.ok(hub.append(room, { author: W(B), kind: "reply", origin: "tool", re: [p.ok ? p.row.id : ""], status: "progress", statusGiven: true, text: "等子件" }).ok);
  assert.equal(probe("child-open").length, 1);
}
// 埋点端口抛错不拦账本
{
  const store2 = openRoomStore(mkdtempSync(join(tmpdir(), "probe2-")));
  const hub2 = createRoomHub({ store: store2, now: () => 1, wizardOf: (u) => wiz[u], stat: () => { throw new Error("boom"); },
    nameOf: (w: Who) => w.id, roomLabel: (r) => r, mirror: async () => true, idle: async () => true, interrupt: async () => {}, paste: async () => "ok" });
  store2.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
  hub2.write(room, [{ op: "join", at: 1, room, who: W(A), ord: 1, via: "founder", by: DAEMON }] as RoomOp[]);
  assert.ok(hub2.append(room, { author: human, kind: "say", origin: "inbound", text: "x" }).ok);
  await hub2.pump(); await hub2.onIdle(A);
}

// ── stats 读侧: 新事件名合法、计数、不上泳道 ──
{
  for (const n of PROBE_EVENT_NAMES) { assert.ok(EVENT_NAMES.includes(n)); assert.ok(isStatRow({ k: "r", t: 1, e: n })); }
  assert.ok(!isStatRow({ k: "r", t: 1, e: "nope" }));
  const T0 = 1_000_000;
  const rows: EventRow[] = [
    { k: "r", t: T0 + 10, e: "wake-turn", w: "chat:a", src: "human", n: 0 },
    { k: "r", t: T0 + 20, e: "child-open", w: "chat:a" },
    { k: "r", t: T0 + 30, e: "idle-remind", w: "chat:a" },
    { k: "r", t: T0 + 40, e: "overdue-remind", w: "chat:a" },
  ];
  assert.ok(foldRows(rows, T0, T0 + 3600_000));
  const L = buildLanes(rows, T0, T0 + 3600_000);
  const marks = L.lanes.flatMap((l) => l.marks.map((m) => m[1]));
  assert.deepEqual(marks, ["overdue-remind"], "诊断事件不画泳道标记 (前端不认识)");
}
console.log("stats-probe ok");
