// 新建 room 起名提示 (单聊 / 群聊等非频道帖): 提示搭被首条人话唤醒的那次注入 (一次性 hint), 不单独唤醒;
// 去重标记行落账本、对人隐藏。
//  (a) roomNameDue: 无标记才该提示; 有标记 / title / alias / 无文字都不提示
//  (b) 人话唤醒 host: 尾巴里有带 room id 的显式 title 提示 (不是 auto:true), 随后落一条不唤醒的标记行;
//      第二句人话不再提示 (一 room 一次); 重新打开账本后仍不提示 (reload 不重发)
//  (c) 被唤醒的不是 host → 不挂; 不是人话触发 → 不挂; 同一批多句人话只提示一次
//  (d) 标记行不出现在 roomHistory / wizardMessages / wokeRows / 预览; 不把普通 room 误判成帖子 initializing
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { humanWakeTail } from "../src/daemon/wake-tail.js";
import { noticeSuffixFor, type WakeTail } from "../src/daemon/notices.js";

import { roomNameDue, roomNameMarkerText, ROOM_NAME_SYS } from "../src/daemon/room-name-hint.js";
import { renderTail } from "../src/shared/reminder.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { buildRoomFact, roomHistory, wizardMessages, wokeRows } from "../src/shared/room-view.js";
import { uid } from "./room-fixture.js";

const dir = mkdtempSync(join(tmpdir(), "room-name-hint-"));
const store = openRoomStore(dir);
const A = uid(1), B = uid(2);
const wiz: Record<string, { target: string; name: string }> = { [A]: { target: "user:tester", name: "host" }, [B]: { target: "user:tester#b", name: "b" } };
const names = { nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r: string) => r };
const room = "user:tester";
const pasted: Array<{ target: string; text: string; tail?: WakeTail }> = [];
const marks: string[] = [];
let hub: ReturnType<typeof createRoomHub>;
const ports = {
  isSteward: () => false, mentionsOf: () => [], cwdOf: () => "",
  roomNameDue: (t: string, r: string) => t === "user:tester" && !!store.get(r) && roomNameDue(store.get(r)!),
  markRoomNamed: (r: string) => {
    marks.push(r);
    queueMicrotask(() => { hub.append(r, { author: DAEMON, kind: "trigger", origin: "daemon", sys: ROOM_NAME_SYS, text: roomNameMarkerText }); });
  },
};
hub = createRoomHub({
  store, now: () => 10_000, wizardOf: (u) => wiz[u], ...names,
  mirror: async () => undefined, live: async () => true, idle: async () => true, interrupt: async () => undefined,
  tailOf: (target, triggers) => humanWakeTail(ports, target, triggers),
  paste: async (target, text, tail) => { pasted.push({ target, text, tail }); return "ok"; },
});
store.ensure(room, { at: 1, kind: "wecom-dm", by: DAEMON });
hub.write(room, [
  { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
]);
const rendered = (p: { target: string; text: string; tail?: WakeTail }): string =>
  p.text + renderTail("", noticeSuffixFor(p.target, p.text, p.tail?.via, p.tail?.lead));

// (a) 判定
assert.equal(roomNameDue(store.get(room)!), false, "(a) 还没有可读文字 → 不提示");
const human: Who = { kind: "human", id: "admin" };
assert.ok(hub.append(room, { author: human, kind: "say", origin: "inbound", text: "帮我看下这个发布计划" }).ok);
assert.equal(roomNameDue(store.get(room)!), true, "(a) 有人话、无名、无标记 → 该提示");

// (b) 人话唤醒 host: 挂 hint, 落标记, 不再重复
await hub.pump();
assert.equal(pasted.length, 1, "(b) 人话本来就唤醒 host: 只有这一次注入");
{
  const full = rendered(pasted[0]!);
  assert.ok(full.includes('corps="hint"') && full.includes('room({room:"' + room + '"') && full.includes('title:"<名字>"'), "(b) hint 带 room id 与显式 title 指引");
  assert.ok(!full.includes("auto:true"), "(b) 普通 room 用显式 title, 不用频道帖的 auto:true");
  assert.ok(!pasted[0]!.text.includes("room({room"), "(b) 账本行 / 唤醒正文本身不含提示");
}
await Promise.resolve();
const marker = store.get(room)!.msgs.filter((m) => m.kind === "trigger" && m.sys === ROOM_NAME_SYS);
assert.equal(marker.length, 1, "(b) 渲染后落一条标记");
assert.deepEqual(marker[0]!.wake, [], "(b) 标记行不唤醒任何人");
assert.equal(roomNameDue(store.get(room)!), false, "(b) 有标记即不再提示");
const reloaded = openRoomStore(dir);
assert.equal(roomNameDue(reloaded.get(room)!), false, "(b) 重新打开账本 (reload) 后仍不提示");
await hub.pump();
assert.equal(pasted.length, 1, "(b) 标记行没有引起额外投递");
assert.ok(hub.append(room, { author: human, kind: "say", origin: "inbound", text: "再补一句" }).ok);
await hub.pump();
assert.equal(pasted.length, 2);
assert.ok(!rendered(pasted[1]!).includes('room({room:"'), "(b) 第二句人话不再提示");
assert.equal(marks.length, 1, "(b) 只标记过一次");

// (c) 不是 host / 不是人话触发 / 多条人话只提示一次
{
  const rows = store.get(room)!.msgs.filter((m) => m.author.kind === "human");
  const other = humanWakeTail(ports, "user:tester#b", rows);
  assert.ok(!other!.lead.map((p) => p(() => false).text).join("").includes("room({room:"), "(c) 非 host 不挂");
  const nonHuman = humanWakeTail(ports, "user:tester", store.get(room)!.msgs.filter((m) => m.author.kind !== "human"));
  assert.equal(nonHuman, undefined, "(c) 没有人话触发 = 什么也不挂");
}
{
  const fresh = { ...ports, roomNameDue: () => true, markRoomNamed: (r: string) => marks.push("x:" + r) };
  const rows = store.get(room)!.msgs.filter((m) => m.author.kind === "human");
  const t = humanWakeTail(fresh, "user:tester", [rows[0]!, rows[1]!])!;
  const text = t.lead.map((p) => p(() => false).text).join("");
  assert.equal(text.split('room({room:"').length - 1, 1, "(c) 同一 room 的多句人话只提示一次");
}

// (d) 对人隐藏 + 不误判帖子 initializing
{
  const s = store.get(room)!;
  assert.ok(s.msgs.some((m) => m.kind === "trigger" && m.sys === ROOM_NAME_SYS), "账本里标记行照留");
  assert.ok(!roomHistory(s, {}, names).msgs.some((m) => m.sys === ROOM_NAME_SYS), "(d) roomHistory 不含标记行");
  assert.ok(!wizardMessages([s], A, {}, names).msgs.some((m) => m.sys === ROOM_NAME_SYS), "(d) wizardMessages 不含");
  assert.ok(!wokeRows([s], A, 0, names).some((m) => m.sys === ROOM_NAME_SYS), "(d) wokeRows 不含");
  const f = buildRoomFact(s, names);
  assert.ok(!f.last || !f.last.preview.includes("起名"), "(d) 预览不是标记行");
  assert.equal(f.initializing, undefined, "(d) 普通 room 的起名标记不触发帖子的 initializing 态");
}

// (e) 已有名字 (title / alias) 的 room 不再提示
for (const withName of ["title", "alias"] as const) {
  const r2 = "chat:wrG-" + withName;
  store.ensure(r2, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(r2, [
    { op: "join", at: 1, room: r2, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    ...(withName === "title" ? [{ op: "name" as const, at: 2, room: r2, title: "发版计划", by: { kind: "wizard" as const, id: A } }]
      : [{ op: "alias" as const, at: 2, room: r2, title: "发版计划", by: { kind: "wizard" as const, id: A } }]),
  ]);
  assert.ok(hub.append(r2, { author: human, kind: "say", origin: "inbound", text: "hi" }).ok);
  assert.equal(roomNameDue(store.get(r2)!), false, "(e) 已有 " + withName + " 的 room 不提示");
}

console.log("room-name-hint ok");
