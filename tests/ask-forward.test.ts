// 派活的引用转发 (chat_ask / spawn 的 forward): judgeDispatchForward 的下行边界、ask / task 落行、
// 执行者唤醒时全文展开被转的原话 (它不在源 room, 只给 id 读不到)。上行 (交代往上转) 见 forward.test.ts。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forwardedBlock, judgeDispatchForward, type Located } from "../src/shared/forward.js";
import { DAEMON, dmRoomId, type RoomState, type Who } from "../src/shared/room.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../src/daemon/room-hub.js";
import { H, room as mkRoom, say, uid, W } from "./room-fixture.js";

const [host, kid, other] = [W(uid(1)), W(uid(2)), W(uid(3))];
const human = H("zyy");

const group = mkRoom("chat:wrG", [host, other]);
const dm = mkRoom("dm:a|b", [host, kid]);
const otherGroup = mkRoom("chat:wrH", [host, kid]);
const all: RoomState[] = [group, dm, otherGroup];
const locate = (id: string): Located | undefined => {
  for (const s of all) { const row = s.byId.get(id); if (row) return { room: s.id, state: s, row }; }
  return undefined;
};
const judge = (ids: string[], target = dm.id, by: Who = host) => judgeDispatchForward({ by, target, ids, locate });
const bad = (ids: string[], status: number, re: RegExp, target = dm.id, by: Who = host): void => {
  const r = judge(ids, target, by);
  assert.ok(!r.ok, "应被拒: " + ids.join(","));
  if (!r.ok) { assert.equal(r.status, status, r.reason); assert.match(r.reason, re); }
};

// ── judgeDispatchForward ──
const img = "@/home/u/.corps/inbox/om_1_img";
const humanSay = say(group, { author: human, kind: "say", text: "从浅灰色改成浅绿色吧,\n另外选中态也改。\n" + img, origin: "inbound" });
{
  assert.ok(humanSay.wake.includes(host.id), "前提: 人话唤醒了 host");
  const v = judge([humanSay.id]);
  assert.ok(v.ok && v.rows[0]!.row.id === humanSay.id, "唤醒我的人话可以转给 dm 里的执行者");
  assert.ok(judge([humanSay.id], group.id).ok, "落在同一个绑定 room 也可以");
  bad([humanSay.id], 403, /只能转同一个 room/, otherGroup.id);
  bad([], 400, /至少/);
  bad(["nope.1"], 400, /认不出/);
  bad([humanSay.id], 403, /不是 .*成员/, dm.id, kid);
  // 点名别人的话 (我看得见, 但不是冲我说的)
  const toOther = say(group, { author: human, kind: "say", text: "@other 你看下日志", origin: "inbound", to: [other] });
  if (!toOther.wake.includes(host.id)) bad([toOther.id], 403, /只转冲你说的/);
  const peerToPeer = say(group, { author: other, kind: "say", text: "我先去吃饭" });
  bad([peerToPeer.id], 403, /只转冲你说的/);
  // 自己的话 / 系统行不转
  const mine = say(group, { author: host, kind: "say", text: "收到" });
  bad([mine.id], 403, /只转冲你说的/);
  const sys = say(group, { author: DAEMON, kind: "system", text: "有人入群" });
  bad([sys.id], 403, /只转冲你说的/);
  // 成员点名我的派活 (我再往下派) 可以转
  const peerAsk = say(group, { author: other, kind: "ask", to: [host], text: "帮我查 Z" });
  assert.ok(judge([peerAsk.id]).ok, "成员派给我的活可以往下转");
}

// ── judge 落行: ask / task 带 forward; 人话仍不带 ──
const task = say(dm, { author: host, kind: "task", to: [kid], text: "按原话改颜色 token, 两处同一个 token", forward: [humanSay.id] });
assert.deepEqual(task.forward, [humanSay.id], "task 行记引用");
const ask = say(dm, { author: host, kind: "ask", to: [kid], text: "看下原话", forward: [humanSay.id] });
assert.deepEqual(ask.forward, [humanSay.id], "ask 行记引用");

// ── 展开块: 全文逐行引用, 换行与 @图片路径原样 ──
{
  const b = forwardedBlock(humanSay, "群G", "zyy");
  assert.equal(b.split("\n")[0], "↪ 转发的原话 [" + humanSay.id + "] zyy (【群G】):");
  assert.ok(b.includes("> 从浅灰色改成浅绿色吧,\n> 另外选中态也改。\n> " + img), "多行原样: " + b);
}

// ── 唤醒渲染: 执行者 (不在源 room) 拿到原话全文; 派活方自己不重复展开 ──
{
  const store = openRoomStore(mkdtempSync(join(tmpdir(), "ask-forward-")));
  const A = uid(1), B = uid(2);
  const wiz: Record<string, { target: string; name: string }> = { [A]: { target: "chat:wrG", name: "host" }, [B]: { target: "chat:wrG#b", name: "kid" } };
  const pasted: Array<[string, string]> = [];
  const hub = createRoomHub({
    store, now: () => 10_000,
    wizardOf: (u) => wiz[u],
    nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
    roomLabel: (r) => r,
    mirror: async () => true, live: async () => true, idle: async () => true, interrupt: async () => undefined,
    paste: async (target: string, text: string): Promise<PasteResult> => { pasted.push([target, text]); return "ok"; },
  });
  const G = "chat:wrG", D = dmRoomId(A, B);
  store.ensure(G, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(G, [{ op: "join", at: 1, room: G, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON }]);
  const h = hub.append(G, { author: { kind: "human", id: "T1" }, kind: "say", origin: "inbound", text: "第一行\n第二行 " + img });
  assert.ok(h.ok);
  store.ensure(D, { at: 2, kind: "dm", by: { kind: "wizard", id: A } });
  hub.write(D, [
    { op: "join", at: 2, room: D, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: D, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
  ]);
  const t = hub.append(D, { author: { kind: "wizard", id: A }, kind: "task", origin: "tool", to: [{ kind: "wizard", id: B }], text: "按原话改", forward: [h.ok ? h.row.id : ""] });
  assert.ok(t.ok && t.row.forward?.length === 1);
  await new Promise((r) => setTimeout(r, 0));
  await hub.pump();
  const toKid = pasted.filter(([tg]) => tg === "chat:wrG#b").map(([, x]) => x).join("\n");
  assert.ok(toKid.includes("按原话改"), "派活正文在: " + toKid);
  assert.ok(toKid.includes("↪ 转发的原话 [" + (h.ok ? h.row.id : "") + "] T1 (【" + G + "】):\n> 第一行\n> 第二行 " + img), "原话全文展开: " + toKid);
  const toHost = pasted.filter(([tg]) => tg === "chat:wrG").map(([, x]) => x).join("\n");
  assert.ok(!toHost.includes("↪ 转发的原话"), "派活方 (不在 to) 不展开");
}

console.log("ask-forward ok");
