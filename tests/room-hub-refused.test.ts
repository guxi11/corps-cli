// 目标回复被 safety classifier 拦下 (HubPorts.refused): 不探 pane / 不 Esc / 不贴 / 不进失败退避,
// 给提问者写一行 sys:"undelivered" (只写一次), 投递账记 refused; 拦截翻篇后下一轮泵照常投、cursor 推进。
// 运行: npx tsx tests/room-hub-refused.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import type { DeliveryEvent } from "../src/daemon/delivery-log.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const A = uid(1), B = uid(2);
const wiz: Record<string, { target: string; name: string }> = { [A]: { target: "chat:wrG", name: "lead" }, [B]: { target: "chat:wrG#b", name: "b" } };
const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id);
const log = { info: () => {}, warn: () => {}, debug: () => {}, child: () => log } as never;

const store = openRoomStore(mkdtempSync(join(tmpdir(), "room-refused-")));
let clock = 1_000_000;
let refused = true;
const calls = { paste: 0, interrupt: 0, idle: 0 };
const events: DeliveryEvent[] = [];
const hub = createRoomHub({
  store, log, now: () => clock,
  wizardOf: (u) => wiz[u], nameOf, roomLabel: (r) => r,
  mirror: async () => true,
  live: async () => true,
  idle: async (t) => { if (t === wiz[B]!.target) calls.idle++; return t !== wiz[B]!.target; },   // 重发的请求挂着: pane 脚注一直在转 = 「忙」
  interrupt: async (t) => { if (t === wiz[B]!.target) calls.interrupt++; },
  paste: async (t) => { if (t === wiz[B]!.target) calls.paste++; return "ok"; },
  refused: (t) => t === wiz[B]!.target && refused,
  delivery: (e) => { if (e.uid === B) events.push(e); },
});
const room = "adhoc:refused1";
store.ensure(room, { at: 1, kind: "adhoc", by: DAEMON });
hub.write(room, [
  { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
]);
const v = hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text: "干" });
assert.ok(v.ok);
const id = v.row.id;
const sys = () => store.get(room)!.msgs.filter((m) => m.sys === "undelivered");

await hub.pump();
assert.deepEqual(calls, { paste: 0, interrupt: 0, idle: 0 }, "refused: 不探 pane、不 Esc、不贴");
assert.equal(sys().length, 1, "给提问者落一行可见提示");
assert.deepEqual(sys()[0]!.re, [id]);
assert.match(sys()[0]!.text, /safety classifier/);
assert.match(sys()[0]!.text, /不会自动重生/, "换干净上下文的重生要人确认, 提示里说清不自动");
assert.ok(sys()[0]!.wake.includes(A), "唤醒提问者");
assert.equal(events.length, 1);
assert.equal(events[0]!.reason, "refused");

// 越过任意长时间 (远超判忙 5 分钟 + 退避): 仍不 Esc、不重复写行
for (let i = 0; i < 6; i++) { clock += 20 * 60_000; await hub.pump(); }
assert.deepEqual(calls, { paste: 0, interrupt: 0, idle: 0 }, "拦截期间无论多久都不 Esc / 重投 (不循环)");
assert.equal(sys().length, 1, "提示只写一次");
assert.equal(events.length, 1, "投递账同状态不重写");

// 拦截翻篇: 不需要新行, 下一轮泵就按原游标投出去 (没有进失败退避, 不用干等)
refused = false;
calls.idle = 0;
const live = async () => true; void live;
await hub.pump();
assert.equal(calls.idle >= 1, true, "翻篇后恢复正常投递路径 (回到判忙 / 投递逻辑)");
console.log("room-hub-refused ok");
