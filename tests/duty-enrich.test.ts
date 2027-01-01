// 「做」一段的接缝: 消息装饰 (派活 / 回复 / 摘要) · 看板卡片补摘要与「正在」· wizard 名片的欠 / 被欠。
import assert from "node:assert/strict";
import { buildDutyBoard, type BoardEnv } from "../src/shared/duty-board.js";
import { boardCardsOf, debtsOf, enrichBoard, fwdIndex, lateOracle, msgDecorator, type TurnReader } from "../src/shared/duty-enrich.js";
// 消息行的过程摘要口子: (turn, 行 id) → { dg, dgAfter?, seg? }; 这里的夹具只有整轮摘要。
const msgDg = (rd: TurnReader) => (t: string) => ({ dg: rd.digestOf(t) });
import { dutyFacts, toRoomMsg } from "../src/shared/room-view.js";
import type { RenderNames } from "../src/shared/room.js";
import { H, room, say, uid, W } from "./room-fixture.js";

const MIN = 60_000;
const A = W(uid(1)), B = W(uid(2));
const names: RenderNames = { nameOf: (w) => (w.kind === "human" ? "张三" : w.id === A.id ? "alice" : "bob"), roomLabel: (r) => "L:" + r };
const T = { remindMs: 60 * MIN, groupMs: 120 * MIN };
const env = (now: number, extra: Partial<BoardEnv> = {}): BoardEnv => ({ names, now, thresholds: T, ...extra });

const s = room("adhoc:e", [A, B]);
const t1 = say(s, { author: A, kind: "task", to: [B], text: "改 README, 删掉孤儿图片" }, { now: 1 * MIN });
const r1 = say(s, { author: B, kind: "reply", re: [t1.id], status: "done", statusGiven: true, text: "已删, commit 928a114" }, { now: 3 * MIN });
const t2 = say(s, { author: A, kind: "task", to: [B], text: "重写介绍页的第二屏" }, { now: 4 * MIN });

const turnOfRow: Record<string, string> = { [r1.id]: "T1" };
const rd: TurnReader = {
  turnOf: (m) => turnOfRow[m.id],
  digestOf: (t) => (t === "T1" ? "8 次工具调用 · 改 README.md · commit 928a114 · 45s" : t === "LIVE" ? "3 次工具调用 · 改 site/index.html" : ""),
  liveOf: (u) => (u === B.id ? { line: { tool: "Edit", target: "site/index.html", at: 5 * MIN }, dg: "3 次工具调用 · 改 site/index.html" } : undefined),
};

// ── 消息装饰 ──
{
  const deco = msgDecorator([s], names)(msgDg(rd));
  const ask = deco({ ...toRoomMsg(t1, names) });
  assert.equal(ask.duties!.length, 1);
  assert.deepEqual([ask.duties![0]!.open, ask.duties![0]!.status, ask.duties![0]!.holderName], [false, "done", "bob"]);
  assert.equal(ask.dg, undefined, "派活行没有 turn, 不挂摘要");
  const rep = deco({ ...toRoomMsg(r1, names), turn: "T1" });
  assert.equal(rep.closed![0]!.title, "改 README, 删掉孤儿图片");
  assert.equal(rep.dg, "8 次工具调用 · 改 README.md · commit 928a114 · 45s");
  const open = deco({ ...toRoomMsg(t2, names) });
  assert.equal(open.duties![0]!.open, true);
  assert.equal(deco({ ...toRoomMsg(t2, names), room: "nowhere" }).duties, undefined, "不在已载入账本里的 room: 不挂标, 不报错");
}

// ── 看板补「做」 ──
{
  const live = { alive: true, busy: true };
  const b = buildDutyBoard([s], { tree: true }, env(10 * MIN, { holderState: () => live }));
  const done = b.columns.done.cards[0]!, run = [...b.columns.open.cards, ...b.columns.overdue.cards][0]!;
  assert.equal(run.blocker, "running");
  enrichBoard(b, [s], names, rd);
  assert.equal(done.dg, "8 次工具调用 · 改 README.md · commit 928a114 · 45s", "已关: 关账那一轮的摘要");
  assert.deepEqual(run.live, { tool: "Edit", target: "site/index.html", at: 5 * MIN }, "在跑: 持有人此刻的最后一次调用");
  assert.equal(run.dg, "3 次工具调用 · 改 site/index.html");
  // 树里是同一份卡
  const inTree = b.tree!.roots.flatMap((r) => [r.card, ...r.children.map((c) => c.card)]);
  assert.ok(inTree.includes(done) && inTree.includes(run));
}
// 读不到 turn / 不在跑: 什么都不挂
{
  const b = buildDutyBoard([s], {}, env(10 * MIN, { holderState: () => ({ alive: true, busy: false }) }));
  enrichBoard(b, [s], names, { turnOf: () => undefined, digestOf: () => "", liveOf: () => undefined });
  const cards = Object.values(b.columns).flatMap((c) => c.cards);
  assert.ok(cards.length >= 2 && cards.every((c) => c.dg === undefined && c.live === undefined));
}

// ── 按需补: limit 只补前 N 张 (树层序在前, 列在后, 不重复), keys 只补指定卡 ──
{
  const live = { alive: true, busy: true };
  const fresh = () => buildDutyBoard([s], { tree: true }, env(10 * MIN, { holderState: () => live }));
  const b0 = fresh();
  const order = boardCardsOf(b0);
  assert.ok(order.length >= 2, "有卡可测");
  assert.equal(new Set(order).size, order.length, "卡片去重 (树与列是同一份卡)");
  assert.equal(order[0], b0.tree!.roots[0]!.card, "树根排在最前");
  const b0n = fresh();
  enrichBoard(b0n, [s], names, rd, { limit: 0 });
  assert.ok(boardCardsOf(b0n).filter((c) => c.blocker !== "running").every((c) => c.dg === undefined && c.live === undefined), "limit=0: 非在跑的一张都不补");
  assert.ok(boardCardsOf(b0n).filter((c) => c.blocker === "running" && c.holder?.kind === "wizard").every((c) => c.live !== undefined), "limit=0: 在跑的卡照样补「正在」(执行态不懒加载)");
  const b1 = fresh();
  enrichBoard(b1, [s], names, rd, { limit: 1 });
  const first1 = boardCardsOf(b1)[0]!;
  assert.equal(order[0]!.key, first1.key);
  assert.ok(first1.dg !== undefined || first1.live !== undefined, "limit=1: 第一张确实补到了");
  const rest1 = boardCardsOf(b1).slice(1);
  assert.ok(rest1.filter((c) => c.blocker !== "running").every((c) => c.dg === undefined && c.live === undefined), "limit=1: 非在跑的只补第一张");
  const last = order[order.length - 1]!;
  const bk = fresh();
  enrichBoard(bk, [s], names, rd, { keys: new Set([last.key]) });
  const hit = boardCardsOf(bk).find((c) => c.key === last.key)!;
  const others = boardCardsOf(bk).filter((c) => c.key !== last.key);
  assert.ok(others.every((c) => c.dg === undefined && c.live === undefined), "keys: 其余卡不补");
  assert.ok(hit.dg !== undefined || hit.live !== undefined, "keys: 指定卡补到了");
}

// ── 名片: 欠谁 / 谁欠我 ──
{
  const s2 = room("adhoc:d", [A, B]);
  const x = say(s2, { author: A, kind: "ask", to: [B], text: "看下这个报错。线上白屏" }, { now: 1 * MIN });
  say(s2, { author: B, kind: "ask", to: [A], text: "要我连生产吗?" }, { now: 2 * MIN });
  const done = say(s2, { author: A, kind: "ask", to: [B], text: "已经做完的" }, { now: 3 * MIN });
  say(s2, { author: B, kind: "reply", re: [done.id], status: "done", statusGiven: true, text: "ok" }, { now: 4 * MIN });
  const d = debtsOf([s2], B.id, names);
  assert.deepEqual([d.owesTotal, d.owedTotal], [1, 1], "已关的不算");
  assert.deepEqual([d.owes[0]!.msg, d.owes[0]!.other, d.owes[0]!.title], [x.id, "alice", "看下这个报错 线上白屏"]);
  assert.equal(d.owed[0]!.other, "alice");
  assert.deepEqual(d.owes[0]!.otherWho, A, "对方的身份随条目给 (前端据它把名字做成可点的链接)");
  assert.deepEqual(d.owed[0]!.otherWho, A);
  assert.deepEqual(debtsOf([s2], uid(9), names), { owes: [], owesTotal: 0, owed: [], owedTotal: 0 });
}
// ── 依赖链: for 血缘 (↓ 依赖) 与 after 前置, 只列还开着的; 不存反向 (被依赖) ──
{
  const s3 = room("adhoc:dep", [A, B]);
  const top = say(s3, { author: B, kind: "ask", to: [A], text: "总活。要拆" }, { now: 1 * MIN });
  const kid = say(s3, { author: A, kind: "task", to: [B], text: "子活一", for: top.id }, { now: 2 * MIN });
  const pre = say(s3, { author: A, kind: "task", to: [B], text: "前置活" }, { now: 3 * MIN });
  const post = say(s3, { author: A, kind: "task", to: [B], text: "后续活", after: [pre.id] }, { now: 4 * MIN });
  const dA = debtsOf([s3], A.id, names), dB = debtsOf([s3], B.id, names);
  const owesTop = dA.owes.find((x) => x.msg === top.id)!, owedKid = dA.owed.find((x) => x.msg === kid.id)!;
  assert.deepEqual(owesTop.down?.map((l) => [l.msg, l.who, l.title]), [[kid.id, "bob", "子活一"]], "欠着的总活: 它在等自己派出去的子活 (↓)");
  assert.equal(owedKid.down, undefined, "子活本身没有子件; 反向 (被依赖) 不存, 在总活那张卡上就是 ↓");
  assert.equal("up" in owesTop || "up" in owedKid, false);
  assert.deepEqual(dB.owes.find((x) => x.msg === post.id)!.after?.map((l) => l.msg), [pre.id], "after 前置还开着 = 依赖");
  say(s3, { author: B, kind: "reply", re: [pre.id], status: "done", statusGiven: true, text: "ok" }, { now: 5 * MIN });
  assert.equal(debtsOf([s3], B.id, names).owes.find((x) => x.msg === post.id)!.after, undefined, "前置已关: 不再列");
  say(s3, { author: B, kind: "reply", re: [kid.id], status: "done", statusGiven: true, text: "ok" }, { now: 6 * MIN });
  assert.equal(debtsOf([s3], A.id, names).owes.find((x) => x.msg === top.id)!.down, undefined, "子活已关: 不再列");
}
// ── 逾期只认服务端: late 与催办 / 看板同一个谓词, 忙着的处理人不算 ──
{
  const open = (now: number, working?: (u: string) => boolean) => {
    const late = lateOracle([s], { now, thresholds: T, working });
    return { late, facts: dutyFacts(s, names, late(s)), marks: msgDecorator([s], names, late)(msgDg(rd))({ ...toRoomMsg(t2, names) }).duties![0]!, debts: debtsOf([s], B.id, names, late) };
  };
  const young = open(4 * MIN + 59 * MIN);          // 开账 59 分钟: 没到 remindMin
  assert.equal(young.facts[0]!.late, undefined, "不到 remindMin 不给 late");
  assert.equal(young.marks.late, undefined);
  assert.equal(young.debts.owes[0]!.late, undefined);
  const old = open(4 * MIN + 61 * MIN);            // 过了 remindMin 无动静
  assert.equal(old.facts[0]!.late, true, "dutyFacts 带 late");
  assert.equal(old.marks.late, true, "DutyMark 带 late");
  assert.equal(old.debts.owes[0]!.late, true, "DebtItem 带 late");
  assert.equal(open(4 * MIN + 61 * MIN, (u) => u === B.id).facts[0]!.late, undefined, "处理人此刻在跑一轮: 不算逾期 (催办扫描也不催忙的)");
  assert.equal(dutyFacts(s, names)[0]!.late, undefined, "不传判决 = 不给 late");
  assert.equal(msgDecorator([s], names)(msgDg(rd))({ ...toRoomMsg(t1, names) }).duties![0]!.late, undefined, "已关的账没有 late");
}

// ── 转发去向 (fwd): 子行的 `for` 指回父行, 且住在别的 room ──
{
  const G = room("chat:wrG", [A, B, H("U1")]);
  const human = say(G, { author: H("U1"), kind: "say", text: "把首页改一下", origin: "inbound" }, { now: 1 * MIN });
  const same = say(G, { author: A, kind: "ask", to: [B], text: "同房的追问", for: human.id }, { now: 2 * MIN });
  const D = room("dm:x", [A, B]);
  const kid = say(D, { author: A, kind: "task", to: [B], text: "改首页第二屏", for: human.id }, { now: 3 * MIN });
  const kid2 = say(D, { author: A, kind: "ask", to: [B], text: "再确认配色", for: human.id }, { now: 4 * MIN });
  const unrelated = say(D, { author: A, kind: "task", to: [B], text: "无血缘" }, { now: 5 * MIN });
  const idx = fwdIndex([G, D], names);
  assert.deepEqual(idx.get(human.id)!.map((x) => x.id), [same.id, kid.id, kid2.id], "按时间: 全体子行");
  assert.equal(idx.get(unrelated.id), undefined);
  const deco = msgDecorator([G], names, undefined, [G, D])(msgDg(rd));
  const m = deco({ ...toRoomMsg(human, names) });
  assert.deepEqual(m.fwd!.map((x) => [x.id, x.room, x.roomLabel, x.toNames]), [[kid.id, "dm:x", "L:dm:x", ["bob"]], [kid2.id, "dm:x", "L:dm:x", ["bob"]]], "只挂落在别的 room 的子行 (同房那条不算转发)");
  assert.equal(deco({ ...toRoomMsg(same, names) }).fwd, undefined, "没派出子行的行不挂");
  assert.equal(msgDecorator([G], names)(msgDg(rd))({ ...toRoomMsg(human, names) }).fwd, undefined, "没给全体账本 (svr 无读口) = 不挂, 不报错");
  assert.equal(JSON.stringify(deco({ ...toRoomMsg(human, names) })).includes('"text":"改首页第二屏"'), false, "只带指针, 不带子行正文");
}

console.log("duty-enrich ok");
