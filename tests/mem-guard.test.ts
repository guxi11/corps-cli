// 单元测试: shared/mem-guard.ts — 运行: npx tsx tests/mem-guard.test.ts
import assert from "node:assert";
import { ConfigSchema } from "../src/shared/config.js";
import { memShortfall, parseMemAvailableMb } from "../src/shared/mem-guard.js";

const MEMINFO = "MemTotal:        3808256 kB\nMemFree:          205824 kB\nMemAvailable:    1474560 kB\nBuffers:           12345 kB\n";

assert.strictEqual(parseMemAvailableMb(MEMINFO), 1440);
assert.strictEqual(parseMemAvailableMb("MemTotal: 1 kB\n"), undefined, "no MemAvailable line (pre-3.14 kernel) = unknown");
assert.deepStrictEqual(memShortfall(1500, 1440), { availMb: 1440, floorMb: 1500 });
assert.strictEqual(memShortfall(600, 1440), undefined, "enough memory passes");
assert.strictEqual(memShortfall(0, 10), undefined, "floor 0 disables the guard");
assert.strictEqual(memShortfall(600, undefined), undefined, "unmeasurable (non-Linux) passes");

const guard = ConfigSchema.parse({ bot: { botId: "b", secret: "s" } }).wrc.memoryGuard;
assert.deepStrictEqual(guard, { spawnMinMb: 600, spareMinMb: 900 });
console.log("mem-guard: ok");

// 备用池的内存数 (2026-12-28 实测 ~105MB PSS/条, 旧注释 1.27GB 已作废): 默认门槛随之下调, 但仍高于新建门槛, 且注释不再带旧数。
{
  const { ConfigSchema } = await import("../src/shared/config.js");
  const { readFileSync } = await import("node:fs");
  const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" } });
  assert.equal(cfg.wrc.memoryGuard.spareMinMb, 900, "spareMinMb 默认 900 (旧 1500 是按 1.27GB 备用定的)");
  assert.ok(cfg.wrc.memoryGuard.spareMinMb > cfg.wrc.memoryGuard.spawnMinMb, "备用只是提速: 门槛仍高于新建");
  assert.equal(cfg.wrc.sparePool.maxTotal, 2, "maxTotal 默认不变");
  assert.equal(cfg.wrc.sparePool.enabled, true, "enabled 默认不变 (本机 config 自己关着)");
  const src = readFileSync(new URL("../src/shared/config.ts", import.meta.url), "utf8");
  assert.ok(!src.includes("实测常驻 ~1.27GB") && !src.includes("本机实测 ~1.3GB") && /105MB/.test(src), "旧 1.27GB 当作现值的说法已去掉 (只作为「已作废的旧数」出现), 换成实测的 ~105MB");
  console.log("mem-guard spare numbers ok");
}
