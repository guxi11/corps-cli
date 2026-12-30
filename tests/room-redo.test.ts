// chat_ask redo (duty 评审 P0-③): 返工链只记引用 —— 行 / duty 带 redo, 旧行没有也读得动, 落盘重读不丢, 旧 daemon 的 fold 忽略它; judgeRedo 校验引用。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { DAEMON, judgeRedo, openDuties, type RoomOp } from "../src/shared/room.js";
import { room as mkRoom, say, uid, W } from "./room-fixture.js";

const [a, b] = [uid(1), uid(2)];
const s = mkRoom("dm:a|b", [W(a), W(b)]);
const first = say(s, { author: W(a), kind: "task", to: [W(b)], text: "做 X" });
assert.equal(first.redo, undefined, "没给 redo 的行不带字段 (老行形态)");
// 引用还开着的 duty → 409 (要改它用 amend)
{ const r = judgeRedo(s, first.id); assert.ok(!r.ok && r.status === 409 && /amend/.test(r.reason)); }
// 处理人关账后可以返工
say(s, { author: W(b), kind: "reply", re: [first.id], status: "done", statusGiven: true, text: "好了" });
assert.deepEqual(judgeRedo(s, first.id), { ok: true });
const again = say(s, { author: W(a), kind: "task", to: [W(b)], text: "X 里 Y 不对, 重做", redo: first.id });
assert.equal(again.redo, first.id, "行上记返工自哪条");
assert.equal(openDuties(s).find((d) => d.msg === again.id)?.redo, first.id, "duty 折叠带出 redo");
assert.ok(!openDuties(s).some((d) => d.msg === first.id), "旧账不动: 仍是关着的, 没有重开");
assert.equal(s.duties.get(first.id + "@wizard:" + b)?.closed?.status, "done", "旧账状态不变");
// canceled 的也算已关; reply / say 带 redo 不落字段 (只对 ask / task)
const rep = say(s, { author: W(b), kind: "reply", re: [again.id], status: "canceled", statusGiven: true, text: "不做", redo: first.id });
assert.equal(rep.redo, undefined);
assert.deepEqual(judgeRedo(s, again.id), { ok: true });
// 不是 duty / 不存在 → 400
{ const r = judgeRedo(s, rep.id); assert.ok(!r.ok && r.status === 400); }
{ const r = judgeRedo(s, "nope.1"); assert.ok(!r.ok && r.status === 400); }
{ const r = judgeRedo(undefined, "nope.1"); assert.ok(!r.ok && r.status === 400); }

// 落盘重读: redo 不丢 (旧 daemon 的 fold 不按它取用, 读到也只是多一个字段)
{
  const store = openRoomStore(mkdtempSync(join(tmpdir(), "redo-")));
  const id = "dm:c|d";
  store.ensure(id, { at: 1, kind: "dm", by: DAEMON });
  const ops: RoomOp[] = [
    { op: "join", at: 2, room: id, who: W(a), ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: id, who: W(b), ord: 2, via: "founder", by: DAEMON },
    { op: "msg", at: 3, room: id, id: "r.1", seq: 1, author: W(a), ord: 1, speak: "member", kind: "task", text: "x", to: [W(b)], wake: [], origin: "tool" },
    { op: "msg", at: 4, room: id, id: "r.2", seq: 2, author: W(b), ord: 2, speak: "member", kind: "reply", text: "ok", re: ["r.1"], status: "done", closes: ["r.1@wizard:" + b], wake: [], origin: "tool" },
    { op: "msg", at: 5, room: id, id: "r.3", seq: 3, author: W(a), ord: 1, speak: "member", kind: "task", text: "redo", to: [W(b)], redo: "r.1", wake: [], origin: "tool" },
  ];
  store.append(id, ops);
  const reopened = openRoomStore((store as unknown as { fileOf: (i: string) => string }).fileOf(id).replace(/\/[^/]+$/, ""));
  const st = reopened.get(id)!;
  assert.equal(st.byId.get("r.3")?.redo, "r.1", "盘上重读 redo 还在");
  assert.equal(st.byId.get("r.1")?.redo, undefined, "老行 (无 redo) 照常读");
  assert.ok(openDuties(st).some((d) => d.msg === "r.3" && d.redo === "r.1"));
}
console.log("room-redo ok");
