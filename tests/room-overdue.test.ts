// duty 逾期: 纯判定 (两级阈值 / 0 关 / progress 重置 / daemon 行不重置 / 去重 / join-req 与已关不算)
// + daemon 扫描落账 (trigger 唤醒处理人; group 记账 + 非绑定 room 通知 home 群, 都不唤醒)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createOverdueScan } from "../src/daemon/room-overdue.js";
import { applyOp, DAEMON, type MsgRow, type Who } from "../src/shared/room.js";
import { blockedSysOf, buildClosedDone, buildDependencyLeaf, buildDescendantActivity, buildOpenChildDuties, groupSysOf, holderDrivenOf, hungOverdue, hungSysOf, overdueDue, overdueStateOf, scheduledTargetsOf, taskStillFires, zombieSysOf } from "../src/shared/room-overdue.js";
import type { SessionStall, StallKind } from "../src/shared/cli-stall.js";
import { H, room as mkRoom, say, uid, W } from "./room-fixture.js";

const MIN = 60_000;
const O = { remindMs: 60 * MIN, groupMs: 120 * MIN };
const A = W(uid(1)), B = W(uid(2)), C = W(uid(3));
type S = ReturnType<typeof mkRoom>;
const levels = (s: S, now: number, o = O, known?: (u: string) => boolean) => overdueDue(s, now, o, known).map((h) => h.holder.id.slice(-1) + ":" + h.level);
const mk = (to: Who[] = [B], members: Who[] = [A, B, C]) => {
  const s = mkRoom("adhoc:x", members);
  const ask = say(s, { author: A, kind: "ask", to, text: "干活" }, { now: 0 });
  return { s, ask };
};
const daemonRow = (s: S, sys: string, at: number, re: string, to?: Who[]): MsgRow => {
  const row = { op: "msg", at, room: s.id, id: "z" + (s.seq + 1), seq: s.seq + 1, author: DAEMON, ord: 0, speak: "daemon", kind: sys === "overdue-remind" ? "trigger" : "system", text: "t", re: [re], ...(to ? { to } : {}), wake: [], origin: "daemon", sys } as MsgRow;
  applyOp(s, row);
  return row;
};
const seen = (s: S, who: Who, seq: number): void => { applyOp(s, { op: "seen", at: 1, room: s.id, who, seq }); };

// 两级阈值; 同一次判定 group 要等 remind 送到, 所以只给 remind
{
  const { s } = mk();
  assert.deepEqual(levels(s, 59 * MIN), []);
  assert.deepEqual(levels(s, 60 * MIN), ["2:remind"]);
  assert.deepEqual(levels(s, 120 * MIN), ["2:remind"], "remind 还没写 → group 不报");
  assert.deepEqual(levels(s, 120 * MIN, { remindMs: 0, groupMs: 120 * MIN }), ["2:group"], "remind 关 (0) 时 group 只看自己的阈值");
  assert.deepEqual(levels(s, 120 * MIN, { remindMs: 60 * MIN, groupMs: 0 }), ["2:remind"], "group 关");
  assert.deepEqual(levels(s, 999 * MIN, { remindMs: 0, groupMs: 0 }), []);
}
// ① group 等 remind 被 holder 的 seen 越过
{
  const { s, ask } = mk();
  const r = daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  assert.deepEqual(levels(s, 130 * MIN), [], "remind 已写但 B 没读到 → 不报 group, 也不重复 remind");
  seen(s, B, r.seq - 1);
  assert.deepEqual(levels(s, 130 * MIN), [], "游标没越过 trigger");
  seen(s, B, r.seq);
  assert.deepEqual(levels(s, 130 * MIN), ["2:group"], "读到了 → group");
  daemonRow(s, groupSysOf(B.id), 131 * MIN, ask.id);
  assert.deepEqual(levels(s, 999 * MIN), [], "两级都给过 (daemon 行不重置计时)");
  say(s, { author: B, kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "在做" }, { now: 200 * MIN });
  assert.deepEqual(levels(s, 259 * MIN), [], "progress 重新计时");
  assert.deepEqual(levels(s, 260 * MIN), [], "退避: 上次催了只换来 progress, 间隔翻倍到 120 分钟");
  assert.deepEqual(levels(s, 319 * MIN), [], "还差 1 分钟");
  assert.deepEqual(levels(s, 320 * MIN), ["2:remind"], "新一段空闲 (翻倍后) 会再给");
}
// ④ 按 holder 算: B 的 progress 不重置 C; 提醒 to 不含 C 不算给过 C
{
  const { s, ask } = mk([B, C]);
  say(s, { author: B, kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "在做" }, { now: 50 * MIN });
  assert.deepEqual(levels(s, 70 * MIN), ["3:remind"], "C 的计时没被 B 重置, B 的被重置");
  daemonRow(s, "overdue-remind", 71 * MIN, ask.id, [C]);
  assert.deepEqual(levels(s, 112 * MIN), ["2:remind"], "给 C 的提醒不算给过 B");
  say(s, { author: A, kind: "say", re: [ask.id], text: "补充" }, { now: 100 * MIN });
  assert.deepEqual(levels(s, 150 * MIN), [], "提问者的补充重置所有 holder");
}
// ⑤ 老账本里的 move 行 (room_transfer 已删, 读侧 fold 照常折叠): 算一次活动, 新 holder 重新收提醒
{
  const { s, ask } = mk();
  daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  applyOp(s, { op: "move", at: 100 * MIN, room: s.id, duty: ask.id, from: B, to: C, by: A });
  assert.deepEqual(levels(s, 150 * MIN), [], "转交重新计时");
  assert.deepEqual(levels(s, 160 * MIN), ["3:remind"], "新 holder 收到提醒");
}
// ⑥ 无主 duty 跳过
{
  const { s } = mk([B], [A, B]);
  assert.deepEqual(levels(s, 999 * MIN, O, (u) => u !== B.id), [], "名册上查无此人");
  applyOp(s, { op: "leave", at: 5, room: s.id, who: B, by: A });
  assert.deepEqual(levels(s, 999 * MIN), [], "holder 已不是成员");
}
// join-req / 已关 duty 不算
{
  const { s, ask } = mk();
  say(s, { author: B, kind: "reply", re: [ask.id], status: "done", statusGiven: true, text: "好了" }, { now: 5 * MIN });
  assert.deepEqual(levels(s, 999 * MIN), [], "已关");
  const d = W(uid(4));
  say(s, { author: d, kind: "join-req", text: "我想进" }, { now: 6 * MIN });
  assert.deepEqual(levels(s, 999 * MIN), [], "join-req 不算");
}

// ── 人名下的 duty: 可重复提醒 (groupMs 首行 → backoff 翻倍间隔 → humanMaxReminds 上限 → 活动清零) ────
{
  const Hu = H("user:u1");
  const s = mkRoom("adhoc:hu", [A, Hu]);
  const ask = say(s, { author: A, kind: "ask", to: [Hu], text: "请确认" }, { now: 0 });
  const lv = (now: number, o = O) => overdueDue(s, now, o).filter((h) => h.duty.msg === ask.id).map((h) => h.level + ":" + h.reminds + (h.final ? ":final" : ""));
  assert.deepEqual(lv(119 * MIN), [], "不到 groupMs");
  assert.deepEqual(lv(120 * MIN), ["group:1"], "第 1 次: groupMs");
  daemonRow(s, groupSysOf(Hu.id), 120 * MIN, ask.id);
  assert.deepEqual(lv(359 * MIN), [], "第 2 次按距上一条提醒行计时: 120 + 120×2 = 360");
  assert.deepEqual(lv(360 * MIN), ["group:2"], "第 2 次: backoff 翻倍 (距第 1 条提醒 240 分钟)");
  daemonRow(s, groupSysOf(Hu.id), 360 * MIN, ask.id);
  assert.deepEqual(lv(839 * MIN), [], "第 3 次: 360 + 120×4 = 840");
  assert.deepEqual(lv(840 * MIN), ["group:3:final"], "第 3 次 = humanMaxReminds 缺省 3, 标 final");
  daemonRow(s, groupSysOf(Hu.id), 840 * MIN, ask.id);
  assert.deepEqual(lv(9999 * MIN), [], "到上限后不再提醒 (也不刷屏)");
  // 上限可配: 0 = 不设上限; 1 = 只提醒一次; backoff 1 = 间隔不退避
  assert.deepEqual(lv(9999 * MIN, { ...O, humanMaxReminds: 0 }), ["group:4"], "0 = 不设上限 (120×2³)");
  const s2 = mkRoom("adhoc:hu2", [A, Hu]);
  const ask2 = say(s2, { author: A, kind: "ask", to: [Hu], text: "只催一次" }, { now: 0 });
  const lv2 = (now: number, o = O) => overdueDue(s2, now, o).filter((h) => h.duty.msg === ask2.id).map((h) => h.level + ":" + h.reminds + (h.final ? ":final" : ""));
  assert.deepEqual(lv2(120 * MIN, { ...O, humanMaxReminds: 1 }), ["group:1:final"]);
  daemonRow(s2, groupSysOf(Hu.id), 120 * MIN, ask2.id);
  assert.deepEqual(lv2(9999 * MIN, { ...O, humanMaxReminds: 1 }), []);
  daemonRow(s2, groupSysOf(Hu.id), 200 * MIN, ask2.id);
  assert.deepEqual(lv2(320 * MIN, { ...O, backoff: 1, humanMaxReminds: 0 }), ["group:3"], "backoff 1: 每次间隔都是 groupMs");
  const s3 = mkRoom("adhoc:hu3", [A, Hu]);
  say(s3, { author: A, kind: "ask", to: [Hu], text: "关掉" }, { now: 0 });
  assert.deepEqual(overdueDue(s3, 9999 * MIN, { remindMs: 60 * MIN, groupMs: 0 }), [], "groupMs 0 = 关这一级");
  // 人 / 提问者的一句新话把计数清零
  const s4 = mkRoom("adhoc:hu4", [A, Hu]);
  const ask4 = say(s4, { author: A, kind: "ask", to: [Hu], text: "确认一下" }, { now: 0 });
  const lv4 = (now: number) => overdueDue(s4, now, O).filter((h) => h.duty.msg === ask4.id).map((h) => h.level + ":" + h.reminds);
  daemonRow(s4, groupSysOf(Hu.id), 120 * MIN, ask4.id);
  assert.deepEqual(lv4(359 * MIN), []);
  assert.deepEqual(lv4(360 * MIN), ["group:2"]);
  // 久无活动不会一轮扫描连发多条: 4 天后第 1 条落盘, 下一轮 (一分钟后) 还没到退避间隔
  const s5 = mkRoom("adhoc:hu5", [A, Hu]);
  const ask5 = say(s5, { author: A, kind: "ask", to: [Hu], text: "几个月前的" }, { now: 0 });
  const lv5 = (now: number) => overdueDue(s5, now, O).filter((h) => h.duty.msg === ask5.id).map((h) => h.level + ":" + h.reminds);
  assert.deepEqual(lv5(4 * 1440 * MIN), ["group:1"], "4 天无活动: 第 1 条");
  daemonRow(s5, groupSysOf(Hu.id), 4 * 1440 * MIN, ask5.id);
  assert.deepEqual(lv5(4 * 1440 * MIN + 2 * MIN), [], "下一轮不退避就不连发");
  assert.deepEqual(lv5(4 * 1440 * MIN + 239 * MIN), [], "还没到 120×2");
  assert.deepEqual(lv5(4 * 1440 * MIN + 240 * MIN), ["group:2"], "按距上一条提醒行计时");
  say(s4, { author: A, kind: "say", re: [ask4.id], text: "补充一句" }, { now: 300 * MIN });
  assert.deepEqual(lv4(419 * MIN), [], "活动后重新计时");
  assert.deepEqual(lv4(420 * MIN), ["group:1"], "计数清零, 又从第 1 次起算");
  say(s4, { author: Hu, kind: "say", text: "收到" }, { now: 500 * MIN });
  assert.deepEqual(lv4(9999 * MIN), [], "人回话关账");
}

// 人名下的 duty 不要求人在成员表里 (频道帖子 room 里人话按 author 落行, 人不进成员表) —— 与 staleGc 同口径:
// 逾期 group / humanMaxReminds / humanCloseMs 在真实 room 里都要生效 (之前成员检查把它们变成死代码)。
{
  const Hu = H("user:notmember");
  const s = mkRoom("chat:wrTopic", [A]); // 只有 wizard A 是成员, 人 Hu 不在成员表
  const q = say(s, { author: Hu, kind: "say", origin: "inbound", text: "在吗" }, { now: 0 });
  const n = say(s, { author: A, kind: "reply", re: [q.id], status: "need", statusGiven: true, text: "哪个?" }, { now: 0 });
  assert.equal(s.members.has("human:" + Hu.id), false, "前提: 人不在成员表");
  const hs = overdueDue(s, 121 * MIN, O).filter((h) => h.holder.kind === "human");
  assert.deepEqual(hs.map((h) => h.duty.msg + ":" + h.level), [n.id + ":group"], "人不在成员表也照样逾期 group");
  assert.equal(overdueStateOf(s, s.duties.get(n.id + "@" + "human:" + Hu.id)!, 121 * MIN, O).overdue, true, "看板口径同样超时");
  // 到 humanMaxReminds 后按 humanCloseMs 收账
  const oc = { ...O, humanMaxReminds: 1, humanCloseMs: 60 * MIN };
  assert.deepEqual(overdueDue(s, 121 * MIN, oc).filter((h) => h.holder.kind === "human").map((h) => h.level), ["group"], "第 1 次 (也是最后一次)");
  daemonRow(s, groupSysOf(Hu.id), 121 * MIN, n.id);
  assert.deepEqual(overdueDue(s, 181 * MIN, oc).filter((h) => h.holder.kind === "human").map((h) => h.level), ["close"], "宽限过完 → close");
}

// 僵尸账升级: wizard 名下 duty 在普通 group 之后空闲满 zombieMs 再落一行 (按 zombieMs 重复), 不永久静默
{
  const { s, ask } = mk();
  const zO = { ...O, zombieMs: 1440 * MIN };
  const r = daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  seen(s, B, r.seq);
  daemonRow(s, groupSysOf(B.id), 131 * MIN, ask.id);
  assert.deepEqual(levels(s, 999 * MIN, zO), [], "还没到 zombieMs");
  const zh = overdueDue(s, 1440 * MIN, zO).filter((h) => h.duty.msg === ask.id);
  assert.deepEqual(zh.map((h) => h.level + ":" + !!h.zombie), ["group:true"], "到 zombieMs → 僵尸升级行");
  daemonRow(s, zombieSysOf(B.id), 1441 * MIN, ask.id);
  assert.equal(overdueDue(s, 2000 * MIN, zO).filter((h) => h.zombie).length, 0, "同一间隔内不重复");
  assert.equal(overdueDue(s, 1441 * MIN + 1440 * MIN, zO).filter((h) => h.zombie).length, 1, "再过一个 zombieMs 再落一行");
  // zombieMs 0 = 关
  assert.equal(overdueDue(s, 1441 * MIN + 1440 * MIN, { ...O, zombieMs: 0 }).filter((h) => h.zombie).length, 0, "0 = 关");
}

const dir = mkdtempSync(join(tmpdir(), "room-overdue-"));
const store = openRoomStore(dir);
let clock = 1_000_000;
const names: Record<string, { target: string; name: string }> = {
  [uid(1)]: { target: "chat:wrG", name: "lead" },
  [uid(2)]: { target: "chat:wrG#b", name: "b" },
};
const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (names[w.id]?.name ?? w.id) : w.id);
const log = { info: () => {}, warn: () => {}, child: () => log } as never;
const hub = createRoomHub({
  store, log, now: () => clock, wizardOf: (u) => names[u], nameOf,
  roomLabel: (r) => r, mirror: async () => true, live: async () => false, idle: async () => true,
  interrupt: async () => {}, paste: async () => "ok",
});
store.ensure("chat:wrG", { at: 1, kind: "wecom-group", by: DAEMON });
hub.write("chat:wrG", [{ op: "join", at: 1, room: "chat:wrG", who: A, ord: 1, via: "founder", by: DAEMON }]);
const dm = "adhoc:g2";
store.ensure(dm, { at: 1, kind: "adhoc", by: DAEMON });
hub.write(dm, [
  { op: "join", at: 1, room: dm, who: A, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room: dm, who: B, ord: 2, via: "spawn", by: A },
]);
const ask = hub.append(dm, { author: A, kind: "ask", origin: "tool", to: [B], text: "改 x" });
assert.ok(ask.ok);
const id = ask.ok ? ask.row.id : "";
const askAt = ask.ok ? ask.row.at : 0;
const failRooms = new Set<string>();
const mkScan = (over: { remindMin?: number; isBusy?: (u: string) => Promise<boolean> | boolean; isParked?: (u: string) => Promise<boolean | "card" | "prompt"> | boolean | "card" | "prompt" } = {}) => createOverdueScan({
  log, now: () => clock, thresholds: () => ({ remindMin: over.remindMin ?? 60, groupMin: 120 }), rooms: store.ids,
  stateOf: (r) => store.get(r),
  append: (r, d, extra) => { if (failRooms.has(r)) throw new Error("corrupt"); return hub.append(r, d, extra); },
  wizardOf: (u) => names[u], nameOf, roomLabel: (r) => r,
  ...(over.isBusy ? { isBusy: over.isBusy } : {}),
  ...(over.isParked ? { isParked: over.isParked } : {}),
});
const scan = mkScan();
const Z = { remind: 0, group: 0, mirrored: 0 };
const remindsIn = (room: string): number => store.get(room)!.msgs.filter((m) => m.sys === "overdue-remind").length;
clock = askAt + 30 * MIN;
assert.deepEqual(await scan.scan(), Z);
clock = askAt + 61 * MIN;
assert.deepEqual(await scan.scan(), { ...Z, remind: 1 });
const trig = store.get(dm)!.msgs.find((m) => m.sys === "overdue-remind")!;
assert.equal(trig.kind, "trigger");
assert.deepEqual(trig.re, [id]);
assert.ok(trig.wake.includes(uid(2)), "trigger 唤醒处理人");
assert.deepEqual(await scan.scan(), Z, "不重复");
// ① remind 还没被读到 (游标未越过): 120 分钟也不报 group
clock = askAt + 121 * MIN;
assert.deepEqual(await scan.scan(), Z, "B 没读到 remind → group 等着");
store.append(dm, [{ op: "seen", at: clock, room: dm, who: B, seq: trig.seq }]);
assert.deepEqual(await scan.scan(), { ...Z, group: 1, mirrored: 1 });
const g = store.get(dm)!.msgs.find((m) => m.sys?.startsWith("overdue-group"))!;
assert.equal(g.kind, "system");
assert.deepEqual(g.wake, [], "group 行不唤醒任何人");
const home = store.get("chat:wrG")!.msgs.find((m) => m.sys === "overdue-group")!;
assert.ok(home, "home 群有通知行");
assert.deepEqual(home.wake, []);
assert.match(home.text, /\.b 名下 .* \(来自 \.lead, 在 adhoc:g2\) 已 121 分钟/);
assert.deepEqual(await scan.scan(), Z, "group 也不重复");
// 重新 new 一个 scan 实例 (等于 daemon 重启): 去重在账本里, 不重复
assert.deepEqual(await mkScan().scan(), Z, "新实例不重复");

// ② 唤醒预算用尽 (10 分钟内 20 次): remind 仍然真的唤醒
{
  const r2 = "adhoc:g3";
  store.ensure(r2, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r2, [
    { op: "join", at: 1, room: r2, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r2, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const base = clock;
  const k = hub.append(r2, { author: A, kind: "ask", origin: "tool", to: [B], text: "预算" });
  assert.ok(k.ok);
  for (let i = 0; i < 25; i++) hub.append(r2, { author: A, kind: "say", origin: "tool", to: [B], text: "噪音 " + i });
  clock = base + 61 * MIN;
  await mkScan().scan();
  const t2 = store.get(r2)!.msgs.find((m) => m.sys === "overdue-remind")!;
  assert.ok(t2 && t2.wake.includes(uid(2)), "预算用尽 remind 也带 wake");
}

// ③ 失败隔离: 一个 room 抛错不饿死别的 room (坏的 room 先于好的); 绑定 room 的 group 只记一行不走 home
{
  const bound = "chat:wrG";
  const k = hub.append(bound, { author: A, kind: "ask", origin: "tool", to: [A], text: "自己" });
  void k;
  const bad = "adhoc:bad";
  store.ensure(bad, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(bad, [
    { op: "join", at: 1, room: bad, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: bad, who: B, ord: 2, via: "spawn", by: A },
  ]);
  hub.append(bad, { author: A, kind: "ask", origin: "tool", to: [B], text: "坏账" });
  failRooms.add(bad);
  const before = store.get(dm)!.msgs.length;
  clock += 300 * MIN;
  const out = await mkScan().scan();
  assert.ok(out.remind >= 1, "好 room 的 duty 照常处理: " + JSON.stringify(out));
  assert.ok(store.get(dm)!.msgs.length >= before);
  failRooms.clear();
}
{
  // 绑定 room: 人在群里 @ wizard → 人话 duty; group 行只在本 room 记一行
  const bound = "chat:wrH";
  names[uid(5)] = { target: "chat:wrH", name: "h" };
  const E = W(uid(5));
  store.ensure(bound, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(bound, [{ op: "join", at: 1, room: bound, who: E, ord: 1, via: "founder", by: DAEMON }]);
  hub.append(bound, { author: { kind: "human", id: "user:u1" }, kind: "say", origin: "inbound", text: "在吗" });
  const sc = mkScan();
  clock += 61 * MIN;
  await sc.scan();
  const tr = store.get(bound)!.msgs.find((m) => m.sys === "overdue-remind")!;
  assert.ok(tr, "绑定 room 的人话 duty 也提醒");
  store.append(bound, [{ op: "seen", at: clock, room: bound, who: E, seq: tr.seq }]);
  clock += 61 * MIN;
  // 只数「来自本 room」的 home 通知 (文本带「在 chat:wrH」): home 群还会收到别的非绑定 room 的升级行,
  // 唤醒泵每 uid 独立 lane 后 remind 更早被 seen, 那些 room 的 group 级可能恰好落在这一轮 scan 里。
  const homeNotices = (): number => store.get("chat:wrG")!.msgs.filter((m) => m.sys === "overdue-group" && m.text.includes("在 chat:wrH")).length;
  const homeBefore = homeNotices();
  // 只看本 room: scan 现在会 await (探忙), 期间 hub 的泵可能把别的 room 的提醒投出去 → 那边的
  // group 级是否触发取决于投递时刻, 不是这条用例要断言的东西。
  const out2 = await sc.scan();
  assert.equal(out2.remind, 0, "没有新的 remind");
  assert.equal(store.get(bound)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).length, 1);
  assert.equal(homeNotices(), homeBefore, "绑定 room 不走 home 群");
}
// ⑦ progress 与普通 duty 同一套阈值 (3 分钟): progress 只把计时推到自己那一行, 不豁免、不单独计时
{
  const r = "adhoc:p3";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", to: [B], text: "进度账" });
  assert.ok(k.ok);
  const sc3 = mkScan({ remindMin: 3 });
  clock += 10 * MIN;
  hub.append(r, { author: B, kind: "reply", re: [k.ok ? k.row.id : ""], status: "progress", statusGiven: true, text: "做着" });
  const progAt = clock;
  clock = progAt + 2 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(r), 0, "progress 后 2 分钟不催");
  clock = progAt + 3 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(r), 1, "progress duty 满 3 分钟照催");
}
// ⑧ 处理人忙 (跑着这一轮 / 停在审批框上) 不催; 闲下来下一轮再催; 探不出来当忙
{
  const mkAskRoom = (id: string): string => {
    store.ensure(id, { at: 1, kind: "adhoc", by: DAEMON });
    hub.write(id, [
      { op: "join", at: 1, room: id, who: A, ord: 1, via: "founder", by: DAEMON },
      { op: "join", at: 2, room: id, who: B, ord: 2, via: "spawn", by: A },
    ]);
    hub.append(id, { author: A, kind: "ask", to: [B], text: "忙不忙" });
    return id;
  };
  const rBusy = mkAskRoom("adhoc:busy1");
  clock += 3 * MIN;
  await mkScan({ remindMin: 3, isBusy: async () => true }).scan();
  assert.equal(remindsIn(rBusy), 0, "处理人忙 → 不催");
  await mkScan({ remindMin: 3, isBusy: async () => false }).scan();
  assert.equal(remindsIn(rBusy), 1, "闲下来 → 催");
  const rErr = mkAskRoom("adhoc:busy2");
  clock += 3 * MIN;
  await mkScan({ remindMin: 3, isBusy: async () => { throw new Error("tmux 挂了"); } }).scan();
  assert.equal(remindsIn(rErr), 0, "探不出来当忙, 这一轮不催");
}
// ⑨ 跨 room 的下游未关 → 只催下游; 下游关了才催上游 (「执行者已 done、上游没转告人」)
{
  names[uid(3)] = { target: "chat:wrG#c", name: "c" };
  const parent = "adhoc:pchain", childRoom = "adhoc:cchain";
  store.ensure(parent, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(parent, [
    { op: "join", at: 1, room: parent, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: parent, who: B, ord: 2, via: "spawn", by: A },
  ]);
  store.ensure(childRoom, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(childRoom, [
    { op: "join", at: 1, room: childRoom, who: B, ord: 1, via: "spawn", by: A },
    { op: "join", at: 2, room: childRoom, who: C, ord: 2, via: "spawn", by: B },
  ]);
  const up = hub.append(parent, { author: A, kind: "ask", to: [B], text: "上游" });
  assert.ok(up.ok);
  const down = hub.append(childRoom, { author: B, kind: "task", to: [C], for: up.ok ? up.row.id : "", text: "下游" });
  assert.ok(down.ok);
  const sc3 = mkScan({ remindMin: 3 });
  clock += 3 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(childRoom), 1, "先催下游的处理人");
  assert.equal(remindsIn(parent), 0, "下游还开着 → 不催上游");
  hub.append(childRoom, { author: C, kind: "reply", re: [down.ok ? down.row.id : ""], status: "done", text: "交付了" });
  const doneAt = clock;
  clock = doneAt + 2 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(parent), 0, "下游刚关, 上游重新计时");
  clock = doneAt + 3 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(parent), 1, "下游都关了 → 催上游把结果转告人");
}
// ⑥ 派出去的子件 (for 血缘, 可跨 room) 的活动也算 holder 的活动
{
  const dm = (name: string, ms: Who[]) => mkRoom("dm:" + name, ms);
  const { s, ask } = mk(); // A 问 B (room adhoc:x)
  const child = dm("c1", [B, C]);
  const task = say(child, { author: B, kind: "task", to: [C], for: ask.id, text: "子件" }, { now: 10 * MIN });
  const lv = (now: number, states: S[] = [s, child]) => overdueDue(s, now, O, undefined, buildDescendantActivity(states)).map((h) => h.holder.id.slice(-1) + ":" + h.level);
  assert.deepEqual(lv(69 * MIN), [], "派出子件那一刻起算 (子行 at = 10min)");
  assert.deepEqual(lv(70 * MIN), ["2:remind"], "子件也静止满 60 分钟 → 照常提醒");
  assert.deepEqual(levels(s, 70 * MIN), ["2:remind"], "不传索引 = 旧行为");
  say(child, { author: C, kind: "reply", re: [task.id], status: "progress", statusGiven: true, text: "在做" }, { now: 50 * MIN });
  assert.deepEqual(lv(109 * MIN), [], "子件 progress (非 daemon 行) 是活动");
  assert.deepEqual(lv(110 * MIN), ["2:remind"], "子件静止超时后照常");
  daemonRow(child, "overdue-remind", 100 * MIN, task.id, [C]);
  assert.deepEqual(lv(110 * MIN), ["2:remind"], "子件 room 里 daemon 的提醒不算活动");
  say(child, { author: C, kind: "reply", re: [task.id], status: "done", text: "好了" }, { now: 130 * MIN });
  assert.deepEqual(lv(189 * MIN), [], "子件 done 关账那一刻也算活动, 计时从这里重来");
  assert.deepEqual(lv(190 * MIN), ["2:remind"], "轮到 holder 收口: 60 分钟后再提醒");
}
{
  // 孙辈传递: B → C (for ask) → D (for C 的 task)
  const D = W(uid(4));
  const { s, ask } = mk();
  const r1 = mkRoom("dm:c", [B, C]), r2 = mkRoom("dm:d", [C, D]);
  const t1 = say(r1, { author: B, kind: "task", to: [C], for: ask.id, text: "子" }, { now: 5 * MIN });
  const t2 = say(r2, { author: C, kind: "task", to: [D], for: t1.id, text: "孙" }, { now: 6 * MIN });
  const at = (states: S[], now: number) => overdueDue(s, now, O, undefined, buildDescendantActivity(states)).length;
  assert.equal(at([s, r1, r2], 67 * MIN), 1, "孙辈静止 → 提醒");
  say(r2, { author: D, kind: "reply", re: [t2.id], status: "progress", statusGiven: true, text: "孙在做" }, { now: 60 * MIN });
  assert.equal(at([s, r1, r2], 67 * MIN), 0, "孙辈的活动沿血缘传到最上面的 duty");
  assert.equal(at([s, r1], 67 * MIN), 1, "索引里没有孙辈所在 room → 看不到");
  // 深度上限: 链长 7 的最深一环不再向上传
  const rooms = Array.from({ length: 7 }, (_, i) => mkRoom("dm:deep" + i, [B, C]));
  const rows: MsgRow[] = [];
  rooms.forEach((r, i) => rows.push(say(r, { author: B, kind: "task", to: [C], for: i === 0 ? ask.id : rows[i - 1]!.id, text: "链" + i }, { now: 1 * MIN })));
  say(rooms[6]!, { author: C, kind: "reply", re: [rows[6]!.id], status: "progress", statusGiven: true, text: "最深" }, { now: 100 * MIN });
  assert.equal(at([s, ...rooms], 67 * MIN), 1, "超过深度上限 (5) 的远孙辈不再算");
}
{
  // for 写的是名字: 没有任何 msg id 命中它, 忽略; for 成环不死循环
  const { s, ask } = mk();
  const r1 = mkRoom("dm:n", [B, C]);
  say(r1, { author: B, kind: "task", to: [C], for: ".OliveOwen", text: "名字" }, { now: 50 * MIN });
  assert.equal(overdueDue(s, 65 * MIN, O, undefined, buildDescendantActivity([s, r1])).length, 1, "for 是名字 → 不影响");
  const act = buildDescendantActivity([s, r1]);
  assert.equal(act("没有这条"), 0);
  assert.equal(act(ask.id), 0, "没人派出子件 → 0");
}
// ⑦ 递归式: 下游还开着只催下游 (叶子), 上游压住; 下游关掉后上游才按自己的空闲时长收提醒
{
  const { s, ask } = mk(); // A → B
  const child = mkRoom("dm:leaf", [B, C]);
  const task = say(child, { author: B, kind: "task", to: [C], for: ask.id, text: "下游" }, { now: 1 * MIN });
  const O3 = { remindMs: 3 * MIN, groupMs: 120 * MIN };
  const lv = (now: number) => {
    const states = [s, child];
    const open = buildOpenChildDuties(states);
    const idx = buildDescendantActivity(states);
    return [
      ...overdueDue(s, now, O3, undefined, idx, open).map((h) => "p:" + h.holder.id.slice(-1)),
      ...overdueDue(child, now, O3, undefined, idx, open).map((h) => "c:" + h.holder.id.slice(-1)),
    ];
  };
  assert.deepEqual(lv(4 * MIN), ["c:3"], "下游先收, 上游被压住");
  assert.deepEqual(lv(10 * MIN), ["c:3"], "同一空闲周期不重复催; 上游仍压着");
  say(child, { author: C, kind: "reply", re: [task.id], status: "done", text: "好" }, { now: 11 * MIN });
  assert.deepEqual(lv(13 * MIN), [], "下游刚关 (关账那一刻是活动), 上游重新计时");
  assert.deepEqual(lv(14 * MIN), ["p:2"], "下游都关了 → 催上游");
  // 孤儿下游 (处理人不在册) 不拦上游: 催不动它, 再压住上游整条链就静默了
  const { s: s2, ask: ask2 } = mk();
  const orphan = mkRoom("dm:orphan", [B, C]);
  say(orphan, { author: B, kind: "task", to: [C], for: ask2.id, text: "孤儿" }, { now: 1 * MIN });
  assert.equal(buildOpenChildDuties([s2, orphan])(ask2.id), true);
  assert.equal(buildOpenChildDuties([s2, orphan], (u) => u !== C.id)(ask2.id), false, "处理人不在册 → 不算拦住");
}
// ⑧ 依赖链叶子 (after / for): 多级链只催最底层叶子; 上游等待中两级都不催 (含 group);
//    链上环节关账后上游逐级解封; 环 / 找不到叶子时终止在 group 可见行, 不死循环也不静默。
{
  const D = W(uid(4));
  const s = mkRoom("adhoc:chain", [A, B, C, D]);
  const askD = say(s, { author: A, kind: "ask", to: [D], text: "叶子" }, { now: 0 });
  const askC = say(s, { author: A, kind: "ask", to: [C], after: [askD.id], text: "等 D" }, { now: 0 });
  const askB = say(s, { author: A, kind: "ask", to: [B], after: [askC.id], text: "等 C" }, { now: 0 });
  const lv = (a: S, now: number, leaf = buildDependencyLeaf([a]), closed = buildClosedDone([a])) =>
    overdueDue(a, now, O, undefined, undefined, undefined, closed, undefined, undefined, leaf)
      .map((h) => h.holder.id.slice(-1) + ":" + h.level);
  const leaf0 = buildDependencyLeaf([s]);
  assert.equal(leaf0(askB.id), true, "B 等 C 等 D (叶子)");
  assert.equal(leaf0(askC.id), true, "C 等 D (叶子)");
  assert.equal(leaf0(askD.id), false, "叶子自己没有未结依赖");
  assert.deepEqual(lv(s, 61 * MIN, leaf0), ["4:remind"], "只催叶子 D; B/C 都不催");
  assert.deepEqual(lv(s, 125 * MIN, leaf0), ["4:remind"], "B/C 等待中连 group 也不落 (D 仍未回)");
  // 叶子关账 → 上一级变成叶子, 再上一级继续压住
  say(s, { author: D, kind: "reply", re: [askD.id], status: "done", statusGiven: true, text: "好" }, { now: 5 * MIN });
  const leaf1 = buildDependencyLeaf([s]);
  assert.equal(leaf1(askC.id), false, "D 关了 → C 自己是叶子 (不再等别人)");
  assert.equal(leaf1(askB.id), true, "B 仍等 C 这个叶子");
  assert.deepEqual(lv(s, 66 * MIN, leaf1), ["3:remind"], "只催 C, B 仍等 C");
  say(s, { author: C, kind: "reply", re: [askC.id], status: "done", statusGiven: true, text: "好" }, { now: 70 * MIN });
  const leaf2 = buildDependencyLeaf([s]);
  assert.equal(leaf2(askB.id), false, "C 关了 → B 自己是叶子");
  assert.deepEqual(lv(s, 131 * MIN, leaf2), ["2:remind"], "C 关了 → B 解封被催");
}
{
  // for 血缘: 中间子件关账 (链断) → 上游重新被催; 孤儿子件 (催不动) → 找不到叶子, 上游照常催
  const s = mkRoom("adhoc:forchain", [A, B, C]);
  const p = say(s, { author: A, kind: "ask", to: [B], text: "父" }, { now: 0 });
  const c1 = say(s, { author: B, kind: "task", to: [C], for: p.id, text: "子" }, { now: 1 * MIN });
  assert.equal(buildDependencyLeaf([s])(p.id), true, "子件 C 还开着");
  const hits = (now: number, a = s, known?: (u: string) => boolean) =>
    overdueDue(a, now, O, known, undefined, undefined, buildClosedDone([a]), undefined, undefined, buildDependencyLeaf([a], known))
      .map((h) => h.holder.id.slice(-1) + ":" + h.level);
  assert.deepEqual(hits(70 * MIN), ["3:remind"], "只催子件 C, 父 B 压住");
  say(s, { author: B, kind: "reply", re: [c1.id], status: "canceled", statusGiven: true, text: "取消子件" }, { now: 5 * MIN });
  assert.equal(buildDependencyLeaf([s])(p.id), false, "中间子件已关 → 链断, 不再是等待");
  assert.deepEqual(hits(70 * MIN), ["2:remind"], "父解封被催 (子已关)");
  // 孤儿子件 (处理人不在册, 催不动): 找不到叶子 → 上游照常催 (不会整条链静默)
  const s2 = mkRoom("adhoc:orphanchain", [A, B, C]);
  const p2 = say(s2, { author: A, kind: "ask", to: [B], text: "父2" }, { now: 0 });
  say(s2, { author: B, kind: "task", to: [C], for: p2.id, text: "孤儿" }, { now: 1 * MIN });
  assert.equal(buildDependencyLeaf([s2], (u) => u !== C.id)(p2.id), false, "孤儿叶子不可催");
  assert.deepEqual(hits(70 * MIN, s2, (u) => u !== C.id), ["2:remind"], "找不到叶子: 上游照常催");
}
{
  // 环: after 互指; 无叶子 → remind 仍被压住 (不催等别人的人), group 照落一行可见, 且不会死循环
  const s = mkRoom("adhoc:cycle", [A, B, C]);
  const cyc = (id: string, to: Who, after: string[]) => applyOp(s, {
    op: "msg", at: 1 * MIN, room: s.id, id, seq: s.seq + 1, author: A, ord: 1, speak: "say",
    kind: "ask", text: "t", to: [to], after, wake: [], origin: "tool",
  } as MsgRow);
  cyc("cyc1", B, ["cyc2"]);
  cyc("cyc2", C, ["cyc1"]);
  const leaf = buildDependencyLeaf([s]);
  assert.equal(leaf("cyc1"), false, "环上没有叶子 (终止, 不死循环)");
  assert.equal(leaf("cyc2"), false);
  const closed = buildClosedDone([s]);
  const lv = (now: number) => overdueDue(s, now, O, undefined, undefined, undefined, closed, undefined, undefined, leaf)
    .map((h) => h.holder.id.slice(-1) + ":" + h.level).sort();
  assert.deepEqual(lv(62 * MIN), [], "环: 不到 group 阈值不落 (remind 被压住)");
  assert.deepEqual(lv(122 * MIN), ["2:group", "3:group"], "环找不到叶子: 终止为 group 可见行, 不静默");
}
// ── P2 球在别处 (ballElsewhere) / P3 退避 + 上限 ─────────────────────────────
const need = { kind: "reply" as const, status: "need" as const, statusGiven: true, origin: "tool" as const };
const prog = (s: S, ask: MsgRow, at: number): void => { say(s, { author: B, kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "在做" }, { now: at * MIN }); };
// 对 wizard 提问者的 need: 球在提问者手里, 不催 remind; group 照旧 (防互 need 死锁); 提问者回话后球回到 holder, 照催
{
  const { s, ask } = mk();
  say(s, { author: B, ...need, re: [ask.id], text: "要你补一个信息" }, { now: 5 * MIN });
  assert.deepEqual(levels(s, 66 * MIN), [], "最后一句是 need、提问者没回 → 不催 remind");
  assert.deepEqual(levels(s, 124 * MIN), [], "group 还没到 groupMs (距 need 120 分钟)");
  assert.deepEqual(levels(s, 125 * MIN), ["2:group"], "group 照旧按 groupMs: 防两个 wizard 互 need 静默死锁");
  daemonRow(s, groupSysOf(B.id), 126 * MIN, ask.id);
  assert.deepEqual(levels(s, 999 * MIN), [], "group 给过不再给, 也始终没有 remind");
  say(s, { author: A, kind: "say", re: [ask.id], text: "补上了" }, { now: 130 * MIN });
  assert.deepEqual(levels(s, 189 * MIN), [], "提问者回话是活动: 重新计时");
  assert.deepEqual(levels(s, 190 * MIN), ["2:remind"], "球回到 holder → 照催");
}
// 提问者用新 ask 续派 (不 re 旧账): 球已回到 holder 手里, 旧账不能被永久当成「球在对方」而只剩 group
{
  const { s, ask } = mk();
  say(s, { author: B, ...need, re: [ask.id], text: "落点要确认" }, { now: 5 * MIN });
  assert.deepEqual(levels(s, 70 * MIN), [], "提问者没回 → 不催 remind");
  const ask2 = say(s, { author: A, kind: "ask", to: [B], text: "确认，按此 push" }, { now: 6 * MIN });
  say(s, { author: B, kind: "reply", re: [ask2.id], status: "done", statusGiven: true, text: "推完了" }, { now: 7 * MIN });
  assert.deepEqual(levels(s, 67 * MIN), ["2:remind"], "新 ask 已回应 need → 旧账照催 (即使新 ask 已关账)");
  assert.deepEqual(levels(s, 67 * MIN).filter((x) => x.startsWith("2:")), ["2:remind"], "只催旧账; 新 ask 已关");
}
// 提问者 re 那句 need 行 (不 re 原账) 也算回应: 球回到 holder
{
  const { s, ask } = mk();
  const nr = say(s, { author: B, ...need, re: [ask.id], text: "落点要确认" }, { now: 5 * MIN });
  say(s, { author: A, kind: "say", re: [nr.id], text: "按 A 落点" }, { now: 35 * MIN });
  assert.deepEqual(levels(s, 100 * MIN), ["2:remind"], "回应 need 行 → 催旧账");
}
// 前置 after 未满足: holder 还没轮到, 不催 remind; 满足后照催
{
  const s = mkRoom("adhoc:x", [A, B, C]);
  const ask1 = say(s, { author: A, kind: "ask", to: [C], text: "前置" }, { now: 0 });
  const ask2 = say(s, { author: A, kind: "ask", to: [B], after: [ask1.id], text: "等前置" }, { now: 0 });
  const lv = (now: number, done: boolean) => overdueDue(s, now, O, undefined, undefined, undefined, () => done).filter((h) => h.duty.msg === ask2.id).map((h) => h.level);
  assert.deepEqual(lv(70 * MIN, false), [], "after 未满足 → 不催");
  assert.deepEqual(lv(70 * MIN, true), ["remind"], "after 满足 → 照催");
  assert.equal(buildClosedDone([s])(ask1.id), false);
  say(s, { author: C, kind: "reply", re: [ask1.id], status: "done", statusGiven: true, text: "好" }, { now: 10 * MIN });
  assert.equal(buildClosedDone([s])(ask1.id), true, "buildClosedDone 认 done 关账");
}
// P3 退避: 催一次只换来 progress → 间隔翻倍 (60→120→240); 到 maxReminds (2) 后不再 remind, 落一次 group (exhausted)
{
  const { s, ask } = mk();
  daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  prog(s, ask, 62);
  assert.deepEqual(levels(s, 62 * MIN + 119 * MIN), [], "第 2 次间隔 = 60×2");
  assert.deepEqual(levels(s, 62 * MIN + 120 * MIN), ["2:remind"]);
  daemonRow(s, "overdue-remind", 183 * MIN, ask.id, [B]);
  prog(s, ask, 184);
  const hits = (now: number) => overdueDue(s, now, O);
  assert.deepEqual(hits(184 * MIN + 239 * MIN).filter((h) => h.level === "remind"), [], "连催 2 次只换来 progress → 不再 remind (哪怕过了 240 分钟)");
  assert.deepEqual(hits(184 * MIN + 119 * MIN), [], "group 还没到 min(groupMs, 下次间隔)");
  const g = hits(184 * MIN + 120 * MIN);
  assert.deepEqual(g.map((h) => h.level + ":" + h.exhausted + ":" + h.reminds), ["group:true:2"], "改落一次 group, 标 exhausted");
  daemonRow(s, groupSysOf(B.id), 305 * MIN, ask.id);
  prog(s, ask, 310); // 又一句 progress 把 last 往后推, 但 group 去重按锚点: 不再落第二行
  assert.deepEqual(hits(310 * MIN + 999 * MIN), [], "到上限后只落一次 (progress 不重开)");
  // 实质行 (提问者补充 / holder 的 need) 重置锚点: 又从 remindMin 起算
  say(s, { author: A, kind: "say", re: [ask.id], text: "换个方向" }, { now: 400 * MIN });
  assert.deepEqual(levels(s, 459 * MIN), []);
  assert.deepEqual(levels(s, 460 * MIN), ["2:remind"], "锚点重置 → 第 1 次间隔 = remindMin");
}
// 配置: backoff 1 = 不退避; maxReminds 0 = 不设上限; backoff 3 = 60→180
{
  const { s, ask } = mk();
  daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  prog(s, ask, 62);
  daemonRow(s, "overdue-remind", 123 * MIN, ask.id, [B]);
  prog(s, ask, 124);
  assert.deepEqual(levels(s, 124 * MIN + 60 * MIN, { ...O, backoff: 1, maxReminds: 0 }), ["2:remind"], "backoff 1 + maxReminds 0 = 老行为: 每次 progress 后 remindMin 再催");
  assert.deepEqual(levels(s, 124 * MIN + 60 * MIN, { ...O, backoff: 1 }), ["2:group"], "backoff 1 但 maxReminds 2: 已催 2 次 → 不再 remind, 改落 group (min(groupMs, 下次间隔 60))");
  assert.deepEqual(levels(s, 124 * MIN + 540 * MIN, { ...O, backoff: 3, maxReminds: 0 }), ["2:remind"], "maxReminds 0: 无上限, backoff 3 的第 3 次间隔 = 540");
  assert.deepEqual(levels(s, 124 * MIN + 539 * MIN, { ...O, backoff: 3, maxReminds: 0 }), [], "还差 1 分钟 (60×3²=540)");
}
// daemon 扫描: 催满 maxReminds 次后落一行「球可能不在 .b 手里」(非绑定 room 同样转 home 群), 不唤醒
{
  const r = "adhoc:bk";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", to: [B], text: "退避账" });
  assert.ok(k.ok);
  const kid = k.ok ? k.row.id : "";
  const sc = mkScan({ remindMin: 3 });
  let pn = 0; // 同作者同正文会被 judge 判重, 每句不同
  const progress = () => hub.append(r, { author: B, kind: "reply", re: [kid], status: "progress", statusGiven: true, text: "做着 " + ++pn });
  const homeBefore = store.get("chat:wrG")!.msgs.filter((m) => m.sys === "overdue-group").length;
  clock += 3 * MIN; assert.equal((await sc.scan()).remind, 1, "第 1 次: remindMin");
  progress(); clock += 5 * MIN; assert.equal((await sc.scan()).remind, 0, "第 2 次间隔翻倍 (6), 5 分钟不到");
  clock += 1 * MIN; assert.equal((await sc.scan()).remind, 1, "第 2 次: 6 分钟");
  progress(); clock += 11 * MIN; assert.deepEqual(await sc.scan(), Z, "已催 2 次: 不再 remind, group 也还没到 min(120, 12)");
  clock += 1 * MIN;
  assert.deepEqual(await sc.scan(), { ...Z, group: 1, mirrored: 1 });
  const gx = store.get(r)!.msgs.find((m) => m.sys?.startsWith("overdue-group") && m.text.includes("球可能不在"))!;
  assert.match(gx.text, /球可能不在 \.b 手里: .* 已提醒 2 次, 每次只回了 progress/);
  assert.deepEqual(gx.wake, [], "不唤醒 holder");
  assert.equal(store.get("chat:wrG")!.msgs.filter((m) => m.sys === "overdue-group").length, homeBefore + 1, "转 home 群让人看见");
  progress(); clock += 999 * MIN;
  await sc.scan(); // 别的 room 的老账也会在这么久后落自己的行, 只看本 room
  assert.equal(remindsIn(r), 2, "再久也不再 remind");
  assert.equal(store.get(r)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).length, 1, "到上限只落一次 group");
}
// P0-2: 处理人与提问者都没有 home 群 (目标不在任何已建账本的绑定 room) 时, 非绑定 room 的
// 逾期升级回落 cfg.defaultChat —— 否则人永远看不见。
{
  const X = W(uid(7)), Y = W(uid(8));
  const r = "adhoc:fb";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: X, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: Y, ord: 2, via: "spawn", by: X },
  ]);
  const localNames: Record<string, { target: string; name: string }> = {
    [X.id]: { target: "chat:wrNoHome#x", name: "x" },
    [Y.id]: { target: "chat:wrNoHome#y", name: "y" },
  };
  const localName = (w: Who): string => (w.kind === "wizard" ? "." + (localNames[w.id]?.name ?? w.id) : w.id);
  const a = hub.append(r, { author: X, kind: "ask", to: [Y], text: "没人可见的活" });
  assert.ok(a.ok);
  clock = a.row.at + 61 * MIN;
  const local = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 60, groupMin: 120 }), rooms: () => [r],
    stateOf: (id) => store.get(id),
    append: (id, d, extra) => hub.append(id, d, extra),
    wizardOf: (u) => localNames[u],
    nameOf: localName, roomLabel: (id) => id,
    defaultChat: () => "chat:wrG",
  });
  assert.deepEqual(await local.scan(), { remind: 1, group: 0, mirrored: 0 }, "先 remind");
  const trig = store.get(r)!.msgs.find((m) => m.sys === "overdue-remind")!;
  store.append(r, [{ op: "seen", at: clock, room: r, who: Y, seq: trig.seq }]);
  clock = a.row.at + 121 * MIN;
  const out = await local.scan();
  assert.deepEqual(out, { remind: 0, group: 1, mirrored: 1 });
  const home = store.get("chat:wrG")!.msgs.filter((m) => m.sys === "overdue-group" && m.text.includes("在 adhoc:fb)"));
  assert.equal(home.length, 1, "回落默认聊天 (绑定的 home 群) 让人看见");
  assert.match(home[0]!.text, /\.y 名下/);
}
// 人名下的 duty (daemon): 每行都是不唤醒的 system 行, 标「第 k 次」; 非绑定 room 每次都转 home 群;
// 到 humanMaxReminds (缺省 3) 后不再提醒; 人回话关账
{
  const r = "adhoc:human";
  const Hu = H("user:u9");
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: Hu, ord: 2, via: "invite", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", origin: "tool", to: [Hu], text: "请人确认" });
  assert.ok(k.ok);
  const kid = k.ok ? k.row.id : "";
  const at0 = k.ok ? k.row.at : clock;
  const rows = (): MsgRow[] => store.get(r)!.msgs.filter((m) => (m.re ?? []).includes(kid));
  const homeRows = (): MsgRow[] => store.get("chat:wrG")!.msgs.filter((m) => m.text.includes(kid) && m.sys === "overdue-group");
  const sc = mkScan();
  clock = at0 + 121 * MIN;
  await sc.scan();
  assert.equal(rows().length, 1, "第 1 次");
  assert.match(rows()[0]!.text, /第 1 次提醒/);
  assert.deepEqual(rows()[0]!.wake, [], "不唤醒谁");
  assert.equal(homeRows().length, 1, "非绑定 room 转 home 群");
  clock = at0 + 361 * MIN;
  await sc.scan();
  assert.equal(rows().length, 2, "第 2 次 (距第 1 条 120×2 分钟)");
  assert.match(rows()[1]!.text, /第 2 次提醒/);
  clock = at0 + 840 * MIN;
  await sc.scan();
  assert.equal(rows().length, 2, "第 3 次还没到 (361 + 120×4 = 841)");
  clock = at0 + 841 * MIN;
  await sc.scan();
  assert.equal(rows().length, 3, "第 3 次 = 缺省上限");
  assert.match(rows()[2]!.text, /这是最后一次提醒/);
  clock = at0 + 9999 * MIN;
  await sc.scan();
  assert.equal(rows().length, 3, "到上限后不再提醒");
  assert.equal(homeRows().length, 3, "home 群同样最多 3 行");
  // 人回话 (关账), 之后不再有任何行
  hub.append(r, { author: Hu, kind: "say", origin: "inbound", text: "收到, 我确认" });
  const n2 = rows().length;
  clock += 9999 * MIN;
  await sc.scan();
  assert.equal(rows().length, n2, "关账后不再提醒");
}

// 僵尸账升级 (daemon): 普通 group 之后空闲满 zombieMin 再落一行 sys overdue-zombie@<uid>, 不唤醒
{
  const r = "adhoc:zombie";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", to: [B], text: "僵尸" });
  assert.ok(k.ok);
  const kid = k.ok ? k.row.id : "";
  const base = k.ok ? k.row.at : clock;
  const local = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 60, groupMin: 120, zombieMin: 1440 }), rooms: () => [r],
    stateOf: (id) => store.get(id), append: (id, d, extra) => hub.append(id, d, extra), wizardOf: (u) => names[u], nameOf, roomLabel: (id) => id,
  });
  clock = base + 61 * MIN;
  await local.scan();
  const rem = store.get(r)!.msgs.find((m) => m.sys === "overdue-remind")!;
  assert.ok(rem);
  store.append(r, [{ op: "seen", at: clock, room: r, who: B, seq: rem.seq }]);
  clock = base + 121 * MIN;
  await local.scan();
  assert.equal(store.get(r)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).length, 1, "先普通 group");
  clock = base + 1440 * MIN;
  const out = await local.scan();
  assert.equal(out.group, 1, "满 zombieMin 落一行");
  const z = store.get(r)!.msgs.find((m) => m.sys === zombieSysOf(B.id))!;
  assert.ok(z, "sys overdue-zombie@<uid>");
  assert.equal(z.kind, "system");
  assert.match(z.text, /疑似僵尸账/);
  assert.deepEqual(z.wake, [], "不唤醒谁");
  assert.ok(store.get(r)!.msgs.some((m) => m.sys?.startsWith("overdue-group@") && (m.re ?? []).includes(kid)), "普通 group 行先落过");
  clock = base + 1440 * MIN + 60 * MIN;
  assert.equal((await local.scan()).group, 0, "同一间隔内不重复");
}

// session log 活动并入「最后活动」: 账本上没新行但 transcript 在写 / 悬着工具调用 → 不判没动静; 从它起重新计时
{
  const { s, ask } = mk();
  const act = (at: number) => (u: string) => (u === B.id ? at : 0);
  const lv = (now: number, at?: number, a = s) => overdueDue(a, now, O, undefined, undefined, undefined, undefined, undefined, at === undefined ? undefined : act(at)).filter((h) => h.duty.msg === ask.id).map((h) => h.level);
  assert.deepEqual(lv(70 * MIN, 65 * MIN), [], "session log 5 分钟前还在写 → 不算 70 分钟无动静");
  assert.deepEqual(lv(70 * MIN, 10 * MIN), ["remind"], "session log 安静满 60 分钟 → 照催");
  // 被催过又动了 (session log 晚于提醒行): 计时从 session 活动起算, 不被旧提醒行永久压住
  daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  assert.deepEqual(lv(70 * MIN), [], "旧口径: 提醒已落 → 不再提醒");
  assert.deepEqual(lv(120 * MIN, 65 * MIN), [], "session 活动 (65) 晚于提醒行 (61): 还没到 60 分钟");
  assert.deepEqual(lv(184 * MIN, 65 * MIN), [], "上次催过, 退避: 下一次间隔 = 60×2");
  assert.deepEqual(lv(185 * MIN, 65 * MIN), ["remind"], "从 session 活动起 120 分钟 → 重新提醒");
  const duty = [...s.duties.values()].find((d) => d.msg === ask.id)!;
  assert.equal(overdueStateOf(s, duty, 100 * MIN, O, undefined, undefined, undefined, undefined, act(50 * MIN)).overdue, false, "看板口径同样认 session 活动");
  assert.equal(overdueStateOf(s, duty, 100 * MIN, O).overdue, true, "不给 session 活动 = 旧口径");
}

// daemon 扫描: session log 还在写 → 不落提醒; session log 也安静满阈值才催
{
  const r = "adhoc:sess";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", to: [B], text: "session 在写" });
  assert.ok(k.ok);
  const base = clock;
  let activeAt = base;
  const sc = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 3, groupMin: 120 }), rooms: () => [r],
    stateOf: (id) => store.get(id), append: (id, d, extra) => hub.append(id, d, extra),
    wizardOf: (u) => names[u], nameOf, roomLabel: (id) => id,
    sessionActiveAt: (u) => (u === B.id ? activeAt : 0),
  });
  clock = base + 3 * MIN;
  activeAt = clock - 30_000;
  await sc.scan();
  assert.equal(remindsIn(r), 0, "session log 30 秒前还在写 → 不判没动静");
  clock += 3 * MIN;
  activeAt = clock - 31 * MIN;
  await sc.scan();
  assert.equal(remindsIn(r), 1, "session log 也安静满阈值 → 催");
}

// 停靠两种来源: 审批卡 (true / "card") 与 CLI 原生确认框 ("prompt"); busy 的 holder 也各落一次 group 行 (不唤醒), 文案分开, 原生确认框要写清去哪按
for (const [kind, re, not] of [["prompt", /停在一个确认框上 .*终端窗口 \(窗口名 \.b\) 在等人选「是 \/ 否」/, /审批卡/], [true, /停在审批卡上 .*等人点同意\/拒绝/, /确认框/], ["card", /停在审批卡上/, /确认框/]] as const) {
  const pr = `adhoc:park-${String(kind)}`;
  store.ensure(pr, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(pr, [
    { op: "join", at: 1, room: pr, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: pr, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const pk = hub.append(pr, { author: A, kind: "ask", origin: "tool", to: [B], text: "停车 " + String(kind) });
  assert.ok(pk.ok);
  clock = (pk.ok ? pk.row.at : clock) + 121 * MIN;
  const only = (r: string): number => store.get(r)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).length;
  await mkScan({ isBusy: () => true }).scan();
  assert.equal(only(pr), 0, "对照: 没有 isParked 时, busy 的 holder 整条跳过, 一行都不落");
  const ps = mkScan({ isBusy: () => true, isParked: () => kind });
  await ps.scan();
  const row = store.get(pr)!.msgs.find((m) => m.sys?.startsWith("overdue-group"))!;
  assert.ok(row, `${String(kind)}: 停靠的 busy holder 落一行 group`);
  assert.match(row.text, re);
  assert.doesNotMatch(row.text, not);
  assert.deepEqual(row.wake, [], "group 行不唤醒");
  const n = only(pr);
  await mkScan({ isBusy: () => true, isParked: () => kind }).scan();
  assert.equal(only(pr), n, "去重: 同一停靠不重复落行");
}
{
  // 判不出 (false / 抛错) = 不落
  const pr = "adhoc:park-none";
  store.ensure(pr, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(pr, [
    { op: "join", at: 1, room: pr, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: pr, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const pk = hub.append(pr, { author: A, kind: "ask", origin: "tool", to: [B], text: "没停" });
  assert.ok(pk.ok);
  clock = (pk.ok ? pk.row.at : clock) + 121 * MIN;
  await mkScan({ isBusy: () => true, isParked: () => false }).scan();
  await mkScan({ isBusy: () => true, isParked: () => { throw new Error("x"); } }).scan();
  assert.equal(store.get(pr)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).length, 0);
}

// 收齐了的人话账: 派出过件、件都交代了、holder 仍没关 → remind 换成「该 done 了」的措辞; 没派过件 / 子件还开着 → 原措辞
{
  const bound = "chat:wrSettled";
  names[uid(6)] = { target: "chat:wrSettled", name: "s" };
  const E = W(uid(6));
  store.ensure(bound, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(bound, [
    { op: "join", at: 1, room: bound, who: E, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: bound, who: B, ord: 2, via: "spawn", by: E },
  ]);
  const h = { kind: "human", id: "user:settled" } as Who;
  const sent = (text: string): string => { const r = hub.append(bound, { author: h, kind: "say", origin: "inbound", text }); assert.ok(r.ok); return r.ok ? r.row.id : ""; };
  const withKid = sent("有子件的人话"), noKid = sent("没派过件的人话"), openKid = sent("子件还开着的人话");
  const dispatch = (parent: string, text: string): string => { const k = hub.append(bound, { author: E, kind: "task", origin: "tool", to: [B], for: parent, text }); assert.ok(k.ok, JSON.stringify(k)); return k.ok ? k.row.id : ""; };
  const kid1 = dispatch(withKid, "子件 1"), kid2 = dispatch(openKid, "子件 2");
  clock += 5 * MIN;
  hub.append(bound, { author: B, kind: "reply", origin: "tool", re: [kid1], status: "done", statusGiven: true, text: "好" });
  const sc = mkScan();
  clock += 61 * MIN;
  await sc.scan();
  const remindOf = (msg: string): string | undefined => store.get(bound)!.msgs.find((m) => m.sys === "overdue-remind" && (m.re ?? []).includes(msg))?.text;
  assert.match(remindOf(withKid) ?? "", /派出的件都交代了, 这条还没关: 该 done 就 chat_reply done/, "收齐了 → 专用措辞: " + remindOf(withKid));
  assert.doesNotMatch(remindOf(withKid) ?? "", /已 \d+ 分钟没有动静/);
  assert.match(remindOf(noKid) ?? "", /没有动静/, "没派过件 → 原措辞");
  assert.doesNotMatch(remindOf(noKid) ?? "", /派出的件都交代了/);
  assert.equal(remindOf(openKid), undefined, "子件还开着 (kid2): 不催上游, 只催叶子");
  void kid2;
}

// 依赖链叶子 (daemon 扫描路径): after 链上只催叶子, 等待中的上游既不 remind 也不落 group
{
  names[uid(5)] = { target: "chat:wrG#e", name: "e" };
  const E = W(uid(5));
  const r = "adhoc:leafscan";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
    { op: "join", at: 3, room: r, who: E, ord: 3, via: "spawn", by: A },
  ]);
  const k1 = hub.append(r, { author: A, kind: "ask", origin: "tool", to: [E], text: "叶子活" });
  assert.ok(k1.ok);
  const leafId = k1.ok ? k1.row.id : "";
  const k2 = hub.append(r, { author: A, kind: "ask", origin: "tool", to: [B], after: [leafId], text: "等叶子" });
  assert.ok(k2.ok);
  const waiterId = k2.ok ? k2.row.id : "";
  const sc = mkScan();
  clock += 61 * MIN;
  await sc.scan();
  const remindRe = store.get(r)!.msgs.filter((m) => m.sys === "overdue-remind").map((m) => (m.re ?? [])[0]);
  assert.deepEqual(remindRe, [leafId], "只催叶子 E, 等待中的 B 不催");
  clock += 60 * MIN;
  await sc.scan();
  const groupRe = store.get(r)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).map((m) => (m.re ?? [])[0]);
  assert.ok(!groupRe.includes(waiterId), "等待中的 B 连 group 也不落");
}

// ── 会话停在 CLI 报错上 (纯判定): 可重试 → resumeMs 后续跑, 每次报错一次, 至多 resumeMax 次, 用完落回常规 (exhausted 带 stall);
// 额度 / 登录 / 认不出 → 不 remind, 一段停顿一行「停住了」, 僵尸行照旧; resumeMs 0 = 老行为
{
  const O2 = { ...O, resumeMs: 2 * MIN, resumeMax: 2 };
  const mkStall = (kind: StallKind, at: number): SessionStall => ({ kind, at, activeAt: 0, text: "x" });
  {
    const { s, ask } = mk();
    let st: SessionStall | undefined = mkStall("transient", 10 * MIN);
    const hits = (now: number, o = O2) => overdueDue(s, now, o, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => st);
    const lv = (now: number, o = O2) => hits(now, o).map((h) => h.level);
    assert.deepEqual(lv(11 * MIN), [], "报错未满 resumeMs: 等着 (也不提前走常规)");
    assert.deepEqual(lv(12 * MIN), ["resume"]);
    assert.equal(hits(12 * MIN)[0]!.stall?.kind, "transient");
    const r1 = daemonRow(s, "stall-resume", 12 * MIN, ask.id, [B]);
    assert.deepEqual(lv(70 * MIN), [], "这次报错已续跑过 → 不再续跑, 也不紧跟着补 remind (stall-resume 计入提醒)");
    st = mkStall("transient", 80 * MIN);
    assert.deepEqual(lv(82 * MIN), ["resume"], "又一次报错 → 第 2 次续跑");
    assert.equal(hits(82 * MIN)[0]!.reminds, 1);
    const r2 = daemonRow(s, "stall-resume", 82 * MIN, ask.id, [B]);
    st = mkStall("transient", 90 * MIN);
    assert.ok(!lv(95 * MIN).includes("resume"), "到 resumeMax → 不再续跑");
    seen(s, B, Math.max(r1.seq, r2.seq));
    const g = hits(125 * MIN);
    assert.deepEqual(g.map((h) => h.level), ["group"], "续跑用完 (计入 maxReminds) → 落一次 group");
    assert.ok(g[0]!.exhausted && g[0]!.stall, "exhausted 行带 stall (文案说停在报错上)");
    assert.deepEqual(lv(12 * MIN, { ...O, resumeMs: 0 }).filter((l) => l === "resume"), [], "resumeMs 0 = 不续跑");
  }
  for (const kind of ["quota", "auth", "fatal"] as const) {
    const { s, ask } = mk();
    const st = mkStall(kind, 10 * MIN);
    const hits = (now: number, o = O2) => overdueDue(s, now, o, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => st);
    assert.deepEqual(hits(11 * MIN), [], kind + ": 未满 resumeMs");
    const h = hits(61 * MIN);
    assert.deepEqual(h.map((x) => [x.level, !!x.blocked]), [["group", true]], kind + ": 过了 remindMs 也不 remind, 只落「停住了」");
    daemonRow(s, blockedSysOf(B.id), 61 * MIN, ask.id);
    assert.deepEqual(hits(300 * MIN), [], kind + ": 同一段停顿只落一行, 普通 group 也让位");
    assert.deepEqual(hits(1441 * MIN).map((x) => !!x.zombie), [true], kind + ": 僵尸行照旧");
    assert.deepEqual(hits(61 * MIN, { ...O, resumeMs: 0 }).map((x) => x.level), ["remind"], kind + ": resumeMs 0 = 老行为 (照常 remind)");
  }
  {
    // 只催叶子: 下游还开着时停住的上游也不落 (子件的处理人才是被看的那个)
    const { s, ask } = mk();
    const st = mkStall("quota", 10 * MIN);
    assert.deepEqual(overdueDue(s, 61 * MIN, O2, undefined, undefined, (m) => m === ask.id, undefined, undefined, undefined, undefined, () => st), [], "有未关子件 → 不落");
  }
}

// 疑似挂死的工具调用 (纯判定): 过 hungMs 落一行, 同一段静默不重复, 工具结果落盘后再挂住才再落; 0 = 关
{
  const { s, ask } = mk();
  const O3 = { ...O, hungMs: 60 * MIN };
  const hung = (now: number, at: number, o = O3) => hungOverdue(s, now, o, (u) => (u === B.id ? at : 0));
  assert.deepEqual(hung(50 * MIN, 0), [], "没悬着");
  assert.deepEqual(hung(70 * MIN, 20 * MIN), [], "静默未满 hungMs");
  const h = hung(70 * MIN, 5 * MIN);
  assert.equal(h.length, 1);
  assert.ok(h[0]!.hung && h[0]!.level === "group");
  assert.equal(h[0]!.idleMs, 65 * MIN);
  daemonRow(s, hungSysOf(B.id), 70 * MIN, ask.id);
  assert.deepEqual(hung(200 * MIN, 5 * MIN), [], "同一段静默只落一行");
  assert.equal(hung(300 * MIN, 100 * MIN).length, 1, "之后又有记录、再挂住 → 再落");
  assert.deepEqual(hung(300 * MIN, 5 * MIN, { ...O, hungMs: 0 }), [], "0 = 关");
}

// daemon 扫描: stall-resume trigger (唤醒处理人, 正文叫它 continue) / 额度 → 「停住了」行 + home 群, 之后不催 / 报错行不计活动
{
  const r = "adhoc:stall";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", origin: "tool", to: [B], text: "长活" });
  assert.ok(k.ok);
  const base = clock;
  let st: SessionStall | undefined;
  let active = base;
  const sc = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 30, groupMin: 120, resumeMin: 2, resumeMax: 2 }), rooms: () => [r],
    stateOf: (id) => store.get(id), append: (id, d, extra) => hub.append(id, d, extra),
    wizardOf: (u) => names[u], nameOf, roomLabel: (id) => id,
    sessionActiveAt: () => active,
    stallOf: (u) => (u === B.id ? st : undefined),
  });
  const rows = (sys: string) => store.get(r)!.msgs.filter((m) => m.sys === sys);
  st = { kind: "transient", at: base + MIN, activeAt: base, text: "API Error: Connection closed mid-response" };
  clock = base + 3 * MIN;
  active = clock; // session 日志「刚有记录」(报错行) —— 被 stall.activeAt 覆盖, 不算在干活
  await sc.scan();
  const rs = rows("stall-resume");
  assert.equal(rs.length, 1, "可重试报错 → 一条 stall-resume");
  assert.equal(rs[0]!.kind, "trigger");
  assert.ok(rs[0]!.wake.includes(B.id), "唤醒处理人");
  assert.match(rs[0]!.text, /被 CLI 报错打断 \(「API Error: Connection closed mid-response」\).*continue: 从中断处接着做完/);
  await sc.scan();
  assert.equal(rows("stall-resume").length, 1, "同一次报错不重复续跑");
  st = { kind: "quota", at: clock, activeAt: base, text: "You've hit your 5-hour limit · resets 3pm (Asia/Shanghai)" };
  clock += 3 * MIN;
  active = clock;
  await sc.scan();
  const b = rows(blockedSysOf(B.id));
  assert.equal(b.length, 1, "额度用完 → 一行「停住了」");
  assert.deepEqual(b[0]!.wake, [], "不唤醒");
  assert.match(b[0]!.text, /⛔ \.b 停在 CLI 报错上 .*「You've hit your 5-hour limit · resets 3pm \(Asia\/Shanghai\)」 —— 额度 \/ 限流用完.*daemon 不再催它/);
  assert.ok(store.get("chat:wrG")!.msgs.some((m) => m.sys === "overdue-group" && /停在 CLI 报错上 .*在 adhoc:stall/.test(m.text)), "非绑定 room → home 群也看得见");
  clock += 200 * MIN;
  active = clock;
  await sc.scan();
  assert.equal(rows("overdue-remind").length, 0, "停住期间不 remind");
  assert.equal(rows(blockedSysOf(B.id)).length, 1, "也不重复落");
  assert.equal(rows(groupSysOf(B.id)).length, 0, "普通 group 让位");
}

// daemon 扫描: 判忙 + 工具悬着 + transcript 静默过 hungToolMin → 一行「疑似挂死」(不唤醒), 不重复; 探测抛错 = 不报
{
  const r = "adhoc:hung";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", origin: "tool", to: [B], text: "跑个工具" });
  assert.ok(k.ok);
  const hungAt = clock;
  let boom = false;
  const sc = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 30, groupMin: 120, hungToolMin: 60 }), rooms: () => [r],
    stateOf: (id) => store.get(id), append: (id, d, extra) => hub.append(id, d, extra),
    wizardOf: (u) => names[u], nameOf, roomLabel: (id) => id,
    isBusy: () => true,
    hungSince: (u) => { if (boom) throw new Error("tmux"); return u === B.id ? hungAt : 0; },
  });
  const hungRows = () => store.get(r)!.msgs.filter((m) => m.sys === hungSysOf(B.id));
  clock = hungAt + 59 * MIN;
  await sc.scan();
  assert.equal(hungRows().length, 0, "未满 hungToolMin");
  clock = hungAt + 61 * MIN;
  await sc.scan();
  assert.equal(hungRows().length, 1);
  assert.deepEqual(hungRows()[0]!.wake, []);
  assert.match(hungRows()[0]!.text, /\.b 的一个工具调用已 61 分钟没有结果 .*疑似挂死/);
  assert.equal(store.get(r)!.msgs.filter((m) => m.sys === "overdue-remind").length, 0, "判忙的 holder 仍不 remind");
  await sc.scan();
  assert.equal(hungRows().length, 1, "不重复");
  boom = true;
  clock += 120 * MIN;
  await sc.scan();
  assert.equal(hungRows().length, 1, "探测抛错 = 不报");
}

// ⑨ 死叶子: 叶子 duty 的处理人没在跑 (无待投递唤醒、无日程) → 不等 remindMs, 空闲满 deadLeafMs 即催; 在跑的 / 关了的不提前
{
  const DL = { ...O, deadLeafMs: 5 * MIN };
  const none = () => false; // 谁都没人驱动
  const only = (...u: string[]) => (x: string) => u.includes(x);
  const lv = (s: S, now: number, driven?: (u: string) => boolean, o = DL) => overdueDue(s, now, o, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, driven).map((h) => h.holder.id.slice(-1) + ":" + h.level + (h.dead ? "!" : ""));
  const { s } = mk();
  assert.deepEqual(lv(s, 4 * MIN, none), [], "宽限内不催");
  assert.deepEqual(lv(s, 5 * MIN, none), ["2:remind!"], "死叶子: 5 分钟即催, 带 dead 标记");
  assert.deepEqual(lv(s, 5 * MIN, only(B.id)), [], "有待唤醒 / 日程 (被驱动) → 不算死, 照常等 remindMs");
  assert.deepEqual(lv(s, 5 * MIN), [], "没接 driven (只读部署) → 不判死叶子");
  assert.deepEqual(lv(s, 5 * MIN, none, O), [], "deadLeafMs 缺省 / 0 = 关");
  assert.deepEqual(lv(s, 5 * MIN, none, { ...DL, deadLeafMs: 0 }), [], "0 = 关");
  assert.deepEqual(lv(s, 60 * MIN, only(B.id)), ["2:remind"], "被驱动的到 remindMs 照催 (不带 dead 标记)");
  assert.deepEqual(lv(s, 60 * MIN, none), ["2:remind"], "死叶子过了 remindMs: 常规措辞, 不带 dead");
  assert.deepEqual(lv(s, 5 * MIN, none, { remindMs: 0, groupMs: 120 * MIN, deadLeafMs: 5 * MIN }), ["2:remind!"], "remind 级关了, deadLeaf 独立生效");

  // 去重: 催过一次之后, 同一叶子同一状态不再催; 常规退避接手 (n=1 → remindMs × backoff)
  {
    const { s: s2, ask } = mk();
    daemonRow(s2, "overdue-remind", 6 * MIN, ask.id, [B]);
    seen(s2, B, s2.seq);
    assert.deepEqual(lv(s2, 30 * MIN, none), [], "已催过: 不再 5 分钟一催");
    assert.deepEqual(lv(s2, 125 * MIN, none), ["2:group"], "之后照 group 路径走");
  }
  // 处理人回过话 (活动前移) → 重新计时; 状态再变死又可再催
  {
    const { s: s3, ask } = mk();
    say(s3, { author: B, kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "在做" }, { now: 50 * MIN });
    assert.deepEqual(lv(s3, 54 * MIN, none), [], "progress 重置计时, 宽限重新数");
    assert.deepEqual(lv(s3, 55 * MIN, none), ["2:remind!"], "progress 之后又死了 → 再催");
  }
  // 链: 上游压住, 只催死叶子; 叶子有人驱动 → 谁都不提前催
  {
    const s4 = mkRoom("adhoc:y", [A, B, C]);
    const up = say(s4, { author: A, kind: "ask", to: [B], text: "上游" }, { now: 0 });
    const leaf = say(s4, { author: B, kind: "ask", to: [C], for: up.id, text: "叶子" }, { now: 0 });
    const dep = buildDependencyLeaf([s4], () => true);
    const run = (driven: (u: string) => boolean) => overdueDue(s4, 5 * MIN, DL, undefined, undefined, undefined, undefined, undefined, undefined, dep, undefined, driven).map((h) => h.holder.id.slice(-1) + ":" + h.level + ":" + h.duty.msg.slice(0, 0) + (h.duty.msg === leaf.id ? "leaf" : "up"));
    assert.deepEqual(run(none), ["3:remind:leaf"], "只催叶子 C, 上游 B 压住");
    assert.deepEqual(run(only(C.id)), [], "叶子被驱动 → 不提前催; 上游仍压住 (即便 B 自己没人驱动)");
  }
  // 球在别处 / 人名下 / 前置未满足: 不适用
  {
    const s5 = mkRoom("adhoc:z", [A, B, C]);
    const ask5 = say(s5, { author: A, kind: "ask", to: [B], text: "x" }, { now: 0 });
    say(s5, { author: B, kind: "reply", re: [ask5.id], status: "need", statusGiven: true, text: "要补充" }, { now: 1 * MIN });
    assert.deepEqual(lv(s5, 20 * MIN, none), [], "need 等提问者: 球在别处, 不催");
    const Hu = H("user:u1");
    const s6 = mkRoom("adhoc:h", [A, Hu]);
    say(s6, { author: A, kind: "ask", to: [Hu], text: "问人" }, { now: 0 });
    assert.deepEqual(lv(s6, 6 * MIN, none), [], "人名下按现有人规则, 不套死叶子");
  }
  // overdueStateOf (看板): 死叶子 5 分钟即「超时」
  {
    const { s: s7 } = mk();
    const d = [...s7.duties.values()][0]!;
    assert.equal(overdueStateOf(s7, d, 6 * MIN, DL, undefined, undefined, undefined, undefined, undefined, undefined, none).overdue, true);
    assert.equal(overdueStateOf(s7, d, 6 * MIN, DL, undefined, undefined, undefined, undefined, undefined, undefined, only(B.id)).overdue, false);
    assert.equal(overdueStateOf(s7, d, 6 * MIN, DL).overdue, false, "不接 driven 口径不变");
  }
}

// ⑨d 死叶子只早催一次: 早催 → holder progress (活动前移、锚点不动) → 再过 deadLeafMs 不再早催, 回常规退避阈值
{
  const DL = { ...O, deadLeafMs: 5 * MIN };
  const none = () => false;
  const { s, ask } = mk();
  const lv = (now: number) => overdueDue(s, now, DL, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, none).map((h) => h.holder.id.slice(-1) + ":" + h.level + (h.dead ? "!" : ""));
  assert.deepEqual(lv(5 * MIN), ["2:remind!"], "第一次: 死叶子早催");
  const r = daemonRow(s, "overdue-remind", 5 * MIN, ask.id, [B]);
  seen(s, B, r.seq);
  prog(s, ask, 7);
  assert.deepEqual(lv(12 * MIN), [], "progress 之后过了 deadLeafMs: 不再早催 (已催过一次, n=1)");
  assert.deepEqual(lv(60 * MIN), [], "常规 remindMs 也没到: 退避后是 remindMs × backoff");
  assert.deepEqual(lv(126 * MIN), [], "退避阈值 (progress 起 remindMs × backoff = 120 分钟) 未到");
  assert.deepEqual(lv(127 * MIN), ["2:remind"], "回到常规阈值: 照催, 不带死叶子标记");
}

// ⑨e 球在人手里 (holder 对提问的人回了 need, 那条反问账还开着): 成员名下这条既不走常规 remind / group, 也不走死叶子早催; 看板不算超时
{
  const DL = { ...O, deadLeafMs: 5 * MIN };
  const none = () => false;
  const Hu = H("user:asker");
  const s = mkRoom("chat:wrBallHuman", [A]);
  const q = say(s, { author: Hu, kind: "say", origin: "inbound", text: "帮我查一下" }, { now: 0 });
  say(s, { author: A, kind: "reply", re: [q.id], status: "need", statusGiven: true, text: "查哪个环境?" }, { now: 1 * MIN });
  const mine = [...s.duties.values()].find((d) => d.msg === q.id)!;
  assert.ok(mine && !mine.closed && mine.last?.status === "need", "前提: A 名下的人话账开着, 最后一句是 need");
  const wiz = (now: number, o = O, driven?: (u: string) => boolean) => overdueDue(s, now, o, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, driven).filter((h) => h.holder.kind === "wizard").map((h) => h.level + (h.dead ? "!" : ""));
  assert.deepEqual(wiz(61 * MIN), [], "过了 remindMs: 球在人手里, 不催成员");
  assert.deepEqual(wiz(200 * MIN), [], "过了 groupMs: 成员这条也不落 group (人那条自有人的提醒)");
  assert.deepEqual(wiz(7 * MIN, DL, none), [], "死叶子: 球在人手里不算死, 不早催");
  assert.deepEqual(wiz(61 * MIN, DL, none), [], "死叶子 + 常规阈值都过了也不催");
  assert.equal(overdueStateOf(s, mine, 7 * MIN, DL, undefined, undefined, undefined, undefined, undefined, undefined, none).overdue, false, "看板: 死叶子口径下球在人手里不超时");
  assert.equal(overdueStateOf(s, mine, 200 * MIN, DL, undefined, undefined, undefined, undefined, undefined, undefined, none).overdue, false, "看板: 过了 groupMs 也不超时");
}

// ⑨b 驱动判据 (纯): 待唤醒投递 ∪ 仍会放枪的定时任务 (target / owner), 已放过的一次性与暂停的不算
{
  const tk = (id: string, target: string, owner: string, o: Record<string, unknown> = {}) => ({ id, target, owner, enabled: true, trigger: { clock: { kind: "every", minutes: 60 }, guards: [] }, ...o }) as never;
  const st: Record<string, { lastFired?: number }> = { once1: { lastFired: 2000 }, once2: {} };
  const tasks = [
    tk("daily", "chat:wrA#s1", "chat:wrA#boss"),
    tk("once1", "chat:wrB", "chat:wrB", { trigger: { clock: { kind: "once", at: 1000 }, guards: [] } }),
    tk("once2", "chat:wrC", "", { trigger: { clock: { kind: "once", at: 1000 }, guards: [] } }),
    tk("off", "chat:wrD", "chat:wrD", { enabled: false }),
  ];
  const sched = scheduledTargetsOf(tasks, (id) => st[id] ?? {});
  assert.deepEqual([...sched].sort(), ["chat:wrA#boss", "chat:wrA#s1", "chat:wrC"], "target 与 owner 都算; 放过的一次性 / 暂停的不算");
  assert.equal(taskStillFires(tasks[1] as never, { lastFired: 2000 }), false);
  const targets: Record<string, string> = { ua: "chat:wrA#s1", ub: "chat:wrB", uc: "chat:wrC", ud: "chat:wrD" };
  const driven = holderDrivenOf(new Set(["ud"]), sched, (u) => targets[u]);
  assert.deepEqual(["ua", "ub", "uc", "ud", "ux"].map(driven), [true, false, true, true, false], "日程 ∪ 待唤醒; 查无此人 = 只看待唤醒");
}

// ⑨c 扫描: 死叶子 5 分钟即落 remind (trigger 唤醒处理人, 文案点明没人在跑); 被驱动 / 忙的不催; 关 (0) 不催
{
  const r = "adhoc:dl";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", origin: "tool", to: [B], text: "死叶子" });
  assert.ok(k.ok);
  const kid = k.ok ? k.row.id : "";
  const base = k.ok ? k.row.at : clock;
  let driven = false, busy = false, deadMin = 5;
  const local = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 60, groupMin: 120, deadLeafMin: deadMin }), rooms: () => [r],
    stateOf: (x) => store.get(x), append: (x, d, extra) => hub.append(x, d, extra), wizardOf: (u) => names[u], nameOf, roomLabel: (x) => x,
    driven: () => () => driven, isBusy: () => busy,
  });
  const remindsOf = (): number => store.get(r)!.msgs.filter((m) => m.sys === "overdue-remind" && (m.re ?? []).includes(kid)).length;
  clock = base + 4 * MIN;
  assert.equal((await local.scan()).remind, 0, "宽限内");
  clock = base + 6 * MIN;
  driven = true;
  assert.equal((await local.scan()).remind, 0, "被驱动 (有待唤醒 / 日程): 不提前催");
  driven = false; busy = true;
  assert.equal((await local.scan()).remind, 0, "忙: 这一轮不催");
  busy = false; deadMin = 0;
  assert.equal((await local.scan()).remind, 0, "deadLeafMin=0 关");
  deadMin = 5;
  assert.equal((await local.scan()).remind, 1, "死叶子: 6 分钟就催");
  const t = store.get(r)!.msgs.find((m) => m.sys === "overdue-remind" && (m.re ?? []).includes(kid))!;
  assert.equal(t.kind, "trigger");
  assert.ok(t.wake.includes(B.id), "唤醒处理人");
  assert.match(t.text, /没在跑/, "文案点明没人在跑这笔账");
  assert.equal((await local.scan()).remind, 0, "同一叶子同一状态只催一次");
  assert.equal(remindsOf(), 1);
}

console.log("room-overdue ok");
