// 系统通知行 (daemon 写的 kind=system, 无 to / re) 进成员视图时间轴: 成员 (含曾经) 的房里要出现, 不是成员的房里不出现;
// 人 / wizard 写的 system 之外的行不受影响。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { isSystemNotice, wizardMessages } from "../src/shared/room-view.js";
import { uid } from "./room-fixture.js";

const store = openRoomStore(mkdtempSync(join(tmpdir(), "sys-notice-")));
const A = uid(1), B = uid(2);
const names = { nameOf: (w: Who) => (w.kind === "wizard" ? "." + w.id : w.id), roomLabel: (r: string) => r };
const hub = createRoomHub({
  store, now: () => 10_000, wizardOf: (u) => ({ target: "user:t#" + u, name: u }), ...names,
  mirror: async () => undefined, live: async () => true, idle: async () => true, interrupt: async () => undefined,
  tailOf: () => undefined, paste: async () => "ok",
});
const mine = "web:t|a", other = "web:t|b";
for (const [room, who] of [[mine, A], [other, B]] as const) {
  store.ensure(room, { at: 1, kind: "web", by: DAEMON });
  hub.write(room, [{ op: "join", at: 1, room, who: { kind: "wizard", id: who }, ord: 1, via: "founder", by: DAEMON }]);
  assert.ok(hub.systemSay(room, { text: "🗑️ 会话已结束，pane 已移除" }).ok);
}
const msgs = wizardMessages([store.get(mine)!, store.get(other)!], A, {}, names).msgs;
assert.deepEqual(msgs.map((m) => m.room), [mine], "只有自己的房里的系统通知出现");
assert.ok(isSystemNotice(store.get(mine)!.msgs[0]!), "系统通知判定走 isSystemAuthor");
assert.equal(wizardMessages([store.get(mine)!], B, {}, names).msgs.length, 0, "非成员看不到");
console.log("ok");
