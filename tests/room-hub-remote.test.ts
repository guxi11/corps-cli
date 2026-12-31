// 远端成员 (wizardOf 带 remote, 阶段 2 步骤 3): 泵不探 pane、不贴、不冷启动、不推 seen 游标、不写 undelivered ——
// 中枢没有它的 pane, 行留在账本里等步骤 4 经链路转给节点。
// 运行: npx tsx tests/room-hub-remote.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { DAEMON, whoKey, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const A = uid(1), R = uid(2);
const wiz: Record<string, { target: string; name: string; remote?: { node: string; linkUp: boolean } }> = {
  [A]: { target: "chat:wrG", name: "lead" },
  [R]: { target: `node:n1/${R}`, name: "foo-2", remote: { node: "n1", linkUp: true } },
};
const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id);
const log = { info: () => {}, warn: () => {}, debug: () => {}, child: () => log } as never;
const store = openRoomStore(mkdtempSync(join(tmpdir(), "room-remote-")));
let clock = 1_000_000;
const touched: string[] = [];
const hub = createRoomHub({
  store, log, now: () => clock,
  wizardOf: (u) => wiz[u], nameOf, roomLabel: (r) => r,
  mirror: async () => true,
  live: async (t) => { touched.push("live:" + t); return false; },
  idle: async (t) => { touched.push("idle:" + t); return true; },
  interrupt: async (t) => { touched.push("esc:" + t); },
  paste: async (t) => { touched.push("paste:" + t); return "gone"; },
  coldStart: async (_u, t) => { touched.push("cold:" + t); return "started"; },
});
const room = "adhoc:remote1";
store.ensure(room, { at: 1, kind: "adhoc", by: DAEMON });
hub.write(room, [
  { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room, who: { kind: "wizard", id: R }, ord: 2, via: "invite", by: DAEMON },
]);
const v = hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: R }], text: "干", interrupt: true });
assert.ok(v.ok);
for (let i = 0; i < 4; i++) { clock += 20 * 60_000; await hub.pump(); }
assert.deepEqual(touched.filter((x) => x.includes("node:")), [], "远端成员: 不探 pane / 不 Esc / 不贴 / 不冷启动");
const s = store.get(room)!;
assert.equal(s.members.get(whoKey({ kind: "wizard", id: R }))?.seen ?? 0, 0, "seen 游标不动");
assert.equal(s.msgs.filter((m) => m.sys === "undelivered").length, 0, "不写 undelivered");
assert.ok(s.duties.size >= 1, "duty 照开着 (断链也永不自动取消)");
console.log("room-hub-remote ok");
