// room 改名统一入口与 system 身份任意 room 发言 (只走内部可信路径):
//   - normalizeRoomName / renameNoticeText 口径;
//   - renameRoomAsSystem 落 name op + 系统身份改名消息 (旧名→新名, 清空), 不要求操作者是成员;
//   - hub.systemSay 能往任意已有 room 写系统行 (无需成员), 普通成员仍写不了 system 行。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DAEMON, normalizeRoomName, renameNoticeText, type Who } from "../src/shared/room.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { renameRoomAsSystem } from "../src/daemon/room-rename.js";
import { uid, W } from "./room-fixture.js";

const A = W(uid(1));
const room = "adhoc:rename01";
const dir = mkdtempSync(join(tmpdir(), "room-rename-"));
const store = openRoomStore(join(dir, "rooms"));
let now = 10_000;
const hub = createRoomHub({
  store, now: () => now,
  wizardOf: () => ({ target: "chat:x#bot", name: "bot" }),
  nameOf: (w: Who) => w.id,
  roomLabel: (r) => store.get(r)?.title || r,
  mirror: async () => true,
  live: async () => true, idle: async () => true, activeAt: () => 0, inFlight: () => false, inApproval: () => false,
  interrupt: async () => undefined, paste: async () => "ok",
});
const deps = {
  state: (r: string) => store.get(r), label: (r: string) => store.get(r)?.title || r,
  now: () => now, write: (r: string, ops: any) => { hub.write(r, ops); },
  systemSay: (r: string, o: { text: string; sys?: string }) => hub.systemSay(r, o),
};
store.ensure(room, { at: 1, kind: "adhoc", by: DAEMON });
hub.write(room, [{ op: "join", at: 2, room, who: A, ord: 1, via: "founder", by: A }]);

// 归一化口径
assert.deepEqual(normalizeRoomName("  账单   迁移  "), { ok: true, name: "账单 迁移" });
assert.deepEqual(normalizeRoomName(""), { ok: true, name: "" });
assert.equal(normalizeRoomName("x".repeat(61)).ok, false);
assert.match(renameNoticeText("旧名", "新名"), /旧名 → 新名/);
assert.match(renameNoticeText("旧名", ""), /旧名 → \(清空\)/);

// 非成员 (人) 经统一入口改名: 落 name op + 系统身份消息; system 不是成员也可发
const human: Who = { kind: "human", id: "alice" };
assert.ok(!store.get(room)!.members.has("human:alice"));
const r1 = renameRoomAsSystem(deps, room, "  账单   迁移  ", human);
assert.equal(r1.ok, true);
if (!r1.ok) throw new Error("unreachable");
assert.equal(r1.changed, true);
assert.equal(store.get(room)!.title, "账单 迁移");
const sys = store.get(room)!.msgs.at(-1)!;
assert.equal(sys.kind, "system");
assert.equal(sys.author.kind, "daemon");
assert.equal(sys.sys, "rename");
assert.equal(sys.text, renameNoticeText(room, "账单 迁移"));

// 无变化: changed:false, 不加行
const seq0 = store.get(room)!.seq;
const r2 = renameRoomAsSystem(deps, room, "账单 迁移", human);
assert.equal(r2.ok && r2.changed, false);
assert.equal(store.get(room)!.seq, seq0);

// 清空: 旧名 → (清空)
const r3 = renameRoomAsSystem(deps, room, "", human);
assert.equal(r3.ok && r3.changed, true);
assert.equal(store.get(room)!.title, undefined);
assert.match(store.get(room)!.msgs.at(-1)!.text, /账单 迁移.*→.*清空/);

// 普通成员写不了 system 行 (系统身份能力只给 daemon 内部路径)
const denied = hub.append(room, { author: A, kind: "system", text: "假冒系统", origin: "tool" });
assert.equal(denied.ok, false);
assert.equal((denied as { status: number }).status, 403);

console.log("room-rename ok");
