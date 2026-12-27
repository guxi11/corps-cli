// /usage 常驻 pane 的纯判据: 屏幕状态分类 + 并发合并 (in-flight, 不缓存结果)。
// 运行: npx tsx tests/quota-pane.test.ts
import assert from "node:assert/strict";
import { classifyUsagePane, makeSingleFlight } from "../daemon/quota.js";

const PROMPT = "❯ \n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents";
const PANEL = " Current session\n  ██ 12% used\n Current week (all models)\n  ██ 30% used";
assert.equal(classifyUsagePane(PROMPT), "ready");
assert.equal(classifyUsagePane("? for shortcuts"), "ready");
assert.equal(classifyUsagePane(`${PANEL}\n${PROMPT}`), "panel"); // 面板在, 先 Esc
assert.equal(classifyUsagePane("Loading…"), "other");
assert.equal(classifyUsagePane(""), "other");

const main = async (): Promise<void> => {
  const flight = makeSingleFlight<number>();
  let runs = 0;
  const slow = async (): Promise<number> => { runs += 1; await new Promise((r) => setTimeout(r, 20)); return runs; };
  const [a, b, c] = await Promise.all([flight(slow), flight(slow), flight(slow)]);
  assert.deepEqual([a, b, c, runs], [1, 1, 1, 1]); // 并发三次只跑一次
  assert.equal(await flight(slow), 2); // 完成即清: 不是结果缓存
  const failing = makeSingleFlight<number>();
  await assert.rejects(failing(async () => { throw new Error("x"); }));
  assert.equal(await failing(async () => 7), 7); // 失败也要清, 不能卡死
  console.log("quota-pane: ok");
};
void main();
