// 成员右栏 duty 依赖图 (dutyGraphOf): 森林 (for 父) + 横向 after; 种子 = 持有 / 提问, 向上 / 向下按「换处理人」计层; 看不见的祖先 = ghost。
import assert from "node:assert/strict";
import { CLOSED_MAX, CLOSED_WINDOW_MS, GHOST_TITLE, MAX_LAYERS, dutyGraphOf } from "../src/shared/duty-graph.js";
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
const nodeOf = (gr: typeof g, m: string) => gr.nodes.find((x) => x.msg === m)!;
assert.deepEqual(g.nodes.map((x) => x.msg).sort(), [root.id, st1.id, st2.id, kid.id].sort(), "无关的账 (别人派给 B) 不进图");
// 纵向 = for 父; 自派步骤与派给别人的子件都挂在根下; 根没有 parent (最上层画它的提问者)
assert.equal(nodeOf(g, root.id).parent, undefined);
assert.deepEqual([st1, st2, kid].map((r) => nodeOf(g, r.id).parent), [nodeOf(g, root.id).id, nodeOf(g, root.id).id, nodeOf(g, root.id).id]);
assert.deepEqual([nodeOf(g, root.id).asker, nodeOf(g, root.id).askerWho], ["张三", { kind: "human", id: "U1" }], "根的提问者 (人) 在节点上, 前端画在最上层");
// 当前成员持有的 = 焦点 (带); 它派出去的不是焦点也不淡
assert.deepEqual([root, st1, st2].map((r) => nodeOf(g, r.id).focus), [true, true, true]);
assert.equal(nodeOf(g, kid.id).focus, undefined);
assert.equal(nodeOf(g, kid.id).ctx, undefined, "我派出去的不淡");
assert.equal(nodeOf(g, kid.id).holder, "bob");
// 横向 after: 只一种边 (等的人 → 前置), 不改 parent
assert.deepEqual(g.after, [{ from: nodeOf(g, st2.id).id, to: nodeOf(g, st1.id).id }]);
assert.equal(nodeOf(g, st2.id).blocked, true, "前置还开着 = 排队中");
assert.equal(nodeOf(g, st1.id).blocked, undefined);
assert.equal((g as unknown as { edges?: unknown }).edges, undefined);

// B 的视角: 上层 (A 持有的根账, 提问者是人) 是淡色上下文; A 的自派步骤不被拉进来
{
  const gb = dutyGraphOf([s], B.id, names, 10 * MIN);
  assert.equal(nodeOf(gb, kid.id).focus, true);
  assert.equal(nodeOf(gb, root.id).ctx, true, "别人的上层账: 淡, 无文字标签");
  assert.equal(gb.nodes.find((x) => x.msg === st1.id), undefined);
  assert.ok(nodeOf(gb, other.id) && nodeOf(gb, other.id).parent === undefined, "无 for 的活照实画成断开的一棵");
}

// 已关: 仍在图里; 前置交代后不再排队; 过了窗口的已关账不进图
{
  say(s, { author: A, kind: "reply", re: [st1.id], status: "done", statusGiven: true, text: "稿已出" }, { now: 6 * MIN });
  const g2 = dutyGraphOf([s], A.id, names, 10 * MIN);
  assert.deepEqual([nodeOf(g2, st1.id).open, nodeOf(g2, st1.id).status], [false, "done"]);
  assert.equal(nodeOf(g2, st2.id).blocked, undefined, "前置已 done: 不再排队");
  assert.equal(dutyGraphOf([s], A.id, names, 6 * MIN + CLOSED_WINDOW_MS + 1).nodes.find((x) => x.msg === st1.id), undefined);
}

// 祖先看不见 (view-scope 已裁): ghost 占位, 链不断; 祖先是一条普通消息 (不是 duty) = 树根, 不造 ghost
{
  const t = room("dm:vis", [A, B]);
  const orphan = say(t, { author: A, kind: "task", to: [B], text: "子件", for: "gone.99" }, { now: 1 * MIN });
  const gv = dutyGraphOf([t], B.id, names, 10 * MIN);
  const ghost = gv.nodes.find((x) => x.ghost)!;
  assert.deepEqual([ghost.title, ghost.id], [GHOST_TITLE, "ghost:gone.99"]);
  assert.equal(nodeOf(gv, orphan.id).parent, ghost.id);
  assert.equal(ghost.holder + ghost.asker, "", "占位不带任何正文 / 人名");
  const t2 = room("chat:wrV", [A, B, H("U9")]);
  const chat = say(t2, { author: A, kind: "say", text: "随口一句" }, { now: 1 * MIN });
  const sub = say(t2, { author: A, kind: "task", to: [B], text: "照办", for: chat.id }, { now: 2 * MIN });
  const gp = dutyGraphOf([t2], B.id, names, 10 * MIN);
  assert.equal(gp.nodes.some((x) => x.ghost), false);
  assert.equal(nodeOf(gp, sub.id).parent, undefined);
}

// 层数上限: 向上 / 向下各至多 MAX_LAYERS 层 (换处理人才算一层)。C 持有第 6 条, 它问出第 7 条: 链 0..13, 0 离得 6 层、13 离得 6 层 → 都不画
{
  const t = room("dm:chain", [A, B, C]);
  const hs = [A, B, A, B, A, B, C, A, B, A, B, A, B, A];
  const ids: string[] = [];
  hs.forEach((h, i) => {
    ids.push(say(t, { author: i === 0 ? H("U1") : hs[i - 1]!, kind: "task", to: [h], text: "层 " + i, ...(i ? { for: ids[i - 1]! } : { origin: "inbound" as const }) }, { now: (i + 1) * MIN }).id);
  });
  const gc = dutyGraphOf([t], C.id, names, 100 * MIN);
  assert.equal(MAX_LAYERS, 5);
  assert.deepEqual(gc.nodes.map((x) => x.msg).sort(), ids.slice(1, 13).sort());
}
// 同一处理人的自派链不吃层数
{
  const t = room("dm:selfchain", [A, B]);
  const ids: string[] = [];
  for (let i = 0; i < 9; i++) ids.push(say(t, { author: i ? A : H("U1"), kind: "task", to: [A], text: "步 " + i, ...(i ? { for: ids[i - 1]! } : { origin: "inbound" as const }) }, { now: (i + 1) * MIN }).id);
  const leaf = say(t, { author: A, kind: "task", to: [B], text: "叶", for: ids[8]! }, { now: 20 * MIN });
  const gs = dutyGraphOf([t], B.id, names, 100 * MIN);
  assert.equal(gs.nodes.length, 10, "B 持有叶; 上面 9 个同处理人的步骤合起来只算 1 层");
  assert.ok(gs.nodes.some((x) => x.msg === leaf.id));
}

// 多收件人: 每人一条 duty, 各自成节点, 同一个 for 父
{
  const t = room("dm:multi", [A, B, C]);
  const r = say(t, { author: H("U1"), kind: "task", to: [A], text: "根", origin: "inbound" }, { now: 1 * MIN });
  const m = say(t, { author: A, kind: "ask", to: [B, C], text: "你们俩各看一眼", for: r.id }, { now: 2 * MIN });
  const gm = dutyGraphOf([t], A.id, names, 10 * MIN);
  const two = gm.nodes.filter((x) => x.msg === m.id);
  assert.equal(two.length, 2);
  assert.equal(new Set(two.map((x) => x.id)).size, 2, "按 消息 id + 处理人 去重");
  assert.ok(two.every((x) => x.parent === nodeOf(gm, r.id).id));
}

// need: 成员向人反问开的账, 处理人是人, 是下层节点; 人同时也可以是根提问者
{
  const t = room("chat:wrN", [A, B, H("U1")]);
  const r = say(t, { author: H("U1"), kind: "task", to: [A], text: "做 X", origin: "inbound" }, { now: 1 * MIN });
  const q = say(t, { author: A, kind: "reply", re: [r.id], status: "need", statusGiven: true, text: "用哪个方案?" }, { now: 2 * MIN });
  const gn = dutyGraphOf([t], A.id, names, 10 * MIN);
  const nd = gn.nodes.find((x) => x.msg === q.id);
  assert.ok(nd, "need 的账在图里");
  assert.deepEqual([nd.holderWho, nd.askerWho.id], [{ kind: "human", id: "U1" }, A.id]);
  assert.equal(nodeOf(gn, r.id).askerWho.kind, "human");
  assert.equal(nd.parent, nodeOf(gn, r.id).id, "need 没有 for: 挂在它回的那条 duty (re[0]) 下, 不再自成一根");
  // need 被人回掉 (关账) 后仍挂在原父下 (全部视图保连通)
  say(t, { author: H("U1"), kind: "say", text: "方案 B", re: [q.id], origin: "inbound" }, { now: 3 * MIN });
  const g3 = dutyGraphOf([t], A.id, names, 10 * MIN);
  assert.equal(g3.nodes.find((x) => x.msg === q.id)?.parent, nodeOf(g3, r.id).id);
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
// room 视角 (scopeRooms): 种子 = 该 room 的全部 duty (与成员无关); 室内 = focus, 沿 for 补进来的室外上下文 = ctx; 关账行 id = closeMsg
{
  const r1 = room("dm:r1", [A, B]), r2 = room("dm:r2", [A, C]);
  const top = say(r2, { author: C, kind: "task", to: [A], text: "室外的上层" }, { now: 1 * MIN });
  const a1 = say(r1, { author: A, kind: "task", to: [B], text: "室内 1", for: top.id }, { now: 2 * MIN });
  const a2 = say(r1, { author: A, kind: "task", to: [B], text: "室内 2" }, { now: 3 * MIN });
  const done = say(r1, { author: B, kind: "reply", re: [a2.id], status: "done", statusGiven: true, text: "好" }, { now: 4 * MIN });
  say(r2, { author: C, kind: "task", to: [A], text: "室外无关" }, { now: 5 * MIN });
  const gr = dutyGraphOf([r1, r2], "", names, 10 * MIN, undefined, ["dm:r1"]);
  assert.deepEqual(gr.nodes.map((x) => x.msg).sort(), [top.id, a1.id, a2.id].sort(), "室内全部 + for 上溯的室外祖先; 室外无关的账不进");
  assert.deepEqual([top, a1, a2].map((r) => [nodeOf(gr, r.id).focus ?? false, nodeOf(gr, r.id).ctx ?? false]), [[false, true], [true, false], [true, false]], "室内 focus / 室外 ctx");
  assert.equal(nodeOf(gr, a1.id).parent, nodeOf(gr, top.id).id, "室内子件挂在室外父下");
  assert.equal(nodeOf(gr, a2.id).closeMsg, done.id, "已关的带关账行 id");
  assert.equal(nodeOf(gr, a1.id).closeMsg, undefined);
}

// ── 排序: 新的在上 (开账时间降序, 同刻按 seq 降序); 缩进 (parent) 与顺序无关; 前端按数组顺序画, 不另排 ──
{
  const so = room("dm:sort", [A, B]);
  const r1 = say(so, { author: H("U1"), kind: "task", to: [A], text: "根一 (最早)", origin: "inbound" }, { now: 1 * MIN });
  const r2 = say(so, { author: H("U1"), kind: "task", to: [A], text: "根二", origin: "inbound" }, { now: 3 * MIN });
  const k1 = say(so, { author: A, kind: "task", to: [B], text: "根一的子 (早)", for: r1.id }, { now: 4 * MIN });
  const k2 = say(so, { author: A, kind: "task", to: [B], text: "根一的子 (晚)", for: r1.id }, { now: 6 * MIN });
  const r3 = say(so, { author: H("U1"), kind: "task", to: [A], text: "根三 (最新)", origin: "inbound" }, { now: 8 * MIN });
  const gs = dutyGraphOf([so], A.id, names, 10 * MIN);
  const ids = (x: typeof gs) => x.nodes.map((n) => n.msg);
  assert.deepEqual(ids(gs), [r3.id, k2.id, k1.id, r2.id, r1.id], "整体 at 降序: 新的在上 (前端据此分根: 根三 → 根二 → 根一)");
  const sib = gs.nodes.filter((n) => n.parent === nodeOf(gs, r1.id).id).map((n) => n.msg);
  assert.deepEqual(sib, [k2.id, k1.id], "同一父下的兄弟也新的在上");
  assert.deepEqual([k1, k2].map((r) => nodeOf(gs, r.id).parent), [nodeOf(gs, r1.id).id, nodeOf(gs, r1.id).id], "缩进 (parent) 不变");
  // 同一刻开的两条: seq 大的在上
  const sa = room("dm:tie", [A, B]);
  const t1 = say(sa, { author: H("U1"), kind: "task", to: [A], text: "同刻一", origin: "inbound" }, { now: 2 * MIN });
  const t2 = say(sa, { author: H("U1"), kind: "task", to: [A], text: "同刻二", origin: "inbound" }, { now: 2 * MIN });
  assert.deepEqual(ids(dutyGraphOf([sa], A.id, names, 10 * MIN)), [t2.id, t1.id], "同刻: seq 大的在上");
  // 「看不到的上层」占位仍是 nodes 的第一项 (它是根的父, 不参与按时间排序)
  const gg = dutyGraphOf([so], A.id, names, 10 * MIN);
  assert.equal(gg.nodes.some((n) => n.ghost), false);
}
console.log("duty-graph ok");
