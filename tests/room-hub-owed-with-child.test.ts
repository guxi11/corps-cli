// 「还没交代」提醒 (idle-remind / Stop hook): 等待中的 member 名下还挂着未关的依赖子件 (它派出去的活
// 还没交代, for 挂在这条账上) 时不算欠交代 —— 不提醒、不拦、不写 undelivered 系统行; 子件收齐后照常提醒;
// 没有依赖的未交代照常提醒。
// 运行: npx tsx tests/room-hub-owed-with-child.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../src/daemon/room-hub.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const store = openRoomStore(mkdtempSync(join(tmpdir(), "room-owed-child-")));
const A = uid(1), B = uid(2);
const pasted: Array<{ target: string; text: string }> = [];
let clock = 10_000;
const hub = createRoomHub({
  store, now: () => clock, stopGraceMs: 0,
  wizardOf: (u) => (u === A ? { target: "chat:wrA", name: "a", parentUid: undefined }
    : u === B ? { target: "chat:wrA#b", name: "b", parentUid: A } : undefined),
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (w.id === A ? "a" : "b") : w.id),
  roomLabel: (r) => r,
  mirror: async () => true,
  idle: async () => true,
  interrupt: async () => undefined,
  paste: async (target, text): Promise<PasteResult> => { pasted.push({ target, text }); return "ok"; },
});
const room = "chat:wrA";
store.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
hub.write(room, [
  { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
]);
const human: Who = { kind: "human", id: "T1" };
const W = (id: string): Who => ({ kind: "wizard", id });
const sys = (msg: string) => store.get(room)!.msgs.filter((m) => m.sys === "undelivered" && (m.re ?? []).includes(msg));

// ① 人问 A 一件活; 唤醒 A; A 派给 B (for = 这条 duty) 但自己还没 chat_reply
const ask = hub.append(room, { author: human, kind: "say", origin: "inbound", text: "做件大事" });
assert.ok(ask.ok);
await hub.pump();
const duty = ask.row.id;
const child = hub.append(room, { author: W(A), kind: "ask", origin: "tool", to: [W(B)], for: duty, text: "你来做" });
assert.ok(child.ok, JSON.stringify(child));
await hub.pump(); // 把子件投给 B

// 子件还开着: 轮终 (Stop hook / idle 兜底) 都不提醒、不告状
clock += 60_000;
assert.deepEqual(hub.onStop(A), {}, "子件未关 → Stop hook 不拦");
clock += 60_000;
const n0 = pasted.length;
await hub.onIdle(A);
assert.equal(pasted.length, n0, "子件未关 → idle 不贴「还没交代」");
assert.equal(sys(duty).length, 0, "子件未关 → 不写 undelivered");

// ② 子件交付 (B done) 后, A 仍未交代 → 照常拦 / 提醒一次, 再闲告状一次
const bDone = hub.append(room, { author: W(B), kind: "reply", origin: "tool", re: [child.ok ? child.row.id : ""], text: "做完了", status: "done", statusGiven: true });
assert.ok(bDone.ok, JSON.stringify(bDone));
clock += 60_000;
const blocked = hub.onStop(A);
assert.ok(blocked.block?.includes(duty) && /还没交代/.test(blocked.block), "子件收齐后 A 仍未交代 → 照常拦: " + blocked.block);
assert.equal(sys(duty).length, 0, "拦的那一下不告状");
assert.deepEqual(hub.onStop(A), {}, "同一条只拦一次");
assert.equal(sys(duty).length, 1, "再停仍没交代 → 系统行");

// ③ 无依赖的未交代照常走 idle 提醒 (新开 room 避免前面状态干扰)
{
  const room2 = "chat:wrB";
  store.ensure(room2, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(room2, [{ op: "join", at: 1, room: room2, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON }]);
  clock += 60_000;
  const h = hub.append(room2, { author: human, kind: "say", origin: "inbound", text: "无依赖的活" });
  assert.ok(h.ok);
  await hub.pump();
  clock += 60_000;
  const before = pasted.length;
  await hub.onIdle(A);
  assert.equal(pasted.length, before + 1, "无依赖的未交代照常提醒");
  assert.ok(pasted.at(-1)!.text.includes(h.row.id) && /还没交代/.test(pasted.at(-1)!.text));
}
console.log("room-hub-owed-with-child ok");
