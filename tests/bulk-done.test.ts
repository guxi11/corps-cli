// 批量标已完成的候选规则 (src/web/chat.js 里 <bulk-done-pure> 标记之间的纯函数): 排除置顶 / 仍有未结 duty / 已标记 / 没消息 / 太新。
// 浏览器是另一个测试 (tests/bulk-done.dom.mjs); 这里把那段源码抠出来直接跑。运行: npx tsx tests/bulk-done.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/web/chat.js", import.meta.url), "utf8");
const m = src.match(/\/\/ <bulk-done-pure>\n([\s\S]*?)\n\s*\/\/ <\/bulk-done-pure>/);
assert.ok(m, "找得到 <bulk-done-pure> 标记块");
type Top = { room: string; st: string };
const candidates = new Function(m![1]! + "\nreturn bulkDoneCandidates;")() as (tops: Top[], cut: number, prefs: { done: Record<string, unknown>; pin: Record<string, unknown> }, atOf: (t: Top) => number) => Top[];

const CUT = 1000;
const at: Record<string, number> = { ok: 500, ok2: 999, fresh: 1000, empty: 0, pinned: 10, run: 10, stale: 10, marked: 10 };
const tops: Top[] = [
  { room: "ok", st: "done" }, { room: "ok2", st: "done" },
  { room: "fresh", st: "done" }, { room: "empty", st: "done" },
  { room: "pinned", st: "done" }, { room: "run", st: "run" }, { room: "stale", st: "stale" }, { room: "marked", st: "done" },
  { room: "", st: "done" },
];
const prefs = { done: { marked: { at: 1, seq: 1 } }, pin: { pinned: { at: 5 } } };
const got = candidates(tops, CUT, prefs, (t) => at[t.room] ?? 10).map((t) => t.room);
assert.deepEqual(got, ["ok", "ok2"], "只留 早于 cut + 没未结 duty + 未置顶 + 未标记 (fresh=恰好 cut 不算旧; empty=无消息; run/stale 仍有账; 空 room id 丢掉)");
assert.deepEqual(candidates([], CUT, prefs, () => 1), [], "空列表");
assert.deepEqual(tops.map((t) => t.st), ["done", "done", "done", "done", "done", "run", "stale", "done", "done"], "不改入参");
console.log("bulk-done: 候选规则 (置顶 / 未结 duty / 已标记 / 太新 / 无消息 都排除) ok");
