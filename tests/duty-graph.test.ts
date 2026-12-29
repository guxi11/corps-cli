// 成员右栏 duty 依赖图 (dutyGraphOf): 种子 = 欠的 / 派出的, 沿 for / after 补上下文, 边向 = 等的人 → 被等的; 已关只收近窗口。
import assert from "node:assert/strict";
import { CLOSED_MAX, CLOSED_WINDOW_MS, dutyGraphOf } from "../src/shared/duty-graph.js";
import type { RenderNames } from "../src/shared/room.js";
import { H, room, say, uid, W } from "./room-fixture.js";

const MIN = 60_000;
const A = W(uid(1)), B = W(uid(2)), C = W(uid(3));
const names: RenderNames = { nameOf: (w) => (w.kind === "human" ? "张三" : w.id === A.id ? "alice" : w.id === B.id ? "bob" : "carol"), roomLabel: (r) => "L:" + r };

// 人 → A 的根账; A 自派两步 (for 根, 第二步 after 第一步); A 又派 B 做子件 (for 根); C 派 B 一条无关活。
const s = room("dm:g", [A, B, C]);
const root = say(s, { author: H("U1"), kind: "task", to: [A], text: "把首页改版", origin: "inbound" }, { now: 1 * MIN });
const st1 = say(s, { author: A, kind: "task", to: [A], text: "步骤 1: 出稿", for: root.id }, { now: 2 * MIN });
const st2 = say(s, { author: A, kind: "task", to: [A], text: "步骤 2: 实现", for: root.id, after: [st1.id] }, { now: 3 * MIN });
const kid = say(s, { author: A, kind: "task", to: [B], text: "评审配色", for: root.id }, { now: 4 * MIN });
const other = say(s, { author: C, kind: "task", to: [B], text: "无关的活" }, { now: 5 * MIN });

const g = dutyGraphOf([s], A.id, names, 10 * MIN);
const byMsg = (m: string) => g.nodes.find((x) => x.msg === m)!;
assert.deepEqual(g.nodes.map((x) => x.msg).sort(), [root.id, st1.id, st2.id, kid.id].sort(), "无关的账 (别人派给 B) 不进图");
assert.equal(byMsg(root.id).role, "owes");
assert.equal(byMsg(kid.id).role, "owed", "我派出去的");
assert.equal(byMsg(st1.id).role, "owes", "自派步骤算我欠的, 不单独折叠");
assert.equal(byMsg(root.id).title, "把首页改版");
const e = (type: string, from: string, to: string) => g.edges.some((x) => x.type === type && x.from.startsWith(from) && x.to.startsWith(to));
assert.ok(e("for", root.id, st1.id) && e("for", root.id, st2.id) && e("for", root.id, kid.id), "for: 父 → 子 (父在等子)");
assert.ok(e("after", st2.id, st1.id), "after: 等的人 → 前置");
assert.equal(g.edges.length, 4);
assert.equal(byMsg(st2.id).blocked, true, "前置还开着 = 排队中");
assert.equal(byMsg(st1.id).blocked, undefined);
assert.equal(g.nodes.find((x) => x.msg === other.id), undefined);

// 上下文: B 的视角, 评审那条 (asker A) 的父账 (A 的根账, 处理人 A) 作为 ctx 带上, 但 A 的自派步骤不被拉进来
{
  const gb = dutyGraphOf([s], B.id, names, 10 * MIN);
  assert.equal(gb.nodes.find((x) => x.msg === kid.id)!.role, "owes");
  assert.equal(gb.nodes.find((x) => x.msg === root.id)!.role, "ctx", "别人的父账是上下文");
  assert.ok(gb.nodes.find((x) => x.msg === other.id), "B 自己欠的无关账也是种子");
}

// 已关: 关账后仍在图里 (全部 / 未完成由前端筛), blocked 随前置交代解除
{
  say(s, { author: A, kind: "reply", re: [st1.id], status: "done", statusGiven: true, text: "稿已出" }, { now: 6 * MIN });
  const g2 = dutyGraphOf([s], A.id, names, 10 * MIN);
  const n1 = g2.nodes.find((x) => x.msg === st1.id)!;
  assert.deepEqual([n1.open, n1.status], [false, "done"]);
  assert.equal(g2.nodes.find((x) => x.msg === st2.id)!.blocked, undefined, "前置已 done: 不再排队");
  // 过了窗口的已关账不进图
  const g3 = dutyGraphOf([s], A.id, names, 6 * MIN + CLOSED_WINDOW_MS + 1);
  assert.equal(g3.nodes.find((x) => x.msg === st1.id), undefined);
}

// 已关种子只留最近 CLOSED_MAX 条
{
  const t = room("dm:many", [A, B]);
  const ids = Array.from({ length: CLOSED_MAX + 5 }, (_, i) => say(t, { author: A, kind: "task", to: [B], text: "活 " + i }, { now: (i + 1) * MIN }).id);
  ids.forEach((id, i) => say(t, { author: B, kind: "reply", re: [id], status: "done", statusGiven: true, text: "好" }, { now: (100 + i) * MIN }));
  const gm = dutyGraphOf([t], A.id, names, 500 * MIN);
  assert.equal(gm.nodes.length, CLOSED_MAX);
  assert.ok(gm.nodes.some((x) => x.msg === ids[ids.length - 1]) && !gm.nodes.some((x) => x.msg === ids[0]), "留的是最近关的");
}
console.log("duty-graph ok");
