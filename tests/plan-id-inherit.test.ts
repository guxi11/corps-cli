// planId 沿 for 继承 (hub.planIdVia): chat_ask / delegate 没写 planId 而 for 指的 duty 带 planId → 新 duty 继承; 显式以显式为准。
// 运行: npx tsx tests/plan-id-inherit.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const A = uid(1), B = uid(2), C = uid(3);
const WA: Who = { kind: "wizard", id: A }, WB: Who = { kind: "wizard", id: B }, WC: Who = { kind: "wizard", id: C };
const store = openRoomStore(mkdtempSync(join(tmpdir(), "plan-inherit-")));
let at = 10_000;
const hub = createRoomHub({
  store, now: () => at,
  wizardOf: (u) => ({ target: "chat:wr" + u.slice(-1), name: u.slice(-1) }),
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + w.id.slice(-1) : w.id),
  roomLabel: (r) => r,
  mirror: async () => true, live: async () => true, idle: async () => true, interrupt: async () => undefined,
  paste: async () => "ok" as const,
});
const R = "adhoc:000000c1";
store.ensure(R, { at: 1, kind: "adhoc", by: DAEMON });
store.append(R, [WA, WB, WC].map((who, i) => ({ op: "join" as const, at: 1 + i, room: R, who, ord: i + 1, via: "founder" as const, by: DAEMON })));

// A 派给 B 的父 duty 带 planId; 另有一条不带 planId 的
const withPlan = hub.append(R, { author: WA, kind: "task", origin: "tool", to: [WB], text: "父活", planId: "plan-1" });
const noPlan = hub.append(R, { author: WA, kind: "task", origin: "tool", to: [WB], text: "无 plan 的活" });
assert.ok(withPlan.ok && noPlan.ok);
const pid = withPlan.ok ? withPlan.row.id : "", nid = noPlan.ok ? noPlan.row.id : "";

assert.equal(hub.planIdVia(undefined, pid), "plan-1", "没写 planId, for 指向带 planId 的 duty → 继承");
assert.equal(hub.planIdVia("", pid), "plan-1", "空串等于没写");
assert.equal(hub.planIdVia("  ", pid), "plan-1", "空白等于没写");
assert.equal(hub.planIdVia("plan-2", pid), "plan-2", "显式写了以显式为准");
assert.equal(hub.planIdVia(undefined, nid), undefined, "for 指向的 duty 没有 planId → 不凭空造");
assert.equal(hub.planIdVia(undefined, undefined), undefined, "没有 for → 不继承");
assert.equal(hub.planIdVia(undefined, "zzzz.9"), undefined, "for 认不出 → 不抛, 不继承");
assert.equal(hub.planIdVia("plan-3", undefined), "plan-3", "没有 for 时显式照用");

// 继承是传递的: B 带着继承来的 planId 再派给 C, C 再往下派仍能沿 for 拿到
const child = hub.append(R, { author: WB, kind: "ask", origin: "tool", to: [WC], text: "子活", for: pid, planId: hub.planIdVia(undefined, pid) });
assert.ok(child.ok && child.row.planId === "plan-1", "子 duty 行上落了 planId");
assert.equal(hub.planIdVia(undefined, child.ok ? child.row.id : ""), "plan-1", "孙辈继续沿 for 继承");

console.log("plan-id-inherit: ok");
