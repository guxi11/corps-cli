// 进展树: blockerOf 分类 / isStale / 按 for 串树 (跨 room、多人同 msg、成环、过滤) / 看板陈年列与 tree 回包。
import assert from "node:assert/strict";
import { buildDutyBoard, type BoardCard, type BoardEnv } from "../src/shared/duty-board.js";
import { blockerOf, buildDutyTree, isStale, STALE_MS, type Blocker, type HolderState } from "../src/shared/duty-tree.js";
import type { RenderNames } from "../src/shared/room.js";
import { H, room, say, uid, W } from "./room-fixture.js";

const MIN = 60_000, HOUR = 60 * MIN;
const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), U = H("U1");
const names: RenderNames = { nameOf: (w) => (w.kind === "human" ? "张三" : w.id), roomLabel: (r) => "L:" + r };
const T = { remindMs: 60 * MIN, groupMs: 120 * MIN };
let n = 0;
const ask = (s: ReturnType<typeof room>, from = A, to = B, at = 0, extra: { for?: string } = {}) =>
  say(s, { author: from, kind: "ask", to: [to], text: "活" + ++n, ...extra }, { now: at });
const reply = (s: ReturnType<typeof room>, id: string, by: typeof B, status: "done" | "need" | "progress" | "canceled", at: number) =>
  say(s, { author: by, kind: "reply", re: [id], status, statusGiven: true, text: "ok" + ++n }, { now: at });

const live: Record<string, HolderState> = {};
const env = (now: number, extra: Partial<BoardEnv> = {}): BoardEnv => ({ names, now, thresholds: T, holderState: (u) => live[u], ...extra });
const idle: HolderState = { alive: true, busy: false };

// ── blockerOf: 优先级 已关 > 陈年 > 人 > 审批 > 在跑 > need > 等下游 > 休眠 / 闲着 ──
{
  const base = { asker: A, holder: B };
  assert.equal(blockerOf({ ...base, closedAt: 1, closeStatus: "done" }, idle), "done");
  assert.equal(blockerOf({ ...base, closedAt: 1, closeStatus: "canceled" }, idle), "dropped");
  assert.equal(blockerOf({ ...base, closedAt: 1, closeStatus: "passed", idleMs: 9e12 }, idle, { staleMs: 1 }), "dropped", "已关的永远不陈年");
  assert.equal(blockerOf({ ...base, idleMs: 25 * HOUR }, { alive: true, busy: true }, { staleMs: STALE_MS }), "stale", "陈年压过在跑");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, idle, { holderGone: true, staleMs: STALE_MS }), "stale", "持有人不在名册");
  assert.equal(blockerOf({ ...base, idleMs: 25 * HOUR }, idle), "idle", "没给 staleMs 就没有陈年");
  assert.equal(blockerOf({ asker: A, holder: U, idleMs: 1 }, undefined), "human", "账在人手上");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, { alive: true, busy: true, parked: true }), "approval", "parked 先于 busy");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, { alive: true, busy: true, waiting: ["Bash"] }), "approval", "挂着企微审批卡 (registry 报 busy) 也是审批");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, { alive: true, busy: true }), "running");
  assert.equal(blockerOf({ ...base, idleMs: 1, lastStatus: "need" }, idle), "peer", "反问了 wizard 提问者: 球在同伴");
  assert.equal(blockerOf({ asker: U, holder: B, idleMs: 1, lastStatus: "need" }, idle), "human", "反问了人: 等人");
  assert.equal(blockerOf({ ...base, idleMs: 1, lastStatus: "need" }, { alive: true, busy: true }), "running", "need 之后被叫醒在跑 = 在跑");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, idle, { openChild: true }), "peer", "在等下游");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, { alive: false, busy: false }), "cold", "pane 不在且有过会话 = 休眠");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, { alive: false, busy: false, starting: true }), "starting", "刚创建 / 启动中 ≠ 休眠");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, undefined), "starting", "名册快照还没到 (刚 spawn) = 启动中, 不当休眠");
  assert.equal(blockerOf({ ...base, idleMs: 1 }, idle), "idle");
  assert.ok(isStale({ idleMs: STALE_MS }, false) && !isStale({ idleMs: STALE_MS - 1 }, false) && !isStale({ idleMs: 0, closedAt: 5 }, true));
}

// ── 树: 人话 → 派 → 孙派 (跨 room), 汇总取最该被看到的 ──
{
  const home = room("chat:g", [A, B, C, U]), dm1 = room("dm:1", [A, B]), dm2 = room("dm:2", [B, C]);
  const human = say(home, { author: U, kind: "say", text: "人话", origin: "inbound" }, { now: 0 });
  assert.ok([...home.duties.values()].some((d) => d.msg === human.id && d.kind === "human"), "夹具: 人话开了 human duty");
  const mid = ask(dm1, A, B, 1 * MIN, { for: human.id });
  const leaf = ask(dm2, B, C, 2 * MIN, { for: mid.id });
  live[B.id] = { alive: true, busy: false }; live[A.id] = { alive: true, busy: false }; live[C.id] = { alive: true, busy: true };
  const b = buildDutyBoard([home, dm1, dm2], { tree: true }, env(10 * MIN));
  const t = b.tree!;
  assert.equal(t.roots.length, 1, "三条账串成一棵");
  const root = t.roots[0]!;
  assert.equal(root.card.msg, human.id);
  assert.deepEqual([root.children[0]!.card.msg, root.children[0]!.children[0]!.card.msg], [mid.id, leaf.id]);
  assert.equal(root.descendants, 2); assert.equal(root.closed, 0);
  assert.equal(root.children[0]!.card.blocker, "peer", "mid 名下 leaf 还开着 → 等下游");
  assert.equal(root.children[0]!.children[0]!.card.blocker, "running");
  assert.equal(root.summary, "peer", "汇总取最靠前的: peer(4) 先于 running(5)");
  assert.equal(t.counts.running, 1); assert.equal(t.counts.peer, 2, "人话 duty (host 持有) 与 mid 都在等下游");
  // 叶子关账: 子树汇总与 closed 计数跟着变
  reply(dm2, leaf.id, C, "done", 5 * MIN);
  const t2 = buildDutyBoard([home, dm1, dm2], { tree: true }, env(10 * MIN)).tree!;
  assert.equal(t2.roots[0]!.closed, 1); assert.equal(t2.roots[0]!.children[0]!.children[0]!.card.blocker, "done");
  // 不请求 tree 就不给 (老前端 / 省 payload)
  assert.equal(buildDutyBoard([home], {}, env(10 * MIN)).tree, undefined);
}

// ── corps-71 形状: 同一持有人在同一 room 对同一个人开着两条账 (旧人话回过 need/progress, 人回话开了新账), 子件 for 只挂在新账上 ──
//    旧账没有自己的子件, 但这件事有下游在推: 不判「闲着」, 与有子件的兄弟同判 peer; 换一个提问方 / 换一个 room 的账不沾光。
{
  const web = room("web:z|a", [A, C, U]), dm = room("dm:a|b", [A, B]);
  const first = say(web, { author: U, kind: "say", text: "配色", origin: "inbound" }, { now: 0 });
  reply(web, first.id, A, "need", 1 * MIN);
  const second = say(web, { author: U, kind: "say", to: [A], text: "每个副本都用领主色", origin: "inbound" }, { now: 2 * MIN });
  say(web, { author: A, kind: "reply", re: [second.id, first.id], status: "progress", statusGiven: true, text: "已起了 B" }, { now: 3 * MIN });
  ask(dm, A, B, 3 * MIN, { for: second.id });
  const other = say(web, { author: C, kind: "ask", to: [A], text: "别人问的" }, { now: 4 * MIN });
  live[A.id] = { alive: true, busy: false }; live[B.id] = { alive: true, busy: true };
  const cards = buildDutyBoard([web, dm], { tree: true }, env(10 * MIN)).tree!.roots.map((r) => r.card);
  const bk = (id: string) => cards.find((c) => c.msg === id)?.blocker;
  assert.equal(bk(second.id), "peer", "新账名下子件开着");
  assert.equal(bk(first.id), "peer", "旧账: 同持有人同提问方的兄弟账有下游在推, 不是闲着");
  assert.equal(bk(other.id), "idle", "换个提问方: 真没人推, 仍是闲着");
}

// ── 没有 for / for 指向不存在的 duty = 自成一根 (退化成平的, 不报错); 排序: 树里最新消息时刻从新到旧 ──
{
  const s = room("adhoc:flat", [A, B, C]);
  const x = ask(s, A, B, 1 * MIN), y = ask(s, A, C, 2 * MIN, { for: "nope.9" });
  live[B.id] = { alive: true, busy: true }; live[C.id] = { alive: false, busy: false };
  const t = buildDutyBoard([s], { tree: true }, env(10 * MIN)).tree!;
  assert.deepEqual(t.roots.map((r) => r.card.msg), [y.id, x.id], "缺省按开/关账时刻: 新的在前");
  assert.ok(t.roots.every((r) => r.children.length === 0 && r.descendants === 0));
  // timeOf = 对话里最新消息的时刻: 更早开的树只要消息更新就排在前面, 不看 blocker / 开账时刻
  const latest = new Map([[x.id, 30 * MIN], [y.id, 3 * MIN]]);
  const t2 = buildDutyTree(t.roots.map((r) => r.card), () => true, 60, (c) => latest.get(c.msg) ?? 0);
  assert.deepEqual(t2.roots.map((r) => r.card.msg), [x.id, y.id], "按树里最新消息时刻排, 不按 blocker");
}

// ── 同一条消息派给多人: 子件挂到「持有人就是子件 asker」的那张卡上 ──
{
  const s = room("adhoc:multi", [A, B, C]);
  const parent = say(s, { author: A, kind: "ask", to: [B, C], text: "分头" }, { now: 0 });
  const kid = ask(s, C, B, 1 * MIN, { for: parent.id });
  const t = buildDutyBoard([s], { tree: true }, env(10 * MIN)).tree!;
  const withKid = t.roots.find((r) => r.children.length)!;
  assert.equal(withKid.card.holder!.id, C.id, "挂在 holder=C 的那张 (C 是子件的 asker)");
  assert.equal(withKid.children[0]!.card.msg, kid.id);
  assert.equal(t.roots.length, 2, "B 那张独立一根");
}

// ── 成环 / 自指: 不丢账、不死循环 ──
{
  const mk = (msg: string, f: string): BoardCard => ({
    key: msg, msg, seq: 1, room: "r", roomLabel: "r", kind: "ask", column: "open", asker: A, askerName: "a", holder: B, holderName: "b",
    summary: msg, for: f, blocker: "idle", openedAt: 1,
  });
  const cyc = buildDutyTree([mk("a", "b"), mk("b", "a"), mk("c", "c")]);
  assert.equal(cyc.roots.length, 2, "自指的 c 自成一根; a↔b 成环只落一个岛 (一个根下挂另一个), 不重复");
  const seen = new Set(cyc.roots.flatMap(function f(r): string[] { return [r.card.msg, ...r.children.flatMap(f)]; }));
  assert.deepEqual([...seen].sort(), ["a", "b", "c"], "成环的孤岛也各有落位, 一条不丢");
}

// ── 仅我相关: 整棵树给, 但只留子树里有我的树; counts 只数留下的树 ──
{
  const s = room("adhoc:who", [A, B, C]);
  const mine = ask(s, A, B, 1 * MIN);
  const kid = ask(s, B, C, 2 * MIN, { for: mine.id });
  const other = say(s, { author: C, kind: "ask", to: [A], text: "别人的" }, { now: 3 * MIN });
  live[A.id] = idle; live[B.id] = idle; live[C.id] = idle;
  const b = buildDutyBoard([s], { tree: true, who: { kind: "wizard", id: C.id } }, env(10 * MIN));
  const roots = b.tree!.roots;
  assert.deepEqual(roots.map((r) => r.card.msg).sort(), [mine.id, other.id].sort(), "C 在 kid 里 (整棵 mine 树) 又是 other 的 asker");
  assert.equal(roots.find((r) => r.card.msg === mine.id)!.children[0]!.card.msg, kid.id, "我相关的那条不被从上下文里剪出来");
  const onlyB = buildDutyBoard([s], { tree: true, who: { kind: "wizard", id: B.id } }, env(10 * MIN)).tree!;
  assert.deepEqual(onlyB.roots.map((r) => r.card.msg), [mine.id], "B 只在 mine 这棵里");
  assert.equal(onlyB.counts.idle, 1, "counts 只数这棵树里的卡: kid 闲着"); assert.equal(onlyB.counts.peer, 1, "mine 在等 kid"); assert.equal(onlyB.counts.running, 0);
  // 看板列仍按 who 收 (树放宽不影响它)
  assert.deepEqual(buildDutyBoard([s], { who: { kind: "wizard", id: B.id } }, env(10 * MIN)).columns.open.cards.map((c) => c.msg).sort(), [mine.id, kid.id].sort());
}

// ── 陈年列: 给了 staleMs 才有; 静默超阈 / 持有人不在名册 → stale 列, 不再占超时 / 开着; 没给则列为空 ──
{
  const D = W(uid(9));
  const s = room("adhoc:stale", [A, B, C, D]);
  const old = ask(s, A, B, 0), fresh = ask(s, A, C, 47 * HOUR), gone = ask(s, A, D, 47 * HOUR + 1, {});
  live[B.id] = idle; live[C.id] = idle;
  const now = 48 * HOUR;
  const plain = buildDutyBoard([s], {}, env(now, { known: () => true }));
  assert.equal(plain.columns.stale.total, 0, "没给 staleMs: 没有陈年, 行为与旧版一致");
  assert.ok(plain.columns.overdue.total >= 1);
  const b = buildDutyBoard([s], {}, env(now, { staleMs: STALE_MS, known: (u) => u !== D.id }));
  assert.deepEqual(b.columns.stale.cards.map((c) => c.msg), [old.id, gone.id], "静默 48h 与持有人不在名册 (刚开也算) 都进陈年; 静默久的在前");
  assert.ok(!b.columns.overdue.cards.some((c) => c.msg === old.id) && !b.columns.open.cards.some((c) => c.msg === old.id));
  assert.ok([...b.columns.open.cards, ...b.columns.overdue.cards].some((c) => c.msg === fresh.id), "1h 前的不陈年 (照常在 开着 / 超时)");
  assert.equal(b.columns.stale.cards[0]!.blocker, "stale");
  // 陈年不会被自动关: 账仍开着 (卡片没有 closedAt)
  assert.equal(b.columns.stale.cards[0]!.closedAt, undefined);
}

// ── 持有人不在名册 (known=false) 且 wizard → 陈年, 哪怕刚开 ──
{
  const s = room("adhoc:gone", [A, B]);
  const d = ask(s, A, B, 1 * MIN);
  const b = buildDutyBoard([s], {}, env(2 * MIN, { staleMs: STALE_MS, known: () => false }));
  assert.deepEqual(b.columns.stale.cards.map((c) => c.msg), [d.id]);
  const keep = buildDutyBoard([s], {}, env(2 * MIN, { known: () => false }));
  assert.equal(keep.columns.stale.total, 0);
}

// ── 卡片透传 for ──
{
  const s = room("adhoc:pass", [A, B]);
  const p = ask(s, A, B, 0);
  const k = say(s, { author: B, kind: "ask", to: [A], text: "子", for: p.id } as never, { now: 1 }) as { id: string };
  const b = buildDutyBoard([s], {}, env(2 * MIN));
  const c = b.columns.open.cards.find((x) => x.msg === k.id)!;
  assert.equal(c.for, p.id);
  assert.equal(b.columns.open.cards.find((x) => x.msg === p.id)!.for, undefined);
}

// ── treeLimit 上界: 调用方 (/api/duties?treeLimit=) 给再大也封顶 200, 翻页靠 treeOffset ──
{
  const s = room("adhoc:cap", [A, B]);
  for (let i = 0; i < 250; i++) ask(s, A, B, i);
  const page = (q: { treeLimit?: number; treeOffset?: number }) => buildDutyBoard([s], { tree: true, ...q }, env(10 * HOUR)).tree!;
  const big = page({ treeLimit: 99999 });
  assert.equal(big.roots.length, 200, "treeLimit=99999 → 封顶 200 棵");
  assert.equal(big.total, 250, "total 不受封顶影响");
  assert.equal(page({ treeLimit: 200 }).roots.length, 200);
  assert.equal(page({ treeLimit: 7 }).roots.length, 7, "未超上界原样");
  assert.equal(page({}).roots.length, 60, "缺省 60");
  assert.equal(page({ treeLimit: 0 }).roots.length, 60, "0 / 非法 → 缺省 60");
  assert.equal(page({ treeLimit: 99999, treeOffset: 200 }).roots.length, 50, "翻页取余下的 50");
}

// ── 配额按最新优先 (不再按对话去重): 同对话多根不被「一对话一根」挤掉; 分页 offset/limit 稳定、不重不漏 ──
{
  const mkCard = (msg: string, roomId: string, openedAt: number, blocker: Blocker = "idle"): BoardCard => ({
    key: msg, msg, seq: 1, room: roomId, roomLabel: roomId, kind: "ask", column: "open",
    asker: A, askerName: "a", holder: B, holderName: "b", summary: msg, blocker, openedAt,
  });
  // 300 个对话各 1 根 + 最近对话 chat:hot 有 5 条同刻的根: limit=10 时 hot 的 5 条全在 (旧版只留 1 条)
  const base = Array.from({ length: 300 }, (_, i) => mkCard("c" + i, "chat:r" + i, 1));
  const hot = [0, 1, 2, 3, 4].map((i) => mkCard("hot" + i, "chat:hot", 2));
  const timeOf = (c: BoardCard) => (c.room === "chat:hot" ? 1000 : 1000 - Number(c.room.slice(6)) - 1);
  const p0 = buildDutyTree(base.concat(hot), () => true, 10, timeOf, 0);
  assert.equal(p0.total, 305, "total 是全部根数, 不受 limit 影响");
  assert.deepEqual(p0.roots.map((r) => r.card.msg).slice(0, 5), ["hot0", "hot1", "hot2", "hot3", "hot4"], "最新的 5 条同对话根全在, 排最前");
  assert.deepEqual(p0.roots.map((r) => r.card.msg).slice(5), ["c0", "c1", "c2", "c3", "c4"], "其余名额按时间给最新的其它对话");
  const p1 = buildDutyTree(base.concat(hot), () => true, 10, timeOf, 10);
  assert.deepEqual(p1.roots.map((r) => r.card.msg), ["c5", "c6", "c7", "c8", "c9", "c10", "c11", "c12", "c13", "c14"], "翻页取到后续");
  // 逐页翻完: 总数对上、不重不漏
  const seen: string[] = [];
  for (let off = 0; off < p0.total; off += 60) buildDutyTree(base.concat(hot), () => true, 60, timeOf, off).roots.forEach((r) => seen.push(r.card.msg));
  assert.equal(seen.length, 305); assert.equal(new Set(seen).size, 305, "翻页无重复");
  // 场景回归: 250 个对话 > limit 200, 最新对话 11 条同根都要看得见
  const many = Array.from({ length: 250 }, (_, i) => mkCard("m" + i, "chat:m" + i, 1));
  const manyHot = Array.from({ length: 11 }, (_, i) => mkCard("mh" + i, "chat:hot", 2));
  const t200 = buildDutyTree(many.concat(manyHot), () => true, 200, (c) => (c.room === "chat:hot" ? 9999 : 100 + Number(c.room.slice(6))), 0);
  assert.equal(t200.roots.length, 200);
  assert.equal(t200.roots.filter((r) => r.card.room === "chat:hot").length, 11, "同对话 11 条根全部保留");
  // 同刻同 blocker 同 openedAt: 按 key 定序稳定, 相邻页不重不漏
  const tie = ["k1", "k2", "k3", "k4", "k5"].map((k) => mkCard(k, "chat:tie", 1));
  const q0 = buildDutyTree(tie, () => true, 2, () => 5, 0), q1 = buildDutyTree(tie, () => true, 2, () => 5, 2);
  assert.deepEqual(q0.roots.map((r) => r.card.msg), ["k1", "k2"]);
  assert.deepEqual(q1.roots.map((r) => r.card.msg), ["k3", "k4"], "分页稳定不重");
  // 按 room 补树 (rooms): 热群 300 根把 chat:old 挤出首页; 给 rooms 就不分页、只回落在这些对话里的根 (room 或 topRoom 命中), 子树随根带出
  const crowd = Array.from({ length: 300 }, (_, i) => mkCard("w" + i, "chat:wr", 1));
  const oldRoot = mkCard("o1", "chat:old", 1), oldKid = { ...mkCard("o2", "dm:x", 1), for: "o1" }, moved = { ...mkCard("o3", "dm:y", 1), topRoom: "chat:old" };
  const tOf = (c: BoardCard) => (c.room === "chat:wr" ? 9000 : 100);
  const page = buildDutyTree([...crowd, oldRoot, oldKid, moved], () => true, 60, tOf, 0);
  assert.ok(!page.roots.some((r) => r.card.msg === "o1"), "首页里没有 chat:old 的根 (被热群挤出去)");
  const byRoom = buildDutyTree([...crowd, oldRoot, oldKid, moved], () => true, 60, tOf, 0, new Set(["chat:old"]));
  assert.deepEqual(byRoom.roots.map((r) => r.card.msg).sort(), ["o1", "o3"], "按 room 取回 chat:old 的根 + 归并过来的根 (topRoom)");
  assert.deepEqual(byRoom.roots.find((r) => r.card.msg === "o1")!.children.map((c) => c.card.msg), ["o2"], "子树随根带出");
  assert.equal(buildDutyTree(crowd, () => true, 50, tOf, 120, new Set(["chat:wr"])).roots.length, 50, "rooms 模式忽略 offset, 至多 limit 棵");
}

const _typecheck: Blocker = "idle"; void _typecheck;
console.log("duty-tree.test.ts: ok");
