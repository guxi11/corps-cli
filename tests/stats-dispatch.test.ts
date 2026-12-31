// 统计视图的四项分派度量: 管家忙时占比 (60s 采样 so / sb) · 派出 → 首个回话的延迟 (first-reply) ·
// 同一 duty 的 amend 次数 · 返工 (redo) 与合并冲突 (merge 行, 集成脚本写)。纯核心 + 账本翻译。
// 运行: npx tsx tests/stats-dispatch.test.ts
import assert from "node:assert/strict";
import { applyOp, judge, type AmendOp, type Draft, type RoomOp, type RoomState } from "../src/shared/room.js";
import { statEventsOfOps } from "../src/shared/stats-events.js";
import { buildLanes, buildView, dedupeRows, EVENT_NAMES, foldRows, isStatRow, mergeBuckets, type EventRow, type SampleRow, type StatRow } from "../src/shared/stats.js";
import { sampleOf } from "../src/daemon/stats-sampler.js";
import { H, W, room, uid } from "./room-fixture.js";

const A = uid(1), B = uid(2), C = uid(3);
const targetOf = (u: string): string | undefined => ({ [A]: "chat:a", [B]: "chat:b", [C]: "chat:c" })[u];
const R = "dm:x";

/** judge → 先用落账前的状态翻译事件 (与 daemon 的 hubStore 旁路同序) → 再 apply。 */
const post = (s: RoomState, d: Partial<Draft> & { author: Draft["author"] }, now: number): { row: Extract<RoomOp, { op: "msg" }>; ev: EventRow[] } => {
  const v = judge(s, { kind: "say", text: "x", origin: "tool", ...d }, { now });
  if (!v.ok) throw new Error("judge rejected: " + v.status + " " + v.reason);
  const ev = statEventsOfOps(s, [v.row], targetOf);
  applyOp(s, v.row);
  return { row: v.row, ev };
};
const firsts = (ev: readonly EventRow[]): EventRow[] => ev.filter((e) => e.e === "first-reply");

// ── 2. 派出 → 首个回话 ────────────────────────────────────────────────
{
  const s = room(R, [W(A), W(B), W(C), H("U1")], 1_000);
  const ask = post(s, { author: W(A), kind: "ask", to: [W(B)], text: "干活" }, 10_000).row;
  // 非处理人在线程里说话不算
  assert.deepEqual(firsts(post(s, { author: W(C), kind: "reply", re: [ask.id], text: "我插一句" }, 12_000).ev), [], "非处理人的线程回复不算首个回话");
  const p1 = post(s, { author: W(B), kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "在做" }, 70_000).ev;
  assert.deepEqual(firsts(p1), [{ k: "r", t: 70_000, e: "first-reply", w: "chat:b", room: R, src: ask.id, ms: 60_000 }], "处理人的第一行 progress: ms = 开账 → 它");
  assert.deepEqual(firsts(post(s, { author: W(B), kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "还在做" }, 80_000).ev), [], "第二行不再记");
  assert.deepEqual(firsts(post(s, { author: W(B), kind: "reply", re: [ask.id], status: "done", statusGiven: true, text: "好了" }, 90_000).ev), [], "关账那行也不是第一行");

  // 第一行就是 done (任何 status 都算); 自派步骤不算派出
  const ask2 = post(s, { author: W(A), kind: "task", to: [W(C)], text: "再干" }, 100_000).row;
  assert.equal(firsts(post(s, { author: W(C), kind: "reply", re: [ask2.id], text: "做完了" }, 105_000).ev)[0]?.ms, 5_000, "第一行直接交代 (缺省 status = done) 也记");
  const self = post(s, { author: W(A), kind: "task", to: [W(A)], text: "自派一步" }, 110_000).row;
  assert.equal(self.self, true, "前提: 收件人全是自己 = 自派行");
  assert.deepEqual(firsts(post(s, { author: W(A), kind: "reply", re: [self.id], text: "步骤完" }, 111_000).ev), [], "自派步骤不是派出");

  // 回在追问行上 (沿 re 链认回 duty): 也算这条 duty 的第一行, 且只算一次
  const ask3 = post(s, { author: W(A), kind: "ask", to: [W(B)], text: "第三件" }, 120_000).row;
  const follow = post(s, { author: W(A), kind: "say", re: [ask3.id], text: "补一句: 顺带看下 X" }, 121_000).row;
  const viaFollow = firsts(post(s, { author: W(B), kind: "reply", re: [follow.id], status: "progress", statusGiven: true, text: "收到" }, 150_000).ev);
  assert.deepEqual(viaFollow.map((e) => [e.src, e.ms]), [[ask3.id, 30_000]], "回在追问行上 = 回到 duty 线程里");
  assert.deepEqual(firsts(post(s, { author: W(B), kind: "reply", re: [follow.id], status: "progress", statusGiven: true, text: "还在" }, 160_000).ev), [], "沿 re 链认回的也只记第一次");

  // ── 3. amend / 4. redo 的翻译 ───────────────────────────────────────
  const amend: AmendOp = { op: "amend", at: 125_000, room: R, duty: ask3.id, by: W(A), text: "改一下" };
  assert.deepEqual(statEventsOfOps(s, [amend], targetOf), [{ k: "r", t: 125_000, e: "amend", w: "chat:a", room: R, src: ask3.id }], "amend → 记在改的人名下, src = duty id");
  const redo = post(s, { author: W(A), kind: "ask", to: [W(B)], text: "返工", redo: ask.id }, 200_000).ev;
  assert.deepEqual(redo.filter((e) => e.e === "redo"), [{ k: "r", t: 200_000, e: "redo", w: "chat:a", room: R, src: ask.id }], "带 redo 的 ask → redo 事件");
}

// ── 1. 管家忙时占比: 采样写口 ─────────────────────────────────────────
{
  const smp = sampleOf({
    live: [
      { target: "chat:g1", uid: A, idleVerdict: false, parked: false, steward: true }, // 管家, 工作中
      { target: "chat:g2", uid: B, idleVerdict: true, parked: false, steward: true },  // 管家, 闲着
      { target: "chat:g3", uid: C, idleVerdict: true, parked: true, steward: true },   // 管家, 停在审批卡 —— 在线, 不算忙
      { target: "chat:x#s", uid: uid(4), idleVerdict: false, parked: false },          // 不是管家
    ],
    owing: new Set(), cold: 0,
  }, 5_000);
  assert.deepEqual([smp.so, smp.sb], [3, 1], "so = 在线管家数, sb = 其中工作中的");
  const none = sampleOf({ live: [{ target: "chat:x#s", idleVerdict: false, parked: false }], owing: new Set(), cold: 0 }, 5_000);
  assert.equal("so" in none || "sb" in none, false, "没有管家在线: 不写字段 (行保持紧凑)");
}

// ── 聚合: 四项进视图 ─────────────────────────────────────────────────
const T0 = Date.UTC(2026, 11, 30, 0, 0, 0);
const at = (min: number): number => T0 + min * 60_000;
const smp = (min: number, extra: Partial<SampleRow>): SampleRow => ({ k: "s", t: at(min), wk: 1, pk: 0, id: 0, cd: 0, ow: 0, ...extra });
const ev = (min: number, e: EventRow["e"], extra: Partial<EventRow> = {}): EventRow => ({ k: "r", t: at(min), e, ...extra });
const rows: StatRow[] = [
  smp(1, { so: 2, sb: 1 }), smp(2, { so: 2, sb: 2 }), smp(3, {}),            // 老行没有 so / sb: 不计入
  smp(400, { so: 4, sb: 1 }),                                                // 另一个 5 分钟桶
  ev(5, "first-reply", { src: "m1", ms: 10_000 }), ev(6, "first-reply", { src: "m2", ms: 20_000 }),
  ev(300, "first-reply", { src: "m3", ms: 3 * 3600_000 }),                   // 等了 3 小时也装得下
  ev(7, "amend", { src: "m1" }), ev(8, "amend", { src: "m1" }), ev(500, "amend", { src: "m1" }), ev(9, "amend", { src: "m2" }), // m1 跨桶 3 次
  ev(10, "redo", { src: "m0" }), ev(11, "redo", { src: "m9" }),
  ev(20, "merge", { w: "lead", src: "wt/a", n: 0, ms: 4_000 }), ev(30, "merge", { w: "lead", src: "wt/b", n: 3, ms: 9_000 }), ev(40, "merge", { w: "lead", src: "wt/c", n: 2, ms: 9_000 }),
];
for (const e of ["first-reply", "amend", "redo", "merge"]) assert.ok(EVENT_NAMES.includes(e as never) && isStatRow({ k: "r", t: 1, e }), e + " 是合法事件行");
assert.ok(isStatRow({ k: "r", t: 1, e: "merge", w: "lead", src: "wt/a", n: 0, ms: 1 }), "契约里的 merge 行原样认得");

const dayLo = T0, dayHi = T0 + 86_400_000;
const view = buildView(foldRows(rows, dayLo, dayHi), "24h", dayHi);
const d = view.dispatch;
assert.deepEqual(d.steward, { busy: 4, online: 8, ratio: 0.5 }, "管家忙时占比 = Σsb / Σso; 没有字段的老行不进分母");
assert.equal(d.firstReply.n, 3);
assert.ok(d.firstReply.p50! >= 17_000 && d.firstReply.p50! <= 23_000, "p50 ≈ 20s (对数箱插值, 误差 < 一箱): " + d.firstReply.p50);
assert.ok(d.firstReply.p90! > 3600_000, "p90 落在 3 小时那条上: " + d.firstReply.p90);
assert.deepEqual(d.amend, { duties: 2, total: 4, max: 3 }, "被 amend 的 duty 数 / 总次数 / 单条最多 (跨桶按 duty id 合并)");
assert.deepEqual(d.rework, { redo: 2, merges: 3, conflicted: 2, conflictFiles: 5 }, "返工行数 / 合并次数 / 有冲突的次数 / 冲突文件总数");

// 可相加: 拆成两段各自折叠再合并 = 一次折叠 (过去日子的 agg 与今天现算拼得起来)
const mid = at(240);
const split = mergeBuckets(foldRows(rows, dayLo, mid), foldRows(rows, mid, dayHi));
assert.deepEqual(buildView(split, "24h", dayHi).dispatch, d, "分段折叠后合并, 结果不变");

// 回填 + 实时撞同一条: 去重 (r 行键含 src —— 同一刻两条不同分支的 merge 不被吃掉)
assert.equal(dedupeRows([...rows, ...rows]).length, rows.length);
const twin = [ev(50, "merge", { w: "lead", src: "wt/x", n: 1 }), ev(50, "merge", { w: "lead", src: "wt/y", n: 1 })];
assert.equal(dedupeRows(twin).length, 2, "同一毫秒不同分支是两次合并");

// 老桶 (agg 没有 dd / so) 与没有数据的窗口: 全是零 / null, 不抛
const empty = buildView({}, "6h", dayHi).dispatch;
assert.deepEqual(empty, { steward: { busy: 0, online: 0, ratio: null }, firstReply: { n: 0, p50: null, p90: null }, amend: { duties: 0, total: 0, max: 0 }, rework: { redo: 0, merges: 0, conflicted: 0, conflictFiles: 0 } });
const oldAgg = JSON.parse(JSON.stringify(foldRows([smp(1, {}), ev(5, "overdue-remind")], dayLo, dayHi)));
assert.deepEqual(buildView(mergeBuckets(oldAgg, foldRows(rows, dayLo, dayHi)), "24h", dayHi).dispatch, d, "老桶并进来不改新度量");

// 分派事件不上泳道 (前端只认停滞类标记)
const lanes = buildLanes(rows.map((r) => (r.k === "r" ? { ...r, w: "chat:a" } : r)), dayLo, dayHi);
assert.deepEqual(lanes.lanes.flatMap((l) => l.marks), [], "first-reply / amend / redo / merge 都不打泳道标记");

console.log("stats-dispatch: ok");
