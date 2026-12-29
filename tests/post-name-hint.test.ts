// 频道帖起短名 (A+B): 提示搭领主被人话唤醒的那次注入 (一次性 hint), 不单独唤醒; 去重标记行落账本、对人隐藏。
//  (a) postNameDue: 无标记才该提示; 有标记 / title / alias / 无文字都不提示
//  (b) 人话唤醒领主: 尾巴里有带 room id 的 hint, 随后落一条不唤醒的标记行; 第二句人话不再提示 (一帖一次)
//  (c) 被唤醒的不是该帖领主 → 不挂; 不是人话触发 → 不挂
//  (d) 标记行 (含旧形态 to:[领主] 的老行) 不出现在 roomHistory / wizardMessages / wokeRows / 预览; isInitializing 仍认它
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { humanWakeTail } from "../src/daemon/wake-tail.js";
import { noticeSuffixFor, type WakeTail } from "../src/daemon/notices.js";
import { postNameDue, postNameMarkerText, POST_NAME_SYS } from "../src/daemon/channel-post-name.js";
import { renderTail } from "../src/shared/reminder.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { buildRoomFact, roomHistory, wizardMessages, wokeRows } from "../src/shared/room-view.js";
import { uid } from "./room-fixture.js";

const dir = mkdtempSync(join(tmpdir(), "post-name-hint-"));
const store = openRoomStore(dir);
const A = uid(1), B = uid(2);
const wiz: Record<string, { target: string; name: string }> = { [A]: { target: "chat:wrG", name: "steward" }, [B]: { target: "chat:wrG#b", name: "b" } };
const names = { nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r: string) => r };
const room = "topic:T1/P1";
const pasted: Array<{ target: string; text: string; tail?: WakeTail }> = [];
const marks: string[] = [];
let hub: ReturnType<typeof createRoomHub>;
const ports = {
  isSteward: () => false, mentionsOf: () => [], cwdOf: () => "",
  postNameDue: (t: string, r: string) => t === "chat:wrG" && !!store.get(r) && postNameDue(store.get(r)!),
  markPostNamed: (r: string) => {
    marks.push(r);
    queueMicrotask(() => { hub.append(r, { author: DAEMON, kind: "trigger", origin: "daemon", sys: POST_NAME_SYS, text: postNameMarkerText }); });
  },
};
hub = createRoomHub({
  store, now: () => 10_000, wizardOf: (u) => wiz[u], ...names,
  mirror: async () => undefined, live: async () => true, idle: async () => true, interrupt: async () => undefined,
  tailOf: (target, triggers) => humanWakeTail(ports, target, triggers),
  paste: async (target, text, tail) => { pasted.push({ target, text, tail }); return "ok"; },
});
store.ensure(room, { at: 1, kind: "dm", by: DAEMON });
hub.write(room, [
  { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
]);
const rendered = (p: { target: string; text: string; tail?: WakeTail }): string =>
  p.text + renderTail("", noticeSuffixFor(p.target, p.text, p.tail?.via, p.tail?.lead));

// (a) 判定
assert.equal(postNameDue(store.get(room)!), false, "(a) 还没有可读文字 → 不提示");
const human: Who = { kind: "human", id: "admin" };
assert.ok(hub.append(room, { author: human, kind: "say", origin: "inbound", text: "大家怎么看发版节奏" }).ok);
assert.equal(postNameDue(store.get(room)!), true, "(a) 有人话、无名、无标记 → 该提示");

// (b) 人话唤醒领主: 挂 hint, 落标记, 不再重复
await hub.pump();
assert.equal(pasted.length, 1, "(b) 人话本来就唤醒领主: 只有这一次注入");
{
  const full = rendered(pasted[0]!);
  assert.ok(full.includes('corps="hint"') && full.includes('room_name({room:"' + room + '"') && full.includes("auto:true"), "(b) hint 带 room id 与 auto:true");
  assert.ok(!pasted[0]!.text.includes("room_name"), "(b) 账本行 / 唤醒正文本身不含提示");
}
await Promise.resolve();
const marker = store.get(room)!.msgs.filter((m) => m.kind === "trigger" && m.sys === POST_NAME_SYS);
assert.equal(marker.length, 1, "(b) 渲染后落一条标记");
assert.deepEqual(marker[0]!.wake, [], "(b) 标记行不唤醒任何人");
assert.equal(postNameDue(store.get(room)!), false, "(b) 有标记即不再提示 (重启 / reload 后同样读账本)");
await hub.pump();
assert.equal(pasted.length, 1, "(b) 标记行没有引起额外投递");
assert.ok(hub.append(room, { author: human, kind: "say", origin: "inbound", text: "再补一句" }).ok);
await hub.pump();
assert.equal(pasted.length, 2);
assert.ok(!rendered(pasted[1]!).includes("room_name"), "(b) 第二句人话不再提示");
assert.equal(marks.length, 1, "(b) 只标记过一次");

// (c) 不是该帖领主 / 不是人话触发
{
  const rows = store.get(room)!.msgs.filter((m) => m.author.kind === "human");
  const other = humanWakeTail({ ...ports, postNameDue: (t, r) => ports.postNameDue(t, r) }, "chat:wrG#b", rows);
  assert.ok(!other!.lead.map((p) => p(() => false).text).join("").includes("room_name"), "(c) 非领主不挂");
  const nonHuman = humanWakeTail(ports, "chat:wrG", store.get(room)!.msgs.filter((m) => m.author.kind !== "human"));
  assert.equal(nonHuman, undefined, "(c) 没有人话触发 = 什么也不挂");
}
{
  const fresh = { ...ports, postNameDue: () => true, markPostNamed: (r: string) => marks.push("x:" + r) };
  const rows = store.get(room)!.msgs.filter((m) => m.author.kind === "human");
  const t = humanWakeTail(fresh, "chat:wrG", [rows[0]!, rows[1]!])!;
  const text = t.lead.map((p) => p(() => false).text).join("");
  assert.equal(text.split("room_name(").length - 1, 1, "(c) 同一 room 的多句人话只提示一次");
}

// (d) 对人隐藏
const S = store.get(room)!;
store.get(room); // 老形态标记: to:[领主] 且唤醒了它 —— 同样不显示
hub.write(room, [{ op: "msg", at: 20_000, room, id: "oldmark", seq: 99, author: DAEMON, kind: "trigger", origin: "daemon", sys: POST_NAME_SYS, text: "[corps] 这是频道帖子 room, 还没有短名。…", to: [{ kind: "wizard", id: A }], re: [], wake: [A] } as never]);
{
  const s = store.get(room)!;
  assert.ok(s.msgs.some((m) => m.kind === "trigger" && m.sys === POST_NAME_SYS), "账本里标记行照留");
  assert.ok(!roomHistory(s, {}, names).msgs.some((m) => m.sys === POST_NAME_SYS), "(d) roomHistory 不含标记行");
  assert.ok(!wizardMessages([s], A, {}, names).msgs.some((m) => m.sys === POST_NAME_SYS), "(d) wizardMessages 不含");
  assert.ok(!wokeRows([s], A, 0, names).some((m) => m.sys === POST_NAME_SYS), "(d) wokeRows 不含");
  const f = buildRoomFact(s, names);
  assert.ok(!f.last || !f.last.preview.includes("短名"), "(d) 预览不是标记行");
}
void S;
console.log("post-name-hint ok");
