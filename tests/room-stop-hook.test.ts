// Stop hook 轮内催交代 (hub.onStop): 有没提醒过的欠账 → block 一次; 再停仍欠 → 放行并写系统行;
// progress 交代过不拦; 没投进输入框的行不拿来催; hook 来问过的那一轮轮终 (onIdle) 不再插手。
// 运行: npx tsx tests/room-stop-hook.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../src/daemon/room-hub.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const store = openRoomStore(mkdtempSync(join(tmpdir(), "room-stop-")));
const A = uid(1);
let clock = 10_000;
let busy = false;
const pasted: string[] = [];
const hub = createRoomHub({
  store, now: () => clock, stopGraceMs: 0,
  wizardOf: (u) => (u === A ? { target: "chat:wrS", name: "a" } : undefined),
  nameOf: (w: Who) => (w.kind === "wizard" ? ".a" : w.id),
  roomLabel: (r) => r,
  mirror: async () => true,
  idle: async () => !busy,
  interrupt: async () => undefined,
  paste: async (_t, text): Promise<PasteResult> => { pasted.push(text); return "ok"; },
});
const room = "chat:wrS";
store.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
hub.write(room, [{ op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON }]);
const human: Who = { kind: "human", id: "T1" };
const sys = (msg: string) => store.get(room)!.msgs.filter((m) => m.sys === "undelivered" && (m.re ?? []).includes(msg));

// 没投进输入框 (pane 忙, 游标没推) 的行不拿来催
busy = true;
const q = hub.append(room, { author: human, kind: "say", origin: "inbound", text: "查一下" });
assert.ok(q.ok);
await hub.pump();
assert.deepEqual(hub.onStop(A), {}, "它还没见过这一行, 不拦");
busy = false;
await hub.pump();
assert.equal(pasted.length, 1, "闲了投进去");

// 投进去后没交代就要结束 → 拦一次; 再停仍没交代 → 放行 + 系统行 (只一条)
const r1 = hub.onStop(A);
assert.ok(r1.block?.includes(q.row.id) && /chat_reply/.test(r1.block), "拦住并点名: " + r1.block);
assert.ok(/有新事实 .*progress/.test(r1.block ?? "") && /等派出去的子件 .*progress/.test(r1.block ?? "") && /need 只用于向提问方反问/.test(r1.block ?? "") && /等别人不是 need/.test(r1.block ?? "") && !/还在做就/.test(r1.block ?? ""), "STOP_TEXT: 等子件 / 等别人用 progress, need 只用于反问提问方, 没有「还在做就 progress」: " + r1.block);
assert.equal(sys(q.row.id).length, 0, "拦的那一下不告状");
assert.deepEqual(hub.onStop(A), {}, "同一条 duty 只拦一次 —— 不会无限 block");
assert.equal(sys(q.row.id).length, 1, "拦过仍没交代 → 系统行");
hub.onStop(A);
assert.equal(sys(q.row.id).length, 1, "系统行不重复");
// hook 来问过的这一轮, 轮终不再贴提醒
const n0 = pasted.length;
await hub.onIdle(A);
assert.equal(pasted.length, n0, "hook 判过的一轮, onIdle 不插手");

// progress 交代 → 不拦; hook 没来的一轮 (老 pane) 照常由 onIdle 兜底
clock += 60_000;
const q2 = hub.append(room, { author: human, kind: "say", origin: "inbound", text: "再做一件" });
await hub.pump();
hub.append(room, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [q2.row.id], text: "在做", status: "progress", statusGiven: true });
assert.deepEqual(hub.onStop(A), {}, "progress 算交代");
assert.equal(sys(q2.row.id).length, 0);
clock += 60_000;
const q3 = hub.append(room, { author: human, kind: "say", origin: "inbound", text: "第三件" });
await hub.pump();
clock += 60_000; // hook 没来问 (超出 grace)
const n1 = pasted.length;
await hub.onIdle(A);
assert.equal(pasted.length, n1 + 1, "hook 没来 → onIdle 老路提醒");
assert.ok(pasted.at(-1)!.includes(q3.row.id));
// ── 收口提醒: progress 交代过的人话账, 派出的件都收齐 / 没有在等的件 → 轮末提醒一次 ──
{
  const W: Who = { kind: "wizard", id: A };
  const say = async (text: string) => { clock += 60_000; const r = hub.append(room, { author: human, kind: "say", origin: "inbound", text }); assert.ok(r.ok); await hub.pump(); return r.ok ? r.row.id : ""; };
  const reply = (re: string, status: "progress" | "done", text = "好") => { const v = hub.append(room, { author: W, kind: "reply", origin: "tool", re: [re], text, status, statusGiven: true }); assert.ok(v.ok, JSON.stringify(v)); };
  const endTurn = async () => { clock += 60_000; await hub.onIdle(A); };
  await endTurn();   // 上面几轮的残局: q2 (progress 过、没有在等的件) 这一轮之外也算「该 done 了」, 先把它的那一次提醒消耗掉
  assert.ok(hub.onStop(A).block?.includes(q2.row.id), "残局里的 q2 被提醒一次");
  // ① 无子件: 上一轮 progress 过 h1; 这一轮在回 h2 (done), h1 没被点到 → 轮末提醒一次, 点名 h1 不点名 h2
  const h1 = await say("做 X");
  reply(h1, "progress", "收到");
  assert.deepEqual(hub.onStop(A), {}, "刚回过 progress 的这一轮不催 (不是忘了关)");
  await endTurn();
  const h2 = await say("再做 Y");
  reply(h2, "done", "Y 做完了");
  const b1 = hub.onStop(A);
  assert.ok(b1.block?.includes(h1) && !b1.block.includes(h2) && /done/.test(b1.block) && /re:\[/.test(b1.block), "收口提醒点名 h1: " + b1.block);
  assert.deepEqual(hub.onStop(A), {}, "每条账至多提醒一次");
  assert.equal(sys(h1).length, 0, "只是催, 不告状");
  // ② 有子件开着: 不催; 子件收齐的那一轮才催 (自派步骤也是一个子件)
  await endTurn();
  const h3 = await say("做 Z");
  reply(h3, "progress", "我拆两步");
  await endTurn();
  const step = hub.append(room, { author: W, kind: "task", origin: "tool", to: [W], for: h3, text: "步骤 1" });
  assert.ok(step.ok, JSON.stringify(step));
  const h4 = await say("顺便 W");
  reply(h4, "done", "W 好了");
  assert.deepEqual(hub.onStop(A), {}, "h3 还有子件开着: 不催");
  await endTurn();
  const h5 = await say("再顺便 V");
  reply(h5, "done", "V 好了");
  hub.append(room, { author: W, kind: "reply", origin: "tool", re: [step.ok ? step.row.id : ""], text: "步骤 1 好了", status: "done", statusGiven: true });
  const b3 = hub.onStop(A);
  assert.ok(b3.block?.includes(h3) && !b3.block.includes(h1), "子件收齐 → 催 h3 (h1 已提醒过不重复): " + b3.block);
  assert.deepEqual(hub.onStop(A), {}, "h3 也只提醒一次");
  // ③ 没交代过的欠账照旧走原来的拦截, 两段文字并存
  await endTurn();
  const h6 = await say("做 U");
  const b4 = hub.onStop(A);
  assert.ok(b4.block?.includes(h6) && /还没交代/.test(b4.block), "欠账照旧: " + b4.block);
}
console.log("room-stop-hook ok");
