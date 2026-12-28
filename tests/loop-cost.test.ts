// daemon 事件循环卡顿的三处治理: ① 前台进程判定不再起 ps (/proc/<pid>/stat) ② CPU 采样摘要 ③ picker 哨兵单次 capture。
import assert from "node:assert/strict";
import { isForeground, parseProcStat } from "../src/daemon/corps-session.js";
import { summarizeProfile, lagReport, profileFor } from "../src/daemon/cpu-profile.js";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ① /proc/<pid>/stat: comm 可含空格与括号, 从最后一个 `)` 之后切。
assert.deepEqual(parseProcStat("123 (claude) S 1 123 123 34816 123 4194304 ..."), { pgid: 123, tpgid: 123 });
assert.deepEqual(parseProcStat("5 (a b) c) S 1 77 77 0 -1 4194560"), { pgid: 77, tpgid: -1 }, "comm 含空格 / 括号");
assert.equal(parseProcStat("garbage"), undefined);
assert.equal(isForeground(123, 123), true);
assert.equal(isForeground(123, 456), false, "后台任务");
assert.equal(isForeground(123, 0), false, "无 ctty 的游离进程 (tpgid=0)");
assert.equal(isForeground(123, -1), false);
if (process.platform === "linux") {
  const st = parseProcStat(readFileSync("/proc/self/stat", "utf8"));
  assert.ok(st && st.pgid > 0, "能读自己的 /proc/self/stat");
}

// ② 自耗时排行: 采样时间片记给落点函数, 同函数合并, 大的在前。
const profile = {
  nodes: [
    { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0 }, children: [2, 3] },
    { id: 2, callFrame: { functionName: "spawn", url: "", lineNumber: 0 } },
    { id: 3, callFrame: { functionName: "tick", url: "file:///x/dist/daemon/a.js", lineNumber: 9 } },
  ],
  samples: [2, 3, 2, 2],
  timeDeltas: [1000, 500, 1000, 1000],
};
const top = summarizeProfile(profile);
assert.equal(top[0]!.fn, "spawn");
assert.equal(top[0]!.selfMs, 3);
assert.equal(top[1]!.where, "dist/daemon/a.js:10");
assert.equal(Math.round(top[0]!.pct), 86);

const rep = lagReport([{ p99: 100, max: 300 }, { p99: 700, max: 2000 }, { p99: 200, max: 250 }], 1500, 10_000);
assert.equal(rep.p99Median, 200);
assert.equal(rep.p99Max, 700);
assert.equal(rep.maxMs, 2000);
assert.equal(rep.cpuPct, 15);
assert.equal(lagReport([], 0, 0).windows, 0);

// profileFor 真能采 (1s, 窗口 0.4s): 写出 .cpuprofile, 有窗口读数。
const dir = mkdtempSync(join(tmpdir(), "cpuprof-"));
const run = await profileFor(1, dir, 400);
assert.ok(existsSync(run.file), "写出 .cpuprofile");
assert.ok(run.report.windows >= 1);
assert.ok(run.top.length > 0);
console.log("loop-cost ok");

// ④ wizard.byUid 按名册版本缓存索引: 写过之后能查到新的, 重复 uid 取最前一条, 缺 uid 的跳过。
const { loadWizardStore } = await import("../src/daemon/wizard.js");
const wdir = mkdtempSync(join(tmpdir(), "wiz-"));
const ws = loadWizardStore(join(wdir, "wizards.json"));
const a = ws.upsert("chat:a", { name: "alpha" });
assert.ok(a.uid);
assert.equal(ws.byUid(a.uid!)?.target, "chat:a");
const b = ws.upsert("chat:b", { name: "beta" });
assert.equal(ws.byUid(b.uid!)?.target, "chat:b", "写过之后索引重建");
assert.equal(ws.byUid("w000000000000"), undefined);
assert.equal(ws.byUid("not-a-uid"), undefined);
console.log("byUid ok");
