// shutdown 前等在途入站: 登记 / 摘除 / 带上限的 drain。
import assert from "node:assert/strict";
import { createInflight, SHUTDOWN_INBOUND_DRAIN_MS } from "../src/daemon/inflight.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

assert.ok(SHUTDOWN_INBOUND_DRAIN_MS > 0 && SHUTDOWN_INBOUND_DRAIN_MS <= 10_000);
ok("drain 上限是个小常量 (远小于 systemd / launchd 的 stop 超时)");

{
  const f = createInflight();
  assert.equal(await f.drain(100), 0);
  ok("空登记 drain 立即 0");
}
{
  const f = createInflight();
  let finished = false;
  f.track(sleep(80).then(() => { finished = true; }));
  assert.equal(f.size(), 1);
  const t0 = Date.now();
  assert.equal(await f.drain(2000), 0);
  assert.ok(finished, "drain 返回时在途活已完成");
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(f.size(), 0);
  ok("drain 等到在途完成才返回");
}
{
  const f = createInflight();
  const bad = f.track(Promise.reject(new Error("boom")));
  await bad.catch(() => undefined);
  await sleep(5);
  assert.equal(f.size(), 0);
  assert.equal(await f.drain(100), 0);
  ok("失败的在途也会摘掉, 不卡 drain");
}
{
  const f = createInflight();
  f.track(new Promise(() => undefined)); // 永不结束
  const t0 = Date.now();
  assert.equal(await f.drain(120), 1);
  const dt = Date.now() - t0;
  assert.ok(dt >= 100 && dt < 1000, `超时返回 (${dt}ms)`);
  ok("永不结束的在途: 到上限返回剩余条数");
}
{
  const f = createInflight();
  let second = false;
  f.track(sleep(40).then(() => { f.track(sleep(40).then(() => { second = true; })); }));
  assert.equal(await f.drain(2000), 0);
  assert.ok(second);
  ok("drain 期间新登记的也要等");
}
{
  const f = createInflight();
  const p = Promise.resolve(7);
  assert.equal(await f.track(p), 7);
  ok("track 原样透传");
}
