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
import { DAEMON, type MsgRow, type Who } from "../src/shared/room.js";
import { buildRoomFact, roomHistory, wizardMessages, wokeRows } from "../src/shared/room-view.js";
import { webRoomId } from "../src/shared/web-room.js";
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

// (c) 非 host 成员也能收到 (去掉 host 限制) / 无人话且有 due 的 room 也能触发 / 多条人话只提示一次
{
  const freshPorts = { ...ports, roomNameDue: () => true, markRoomNamed: () => {} };
  const rows = store.get(room)!.msgs.filter((m) => m.author.kind === "human");
  const other = humanWakeTail(freshPorts, "user:tester#b", rows);
  assert.ok(other!.lead.map((p) => p(() => false).text).join("").includes("room({room:"), "(c) 非 host 成员也能收到起名提示");
}
{
  // agent 触发首条消息: 没人话行; 只要触发行落在无名 room 上, 仍挂一次性 hint
  const sample = store.get(room)!.msgs[0]!;
  const peerRow = { ...sample, id: "peer.1", author: { kind: "wizard", id: B }, kind: "ask", text: "帮我做件事" } as MsgRow;
  const fresh = { ...ports, roomNameDue: () => true, markRoomNamed: (r: string) => marks.push("x:" + r) };
  const t = humanWakeTail(fresh, "user:tester", [peerRow]);
  assert.ok(t && t.lead.map((p) => p(() => false).text).join("").includes("room({room:"), "(c) agent 触发的首条消息也挂起名提示");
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

// (f) agent↔agent dm: 首条消息是 agent 的 ask (无 human 行), 被唤醒的非 host 成员收到提示并落标记
{
  const dir2 = mkdtempSync(join(tmpdir(), "room-name-hint-dm-"));
  const store2 = openRoomStore(dir2);
  const A2 = uid(11), B2 = uid(12);
  const wiz2: Record<string, { target: string; name: string }> = { [A2]: { target: "chat:a", name: "a" }, [B2]: { target: "chat:b", name: "b" } };
  const names2 = { nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz2[w.id]?.name ?? w.id) : w.id), roomLabel: (r: string) => r };
  const dmRoom = "dm:pair-a-b";
  const pasted2: Array<{ target: string; text: string; tail?: WakeTail }> = [];
  let hub2: ReturnType<typeof createRoomHub>;
  const ports2 = {
    isSteward: () => false, mentionsOf: () => [], cwdOf: () => "",
    roomNameDue: (t: string, r: string) => (t === "chat:a" || t === "chat:b") && !!store2.get(r) && roomNameDue(store2.get(r)!),
    markRoomNamed: (r: string) => {
      queueMicrotask(() => { hub2.append(r, { author: DAEMON, kind: "trigger", origin: "daemon", sys: ROOM_NAME_SYS, text: roomNameMarkerText }); });
    },
  };
  hub2 = createRoomHub({
    store: store2, now: () => 10_000, wizardOf: (u) => wiz2[u], ...names2,
    mirror: async () => undefined, live: async () => true, idle: async () => true, interrupt: async () => undefined,
    tailOf: (target, triggers) => humanWakeTail(ports2, target, triggers),
    paste: async (target, text, tail) => { pasted2.push({ target, text, tail }); return "ok"; },
  });
  store2.ensure(dmRoom, { at: 1, kind: "dm", by: DAEMON });
  hub2.write(dmRoom, [
    { op: "join", at: 1, room: dmRoom, who: { kind: "wizard", id: A2 }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: dmRoom, who: { kind: "wizard", id: B2 }, ord: 2, via: "invite", by: { kind: "wizard", id: A2 } },
  ]);
  const asked = hub2.append(dmRoom, { author: { kind: "wizard", id: A2 }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B2 }], text: "帮我看下这个任务" });
  assert.ok(asked.ok, "(f) agent 之间 dm 首条 ask 落账");
  await hub2.pump();
  assert.equal(pasted2.length, 1, "(f) ask 唤醒非 host 的 B: 一次注入");
  assert.equal(pasted2[0]!.target, "chat:b");
  const full2 = rendered(pasted2[0]!);
  assert.ok(full2.includes('corps="hint"') && full2.includes('room({room:"' + dmRoom + '"') && full2.includes('title:"<名字>"'), "(f) agent↔agent dm 首条消息注入带起名提示");
  assert.ok(!full2.includes("auto:true"), "(f) 显式 title, 不用 auto:true");
  assert.ok(!store2.get(dmRoom)!.msgs[0]!.text.includes("room({room"), "(f) 账本 ask 行本身不含提示");
  await Promise.resolve();
  assert.equal(store2.get(dmRoom)!.msgs.filter((m) => m.kind === "trigger" && m.sys === ROOM_NAME_SYS).length, 1, "(f) 落一条去重标记");
  assert.equal(roomNameDue(store2.get(dmRoom)!), false, "(f) 提示过不再提示");
  assert.ok(hub2.append(dmRoom, { author: { kind: "wizard", id: A2 }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B2 }], text: "再补一句" }).ok);
  await hub2.pump();
  assert.equal(pasted2.length, 2);
  assert.ok(!rendered(pasted2[1]!).includes('room({room:"'), "(f) 第二条消息不再提示");
}

// (g) web 1:1 room: open 写的占位 title (`web · 人 ↔ .wizard`) 视为无名 → 首条消息带提示; 人起真名不提示
{
  const webId = webRoomId("admin", A);
  store.ensure(webId, { at: 1, kind: "wecom-dm", title: "web · admin ↔ .host", by: DAEMON });
  hub.write(webId, [
    { op: "join", at: 1, room: webId, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: webId, who: human, ord: 2, via: "invite", by: DAEMON },
  ]);
  assert.equal(roomNameDue(store.get(webId)!), false, "(g) web room 还没消息 → 不提示");
  assert.ok(hub.append(webId, { author: human, kind: "say", origin: "inbound", via: "web", text: "网页里问一句" }).ok);
  assert.equal(roomNameDue(store.get(webId)!), true, "(g) web 占位 title 不挡起名提示");
  const webRow = store.get(webId)!.msgs.at(-1)!;
  const t = humanWakeTail({ ...ports, markRoomNamed: () => {} }, "user:tester", [webRow]);
  const hint = t!.lead.map((p) => p(() => false).text).join("");
  assert.ok(hint.includes('room({room:"' + webId + '"') && hint.includes("title:"), "(g) web 1:1 room 首条消息注入带起名提示");

  const webNamed = webRoomId("admin", B);
  store.ensure(webNamed, { at: 1, kind: "wecom-dm", title: "web · admin ↔ .b", by: DAEMON });
  hub.write(webNamed, [
    { op: "join", at: 1, room: webNamed, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: webNamed, who: human, ord: 2, via: "invite", by: DAEMON },
    { op: "name", at: 3, room: webNamed, title: "人起的真名", by: { kind: "wizard", id: A } },
  ]);
  assert.ok(hub.append(webNamed, { author: human, kind: "say", origin: "inbound", via: "web", text: "hi" }).ok);
  assert.equal(roomNameDue(store.get(webNamed)!), false, "(g) web room 有真名 → 不提示");

  const nonWeb = "chat:web-placeholder-lookalike";
  store.ensure(nonWeb, { at: 1, kind: "wecom-group", title: "web · admin ↔ .host", by: DAEMON });
  hub.write(nonWeb, [
    { op: "join", at: 1, room: nonWeb, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: nonWeb, who: human, ord: 2, via: "invite", by: DAEMON },
  ]);
  assert.ok(hub.append(nonWeb, { author: human, kind: "say", origin: "inbound", text: "hi" }).ok);
  assert.equal(roomNameDue(store.get(nonWeb)!), false, "(g) 非 web room 的同字面 title 是真名, 不当占位");
}

console.log("room-name-hint ok");
