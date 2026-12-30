// 阶段一 B (charter-slimming §8.2 ①②): 名册推送表只逐行列「在忙 / 挂起 / 空闲且热且没过交接线」的,
// 其余合成一行个数; 变动行只因 state / 职责变而推, ctx 跨档与冷热翻转不推。
import assert from "node:assert/strict";
import { hiddenLine, isHot, rosterPart, seenOf, sigOf, type SnapRow } from "../src/daemon/notices.js";

const r = (o: Partial<SnapRow> & { name: string }): SnapRow => ({ state: "idle", job: "j", ctx: 20_000, cold: false, ...o });
const text = (p: ReturnType<typeof rosterPart>, keys: string[] = []) => p(seenOf(keys));

// ── isHot ──
assert.equal(isHot(r({ name: "a" })), true, "空闲 + 热 + 未过线 = 列");
assert.equal(isHot(r({ name: "a", state: "busy", cold: true, over: true })), true, "忙的一律列");
assert.equal(isHot(r({ name: "a", state: "parked", cold: true })), true, "挂在审批卡上的一律列");
assert.equal(isHot(r({ name: "a", cold: true })), false, "缓存冷不列");
assert.equal(isHot(r({ name: "a", over: true })), false, "ctx 过线不列");
assert.equal(isHot(r({ name: "a", state: "-", ctx: undefined, cold: undefined })), false, "无会话不列");
assert.equal(isHot(r({ name: "a", cold: undefined, ctx: undefined })), true, "冷热读不到 ≠ 冷, 仍列");

// ── hiddenLine ──
assert.deepEqual(hiddenLine([]), []);
assert.deepEqual(
  hiddenLine([r({ name: "a", state: "-" }), r({ name: "b", over: true }), r({ name: "c", cold: true }), r({ name: "d", cold: true, over: true })]),
  ["+4 not listed (1 no-session · 2 over-handoff-line · 1 cold) — wizard_roster"],
);

// ── sigOf: 只认 state 与职责 ──
assert.equal(sigOf(r({ name: "a", ctx: 10_000 })), sigOf(r({ name: "a", ctx: 190_000, cold: true, over: true })), "ctx / 冷热 / 过线不改签名");
assert.notEqual(sigOf(r({ name: "a" })), sigOf(r({ name: "a", state: "busy" })), "state 变改签名");
assert.notEqual(sigOf(r({ name: "a" })), sigOf(r({ name: "a", job: "k" })), "职责变改签名");

// ── 整表 ──
const rows: SnapRow[] = [
  r({ name: "hot1" }), r({ name: "busy1", state: "busy", cold: true, over: true }),
  r({ name: "cold1", cold: true }), r({ name: "full1", over: true }), r({ name: "none1", state: "-", ctx: undefined, cold: undefined }),
];
const full = text(rosterPart([], "", () => rows));
assert.match(full.text, /hot1,idle/);
assert.match(full.text, /busy1,busy/);
assert.doesNotMatch(full.text, /cold1|full1|none1/, "冷 / 满 / 无会话不逐行列");
assert.match(full.text, /\+3 not listed \(1 no-session · 1 over-handoff-line · 1 cold\) — wizard_roster/);
assert.deepEqual(full.keys.filter((k) => k.startsWith("v:")).sort(), ["v:busy1=busy|j", "v:hot1=idle|j"], "只给列出的行记基线");
// 全是不热的: 不出空表头, 只给个数一行
const onlyRest = text(rosterPart([], "", () => [r({ name: "c", cold: true })]));
assert.doesNotMatch(onlyRest.text, /name,state/);
assert.match(onlyRest.text, /\+1 not listed \(1 cold\)/);
// 空快照照旧不出声
assert.equal(text(rosterPart([], "", () => [])).text, "");

// ── 变动行 ──
const base = full.keys;
const delta = (now: SnapRow[]) => text(rosterPart([], "", () => now), base);
assert.equal(delta(rows.map((x) => ({ ...x }))).text, "", "没变 = 不推");
assert.equal(delta([r({ name: "hot1", ctx: 190_000, over: true, cold: true }), ...rows.slice(1)]).text, "", "ctx 跨档 / 冷热 / 过线翻转 = 不推");
assert.match(delta([r({ name: "hot1", state: "busy" }), ...rows.slice(1)]).text, /Changed since last table[\s\S]*hot1,busy/, "state 变照推");
assert.match(delta([r({ name: "hot1", job: "新职责" }), ...rows.slice(1)]).text, /hot1,idle.*新职责/, "职责变照推");
assert.match(delta([...rows.slice(0, 2), r({ name: "cold1", cold: false }), ...rows.slice(3)]).text, /cold1,idle/, "新近变热、没告诉过的 = 推 (能接活了)");
assert.equal(delta([...rows.slice(0, 2), r({ name: "cold1", cold: true, state: "busy" }), ...rows.slice(3)]).text.includes("cold1,busy"), true, "没基线但在忙 = 推");
assert.doesNotMatch(delta([...rows.slice(0, 2), r({ name: "newcold", cold: true }), ...rows.slice(2)]).text, /newcold/, "没基线又不热 = 不新增噪声");
assert.match(delta([r({ name: "hot1", state: "busy", cold: true, over: true }), ...rows.slice(1)]).text, /hot1,busy/, "有基线的转成不热 + state 变 = 照推");
assert.equal(delta([r({ name: "hot1", cold: true }), ...rows.slice(1)]).text, "", "有基线、仅冷了 = 不推");

console.log("roster-push ok");
