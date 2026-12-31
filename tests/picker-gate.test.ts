// picker 哨兵抓屏门: 静止 pane 跳过, 一切拿不准的情况都抓
// 运行: npx tsx tests/picker-gate.test.ts
import assert from "node:assert/strict";
import { BUSY_ACTIVE_MS, BUSY_REFRESH_MS, busySkip, memoAfter, modalStill, parseActivity, pickerDue, REFRESH_MS, SETTLE_MS } from "../src/daemon/session/picker-gate.js";

const NOW = 1_800_000_000_000;
const sec = (ms: number): number => Math.floor(ms / 1000);

assert.deepEqual([...parseActivity("%1\t1799999000\n%2\t0\nbad\n%3\tx\n%4\t1799999100\r\n")], [["%1", 1799999000], ["%4", 1799999100]], "坏行 / 0 / 非数字丢弃");

const act = sec(NOW - 60_000);
const memo = { act, at: NOW - 5_000 };
assert.equal(pickerDue({ memo, act, now: NOW, modal: false }), false, "活动没动 + 非 modal + 刚抓过 = 跳过");
assert.equal(pickerDue({ memo, act: act + 1, now: NOW, modal: false }), true, "活动时间动了 = 抓");
assert.equal(pickerDue({ memo: undefined, act, now: NOW, modal: false }), true, "没抓过 = 抓");
assert.equal(pickerDue({ memo, act: undefined, now: NOW, modal: false }), true, "tmux 问不出活动时间 = 抓 (退回旧行为)");
assert.equal(pickerDue({ memo, act, now: NOW, modal: true }), true, "上回是确认框 = 每拍都抓 (发卡重试 / 本地按掉要作废卡)");
assert.equal(pickerDue({ memo: { act, at: NOW - REFRESH_MS }, act, now: NOW, modal: false }), true, "到兜底刷新期 = 抓");
assert.equal(pickerDue({ memo: { act, at: NOW - REFRESH_MS + 1 }, act, now: NOW, modal: false }), false, "差 1ms 不到兜底");

// 同一秒内后到的输出看不出活动时间变化 → 刚有动静的 pane 不记, 下一拍无条件再抓
assert.equal(memoAfter(sec(NOW - SETTLE_MS + 1000), NOW), undefined, "活动距此刻不足 SETTLE_MS = 不记");
assert.deepEqual(memoAfter(sec(NOW - SETTLE_MS - 1000), NOW), { act: sec(NOW - SETTLE_MS - 1000), at: NOW }, "落定后才记");
assert.equal(memoAfter(undefined, NOW), undefined);
// 端到端: 落定前抓过的 pane, 下一拍 memo 为空 → 必抓
assert.equal(pickerDue({ memo: memoAfter(sec(NOW - 500), NOW), act: sec(NOW - 500), now: NOW + 5000, modal: false }), true);

// 忙 pane 隔拍: 上回抓到 spinner 且输出还在动才跳; 没抓到过 spinner / 屏已落定 / 到兜底期 / 问不出活动时间 都照抓
{
  const now = 1_800_000_000_000, fresh = Math.floor(now / 1000);
  assert.equal(busySkip({ busyAt: now - 5000, act: fresh, now }), true, "还在转圈: 跳");
  assert.equal(busySkip({ busyAt: undefined, act: fresh, now }), false, "没抓到过 spinner: 抓");
  assert.equal(busySkip({ busyAt: now - 5000, act: fresh - 4, now }), true, "pane 表最多旧 3s + 秒精度: 4s 前的输出仍算在动");
  assert.equal(busySkip({ busyAt: now - 5000, act: fresh - BUSY_ACTIVE_MS / 1000, now }), false, "静过 BUSY_ACTIVE_MS: 抓");
  assert.equal(busySkip({ busyAt: now - BUSY_REFRESH_MS, act: fresh, now }), false, "到忙 pane 兜底期: 抓");
  assert.equal(busySkip({ busyAt: now - 5000, act: undefined, now }), false, "问不出活动时间: 抓");
  const memo = { act: fresh - 600, at: now - 5000 };
  assert.equal(modalStill({ memo, act: fresh - 600, now, handled: true }), true, "同一只框已处理、此后没输出: 跳");
  assert.equal(modalStill({ memo, act: fresh - 600, now, handled: false }), false, "没处理过 (发卡失败要重试): 抓");
  assert.equal(modalStill({ memo, act: fresh - 1, now, handled: true }), false, "有了新输出: 抓");
  assert.equal(modalStill({ memo: undefined, act: fresh - 600, now, handled: true }), false, "没记过: 抓");
  assert.equal(modalStill({ memo: { ...memo, at: now - REFRESH_MS }, act: fresh - 600, now, handled: true }), false, "兜底期: 抓");
}
console.log("picker-gate tests passed");
