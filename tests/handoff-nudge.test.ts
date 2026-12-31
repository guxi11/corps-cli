// 交接提醒: 越线才带 / 首次完整指引、之后短句 / 窗口内不重复 / 宪章不再讲何时交接。
import assert from "node:assert/strict";
import { judgeHandoff, handoffNudgeText, type HandoffSeen } from "../src/daemon/handoff-nudge.js";

const LINE = 200_000;
const run = (ctxs: readonly number[]) => ctxs.reduce<{ seen?: HandoffSeen; out: string[] }>((acc, c) => {
  const v = judgeHandoff(c, LINE, acc.seen);
  return { seen: c >= LINE ? v.next : acc.seen, out: [...acc.out, v.fire ? (v.first ? "full" : "short") : "-"] };
}, { out: [] });

// 未越线不带
assert.deepEqual(run([50_000, 150_000, 199_999]).out, ["-", "-", "-"]);
// 首次越线完整指引, 窗口内 (涨幅 <50k 且注入 <40 次) 不重复
assert.deepEqual(run([200_000, 210_000, 230_000, 240_000]).out, ["full", "-", "-", "-"]);
// 涨过 50k 再提一次, 且是短句
assert.deepEqual(run([200_000, 260_000]).out, ["full", "short"]);
// 注入次数够 40 也再提一次
const many = run([200_000, ...Array(41).fill(201_000)]).out;
assert.equal(many[0], "full");
assert.equal(many.filter((x) => x === "short").length, 1);
assert.equal(many.filter((x) => x === "full").length, 1);

const full = handoffNudgeText(210_000, true);
for (const frag of ["交接不是压缩", "缓存一冷还要整段重写", "handoff({brief})", "wizard_remember", "做完这一段再交", "210k"])
  assert.ok(full.includes(frag), `完整指引缺: ${frag}`);
const short = handoffNudgeText(260_000, false);
assert.ok(short.includes("260k") && short.includes("`handoff`") && short.length < full.length + 40, "短句仍点名 handoff");
assert.ok(!short.includes("交接不是压缩"), "短句不重复完整指引");

console.log("handoff-nudge ok");
