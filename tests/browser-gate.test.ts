// 浏览器闸门 (scripts/browser-gate.mjs) 断言: 互斥 / 陈旧锁抢占 / 排队超时 / 残留判定。不起浏览器。
// 跑: npx tsx tests/browser-gate.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error 纯 JS 脚本模块, 没有类型声明
import * as g from "../scripts/browser-gate.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "bgate-"));
const quiet = { log: () => {}, reap: () => [], heartbeatMs: 3_600_000 };
const lockOf = (d: string) => JSON.parse(readFileSync(join(d, "browser.lock"), "utf8"));

// ── 纯函数 ──
assert.equal(g.parseEtime("00:05"), 5_000);
assert.equal(g.parseEtime("12:30"), 750_000);
assert.equal(g.parseEtime("1:02:03"), 3_723_000);
assert.equal(g.parseEtime("2-01:00:00"), 2 * 86_400_000 + 3_600_000);
assert.equal(g.parseEtime("garbage"), undefined);
const ps = g.parsePs(["    1     0    10:00 /sbin/init", "  200     1    11:00 /x/ms-playwright/chromium_headless_shell-1/chrome-headless-shell --headless", "bad line"].join("\n"));
assert.deepEqual(ps.map((p: { pid: number }) => p.pid), [1, 200]);
assert.equal(ps[1].ageMs, 660_000);

const stale = (lock: unknown, o: { now?: number; alive?: boolean } = {}) =>
  g.isStale(lock, { now: o.now ?? 1_000_000, ttlMs: 600_000, alive: () => o.alive ?? true });
assert.equal(stale({ pid: 5, ts: 1_000_000 }), false, "活着 + 新鲜 = 有效");
assert.equal(stale({ pid: 5, ts: 1_000_000 }, { alive: false }), true, "持有者已死 = 陈旧");
assert.equal(stale({ pid: 5, ts: 1_000_000 - 600_001 }), true, "心跳超过 ttl = 陈旧 (持有者卡死)");
assert.equal(stale({ pid: 5, ts: 1_000_000 - 600_000 }), false, "恰好 ttl 不算超");
assert.equal(stale(undefined), true, "内容坏 = 陈旧");
assert.equal(stale({ pid: "x", ts: 1 }), true);

// ── 互斥 + 释放 ──
{
  const d = dir();
  const a = await g.acquireBrowserGate({ dir: d, tag: "a", ...quiet });
  assert.equal(lockOf(d).pid, process.pid);
  assert.equal(lockOf(d).tag, "a");
  // 持有者 (本进程, 活着) 还在: 第二个必须等到上限后超时, 且不动锁
  let t = 0;
  await assert.rejects(
    g.acquireBrowserGate({ dir: d, tag: "b", waitMs: 5_000, pollMs: 1_000, now: () => t, sleep: async (ms: number) => { t += ms; }, ...quiet }),
    (e: { code?: string }) => e.code === "BROWSER_GATE_TIMEOUT",
  );
  assert.equal(t, 5_000, "按 pollMs 排队直到 waitMs");
  assert.equal(lockOf(d).tag, "a", "超时不抢活锁");
  // 释放后立刻能取, release 幂等, 且只放自己的锁
  a.release(); a.release();
  assert.equal(existsSync(join(d, "browser.lock")), false);
  const b = await g.acquireBrowserGate({ dir: d, tag: "b", ...quiet });
  assert.equal(lockOf(d).tag, "b");
  b.release();
  rmSync(d, { recursive: true, force: true });
}

// ── 排队: 持有者中途放锁, 后来者接上 ──
{
  const d = dir();
  const a = await g.acquireBrowserGate({ dir: d, tag: "a", ...quiet });
  let polls = 0;
  const b = await g.acquireBrowserGate({ dir: d, tag: "b", waitMs: 60_000, pollMs: 1, sleep: async () => { if (++polls === 3) a.release(); }, ...quiet });
  assert.equal(polls, 3, "排了 3 轮后拿到");
  assert.equal(lockOf(d).tag, "b");
  b.release();
  rmSync(d, { recursive: true, force: true });
}

// ── 陈旧锁抢占: 持有者已死 / 心跳超时 ──
{
  const d = dir();
  writeFileSync(join(d, "browser.lock"), JSON.stringify({ pid: 424242, ts: Date.now(), tag: "dead" }));
  const a = await g.acquireBrowserGate({ dir: d, tag: "a", alive: (pid: number) => pid === process.pid, ...quiet });
  assert.equal(lockOf(d).tag, "a", "死持有者的锁被抢");
  a.release();

  writeFileSync(join(d, "browser.lock"), JSON.stringify({ pid: 424242, ts: Date.now() - 11 * 60_000, tag: "hung" }));
  const b = await g.acquireBrowserGate({ dir: d, tag: "b", alive: () => true, ...quiet });
  assert.equal(lockOf(d).tag, "b", "活着但心跳超过 10 分钟的锁被抢");
  b.release();

  writeFileSync(join(d, "browser.lock"), "{not json");
  const c = await g.acquireBrowserGate({ dir: d, tag: "c", ...quiet });
  assert.equal(lockOf(d).tag, "c", "损坏的锁文件被抢");
  c.release();
  rmSync(d, { recursive: true, force: true });
}

// ── release 不放别人的锁; guard / onCleanup 在 release 时同步执行 ──
{
  const d = dir();
  const a = await g.acquireBrowserGate({ dir: d, tag: "a", ...quiet });
  const killed: string[] = [];
  a.guard({ process: () => ({ kill: (s: string) => killed.push(s) }) });
  a.onCleanup(() => killed.push("cleanup"));
  writeFileSync(join(d, "browser.lock"), JSON.stringify({ pid: process.pid + 1, ts: Date.now(), tag: "other" }));
  a.release();
  assert.deepEqual(killed, ["SIGKILL", "cleanup"], "release 时杀浏览器 + 跑清理");
  assert.equal(lockOf(d).tag, "other", "锁已被别人 (抢占) 持有时, 不删它的");
  rmSync(d, { recursive: true, force: true });
}

// ── 取锁时顺手回收 ──
{
  const d = dir();
  let reaped = 0;
  const a = await g.acquireBrowserGate({ dir: d, ...quiet, reap: () => { reaped++; return []; } });
  assert.equal(reaped, 1);
  a.release();
  rmSync(d, { recursive: true, force: true });
}

// ── 残留判定 (假进程表) ──
{
  const MIN = 10 * 60_000, OLD = 11 * 60_000, NEW = 60_000;
  const shell = "/home/u/.cache/ms-playwright/chromium_headless_shell-1200/chrome-linux/chrome-headless-shell --headless";
  const P = (pid: number, ppid: number, ageMs: number, cmd: string) => ({ pid, ppid, ageMs, cmd });
  const procs = [
    P(1, 0, 9e9, "/sbin/init"),
    P(10, 1, 9e9, "node tests/room-graph.dom.mjs"),            // 活着的持锁者 (ppid 1 只因为 nohup)
    P(11, 10, OLD, shell),                                      // 持锁者的浏览器: 受保护
    P(12, 11, OLD, shell + " --type=gpu-process"),              // 它的 gpu 子进程: 受保护
    P(20, 1, OLD, shell),                                       // 孤儿 (ppid 1) 且够老 → 回收
    P(21, 20, OLD, shell + " --type=gpu-process"),              // 孤儿的 gpu 子进程 (父还活着) → 跟着走
    P(30, 9999, OLD, shell),                                    // 父已不在表里 → 孤儿 → 回收
    P(40, 1, NEW, shell),                                       // 孤儿但太新 (可能是别处刚起的) → 不动
    P(50, 51, OLD, shell),                                      // 父 (活着的 node) 还在 → 不是孤儿 → 不动
    P(51, 1, OLD, "node some-other-script.mjs"),
    P(60, 1, OLD, "/usr/bin/google-chrome --user-data-dir=/home/u/.config/google-chrome"), // 用户自己的 chrome → 不动
    P(70, 1, OLD, "/usr/bin/chromium --user-data-dir=/tmp/playwright_chromiumdev_profile-abc"), // channel:chrome 的 playwright 实例 → 回收
  ];
  assert.deepEqual(g.planReap(procs, { minAgeMs: MIN, keep: [10] }).sort((a: number, b: number) => a - b), [20, 21, 30, 70]);
  // 不声明 keep 时, 持锁者的浏览器 (父 10 活着) 也不是孤儿: 判定靠「父已死」而非靠 keep, keep 只是第二道保险
  assert.deepEqual(g.planReap(procs, { minAgeMs: MIN }).sort((a: number, b: number) => a - b), [20, 21, 30, 70]);
  // keep 保护整棵子树: 即使根本身是孤儿
  assert.deepEqual(g.planReap([P(20, 1, OLD, shell), P(21, 20, OLD, shell)], { minAgeMs: MIN, keep: [20] }), []);
  // reapOrphans: dry-run 不杀, 真跑只杀计划里的 pid, 且永不含本进程
  const killed: number[] = [];
  assert.deepEqual(g.reapOrphans({ procs, dryRun: true, kill: (p: number) => killed.push(p), keep: [10] }).length, 4);
  assert.equal(killed.length, 0);
  g.reapOrphans({ procs, kill: (p: number) => killed.push(p), keep: [10] });
  assert.deepEqual(killed.sort((a, b) => a - b), [20, 21, 30, 70]);
  const self = [P(process.pid, 1, OLD, shell)];
  assert.deepEqual(g.reapOrphans({ procs: self, dryRun: true }), [], "本进程永远不回收");
}

console.log("browser-gate: ok");
