// `for` 血缘写侧深度上限 (duty 评审 P0-②): judge 兜底 (ctx.lineageDepth) + hub 的跨 room 深度 + resolveForEx 在建成员之前就拒。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { judge, MAX_LINEAGE_DEPTH, type RoomOp, type Who } from "../src/shared/room.js";
import { room as fixtureRoom, say, rejects, uid, W } from "./room-fixture.js";

assert.equal(MAX_LINEAGE_DEPTH, 5);

// ── 纯 judge: ctx.lineageDepth 给多少就按多少判 ──
{
  const [a, b] = [uid(1), uid(2)];
  const s = fixtureRoom("dm:x|y", [W(a), W(b)]);
  const p = say(s, { author: W(a), kind: "task", to: [W(b)], text: "根" });
  const deep = (n: number) => ({ lineageDepth: () => n });
  // for 的深度 4 → 新行第 5 层, 允许; 深度 5 → 第 6 层, 拒 (409 + 说明怎么办)
  say(s, { author: W(b), kind: "task", to: [W(a)], text: "第5层", for: p.id }, deep(4));
  const why = rejects(s, { author: W(b), kind: "task", to: [W(a)], text: "第6层", for: p.id }, 409, deep(5));
  assert.match(why, /第 6 层.*上限 5.*别再往下派/);
  // 没给 for / 没注入 lineageDepth / daemon 作者: 不设闸
  say(s, { author: W(b), kind: "task", to: [W(a)], text: "无 for" }, deep(99));
  say(s, { author: W(b), kind: "task", to: [W(a)], text: "不注入", for: p.id });
  const v = judge(s, { author: { kind: "daemon", id: "daemon" } as Who, kind: "system", text: "d", origin: "daemon", for: p.id }, { now: 9_999, lineageDepth: () => 99 });
  assert.equal(v.ok, true, "daemon 行不受深度闸");
}

// ── hub: 跨 room 数 for 链 ──
const [A, B, C] = [uid(1), uid(2), uid(3)];
const wiz: Record<string, { target: string; name: string }> = { [A]: { target: "chat:wrA", name: "a" }, [B]: { target: "chat:wrB", name: "b" }, [C]: { target: "chat:wrC", name: "c" } };
let t = 10_000;
const store = openRoomStore(mkdtempSync(join(tmpdir(), "lineage-")));
const hub = createRoomHub({
  store, now: () => t, wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r, mirror: async () => true, idle: async () => true, interrupt: async () => {}, paste: async () => "ok",
});
const rooms = ["adhoc:0000f001", "adhoc:0000f002"];
for (const r of rooms) hub.write(r, [{ op: "open", at: t, room: r, kind: "adhoc", by: W(A) }, ...[A, B, C].map((u, i) => ({ op: "join", at: t, room: r, who: W(u), ord: i + 1, via: "founder", by: W(A) } as RoomOp))]);
let n = 0;
const ask = (i: number, from: string, to: string, forId?: string) => {
  t += 1000;
  return hub.append(rooms[i % 2]!, { author: W(from), kind: "task", origin: "tool", to: [W(to)], text: "活 " + (++n), ...(forId ? { for: forId } : {}) });
};
// 链: P0(A→B) ← P1(B→C) ← P2(C→B) ← P3(B→C) ← P4(C→B) ← P5(B→C); 隔 room 交替, 深度 0..5
const chain: string[] = [];
const people: Array<[string, string]> = [[A, B], [B, C], [C, B], [B, C], [C, B], [B, C], [C, B]];
for (const [i, [from, to]] of people.slice(0, 6).entries()) {
  const v = ask(i, from, to, chain[i - 1]);
  assert.ok(v.ok, v.ok ? "" : v.reason);
  chain.push(v.ok ? v.row.id : "");
}
assert.equal(chain.length, 6);
// 第 6 层 (for = P5, 深度 5): judge 兜底拒
{
  const v = ask(6, C, B, chain[5]);
  assert.equal(v.ok, false);
  assert.match(v.ok ? "" : v.reason, /第 6 层.*上限 5/);
  assert.equal(v.ok ? 0 : v.status, 409);
}
// for = P4 (深度 4) 还能派 (第 5 层)
assert.ok(ask(7, C, B, chain[4]).ok);
// resolveForEx: 调用者 C 持有 P5 (B→C): 显式 for=P5 在建成员 / 写账本之前就拒
{
  const r = hub.resolveForEx(C, chain[5]);
  assert.match(r.error ?? "", /第 6 层.*别再往下派/);
  assert.equal(r.for, undefined);
  // P4 的持有人是 B: for=P4 放行
  assert.deepEqual(hub.resolveForEx(B, chain[4]).error, undefined);
  assert.equal(hub.resolveForEx(B, chain[4]).for, chain[4]);
}
console.log("room-lineage-depth ok");
