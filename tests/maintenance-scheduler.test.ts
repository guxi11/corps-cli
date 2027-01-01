import { PaneInputError } from "../src/daemon/pane-input.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { createKeyedScheduler } from "../src/shared/keyed-scheduler.js";
import { agentCliNamed } from "../src/daemon/session/cli/index.js";
import { BUSY_REFRESH_MS, busySkip, memoAfter, modalStill, pickerDue, REFRESH_MS } from "../src/daemon/session/picker-gate.js";
import { paneIsBusy } from "../src/daemon/peers.js";
import { isShellCommand, parsePaneTable } from "../src/daemon/session/pane-table.js";
import { ENV } from "../src/shared/home.js";

// Execute the production maintenance closures with controlled pane probes. This
// keeps tmux/WeCom out of the test while exercising the actual tick wiring.
// 步 2: 哨兵 / 维护池搬进 daemon/session/native-prompts.ts (createNativePrompts), 切片的源码文件跟着换。
const source = readFileSync(new URL("../src/daemon/session/native-prompts.ts", import.meta.url), "utf8");
const start = source.indexOf("  const maintenance = createKeyedScheduler(4);");
const end = source.indexOf("  const pickerTimer =", start);
assert(start >= 0 && end > start);
const code = ts.transpileModule(source.slice(start, end) + "\nglobalThis.harness={pickerTick,stop:()=>maintenance.stop()};", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};
const flush = () => new Promise<void>((r) => setImmediate(r));
const slow = deferred();
const panes = new Map(["slow", "fast", "bad"].map((target) => [target, {
  target, tmuxPane: `%${target}`, sessionId: target, jsonlPath: `${target}.jsonl`, injectGen: 0,
}]));
const calls = new Map<string, number>(), active = new Map<string, number>();
const scanned: string[] = [], errors: string[] = [];
let fail = true, maximum = 0;
const ctx = vm.createContext({
  createKeyedScheduler, client: { on() {} }, byTarget: panes, cfg: { wrc: { mirror: {} }, approval: { enabled: true }, daemon: { stateDir: "/unused" } }, readHookMode: () => "wecom",
  PaneInputError, agentCliNamed, process: { env: {} }, ENV, envOf: () => undefined, Date, setInterval: () => 0,
  normAssistant: (text: string) => text, statSync: () => ({ mtimeMs: 0 }), cliOf: () => "codebuddy",
  log: { warn: (e: { target: string }) => errors.push(e.target), info() {}, debug() {} },
  // 「扫描走到了收口」= 探测回来后 valid() 仍成立、进了无 modal 分支 (stop 之后晚到的探测到不了这里)。
  mootMirrorPicker: (sid: string) => { scanned.push(`%${sid}`); }, looksLikePicker: () => false, makeClickGuard: () => async () => true,
  withPaneInput: async (_pane: string, action: (live: () => boolean) => Promise<void>, opts: { guard: () => boolean }) => {
    if (opts.guard()) await action(opts.guard);
  },
  // 哨兵每 tick 只 capture 一次 (抓到屏 = pane 活着, 不再先问 tmuxPaneAlive): 慢 / 失败 / 并发的探测现在都落在 detectModalPicker 上。
  tmuxPaneAlive: async () => true,
  // 取不到 pane 表 = 不门控 (退回每拍全抓), 下面的并发 / 抢占断言照旧; 门控本身在文件末尾单测。
  runTmux: async () => ({ ok: false, stdout: "" }), memoAfter, pickerDue,
  paneTable: { get: async () => undefined }, isShellCommand, hasMirrorPicker: () => false, busySkip, paneIsBusy, modalStill,
  detectModalPicker: async (pane: string) => {
    calls.set(pane, (calls.get(pane) ?? 0) + 1);
    active.set(pane, (active.get(pane) ?? 0) + 1);
    maximum = Math.max(maximum, [...active.values()].reduce((a, b) => a + b, 0));
    assert.equal(active.get(pane), 1, "overlapping ticks must not probe the same pane concurrently");
    try {
      if (pane === "%slow") await slow.promise;
      if (pane === "%bad" && fail) throw new Error("probe failed");
      return { modal: false, screen: "", captured: true };
    } finally { active.set(pane, active.get(pane)! - 1); }
  },
});
vm.runInContext(code, ctx);
const harness = ctx.harness as { pickerTick: () => void; stop: () => void };
harness.pickerTick(); harness.pickerTick();
await flush(); await flush();
assert(scanned.includes("%fast"), "slow A must not block B's picker scan");
assert.equal(calls.get("%slow"), 1);
assert(errors.includes("bad"), "single probe failure is reported without aborting the other panes");
harness.pickerTick(); harness.pickerTick();
await flush();
assert.equal(calls.get("%slow"), 1, "overlapping ticks must coalesce the running key and pending picker");
fail = false;
harness.pickerTick();
await flush(); await flush();
assert(scanned.includes("%bad"), "failed pane is eligible on a later tick");
assert(maximum <= 4);
harness.stop();
slow.resolve();
await flush(); await flush();
assert.equal(scanned.includes("%slow"), false, "stop cancels queued scans and invalidates a late probe");
const count = calls.get("%fast");
harness.pickerTick(); harness.pickerTick();
await flush();
assert.equal(calls.get("%fast"), count);

// Exercise the production multi-key picker helper: cancellation during a read
// or settle must fence the next numeric/arrow/Enter side effect.
// 步 1: pressModalIndex 搬进了 daemon/session/pane-io.ts, 切片的源码文件跟着换。
const paneIoSource = readFileSync(new URL("../src/daemon/session/pane-io.ts", import.meta.url), "utf8");
const pressStart = paneIoSource.indexOf("const pressModalIndex = async (");
const pressEnd = paneIoSource.indexOf("\n// 「聊聊这个」", pressStart);
assert(pressStart >= 0 && pressEnd > pressStart);
const pressCode = ts.transpileModule(paneIoSource.slice(pressStart, pressEnd) + "\nglobalThis.press=pressModalIndex;", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
for (const cancelAt of ["read", "settle", "arrow"] as const) {
  let live = true;
  const keys: string[] = [];
  const verdict = { modal: true, screen: "same" };
  const pressContext = vm.createContext({
    modalFingerprint: () => "same", modalCallFingerprint: () => undefined, highlightedIndex: () => 2,
    MODAL_PRESS_SETTLE_MS: 0, MODAL_ARROW_SETTLE_MS: 0,
    detectModalPicker: async () => { if (cancelAt === "read") live = false; return verdict; },
    sleep: async () => { if (cancelAt === "settle") live = false; },
    runTmux: async (args: string[]) => {
      keys.push(args.at(-1)!);
      if (cancelAt === "arrow" && args.at(-1) === "Up") live = false;
      return { ok: true };
    },
  });
  vm.runInContext(pressCode, pressContext);
  await pressContext.press("%pane", verdict, 1, () => live);
  assert.deepEqual(keys, cancelAt === "read" ? [] : cancelAt === "settle" ? ["1"] : ["1", "Up"]);
  assert.equal(keys.includes("Enter"), false, "no confirmation after the transaction loses liveness");
}

// 抓屏门 (picker-gate.ts) 接在真实的 pickerTick 上: 静止 pane 只在首拍与兜底期抓, 忙的 / 上回是确认框的每拍抓。
{
  let clock = 1_800_000_000_000;
  const nowSec = () => Math.floor(clock / 1000);
  const acts: Record<string, number> = { "%1": nowSec() - 3600, "%2": nowSec(), "%3": nowSec() - 3600, "%4": nowSec() };
  // %4 的 CLI 已退回 shell: 不可能有原生框, 哪怕一直有输出也不抓 (shellModal 置真 = 上回抓到过框, 要照抓好作废卡)。
  let shellModal = false, cmd4 = "bash", busyScreen = false, quiet2 = false;
  const caps = new Map<string, number>();
  let listOk = true;
  const gatePanes = new Map(["q", "b", "m", "s"].map((t, i) => [t, { target: t, tmuxPane: `%${i + 1}`, sessionId: t, jsonlPath: `${t}.jsonl`, injectGen: 0 }]));
  const gctx = vm.createContext({
    createKeyedScheduler, client: { on() {} }, byTarget: gatePanes, cfg: { wrc: { mirror: {} }, approval: { enabled: true }, daemon: { stateDir: "/unused" } }, readHookMode: () => "wecom",
    PaneInputError, agentCliNamed, process: { env: {} }, ENV, envOf: () => undefined, Date: { now: () => clock }, setInterval: () => 0,
    normAssistant: (text: string) => text, statSync: () => ({ mtimeMs: 0 }), cliOf: () => "codebuddy",
    log: { warn() {}, info() {}, debug() {} }, mootMirrorPicker() {}, looksLikePicker: () => false, makeClickGuard: () => async () => true,
    hasMirrorPicker: (sid: string) => sid !== "s",   // 其余 pane 当作审批卡在途 (不走发卡分支); shell pane 没有卡
    withPaneInput: async (_pane: string, action: (live: () => boolean) => Promise<void>, opts: { guard: () => boolean }) => { if (opts.guard()) await action(opts.guard); },
    tmuxPaneAlive: async () => true, memoAfter, pickerDue, isShellCommand, busySkip, paneIsBusy, modalStill,
    runTmux: async () => ({ ok: false, stdout: "" }),
    paneTable: { get: async () => (listOk ? parsePaneTable(Object.entries(acts).map(([p, a]) => `${p}\t${a}\t${p === "%4" ? cmd4 : "claude"}\t/w`).join("\n")) : undefined) },
    detectModalPicker: async (pane: string) => { caps.set(pane, (caps.get(pane) ?? 0) + 1); return { modal: pane === "%3" || (pane === "%4" && shellModal), screen: pane === "%2" && busyScreen ? "⏺ 干活中\n✻ Working… (12s · esc to interrupt)" : "x", captured: true }; },
  });
  vm.runInContext(code, gctx);
  const g = gctx.harness as { pickerTick: () => Promise<void>; stop: () => void };
  const tick = async (advanceMs = 5000) => { clock += advanceMs; if (!quiet2) acts["%2"] = nowSec(); acts["%4"] = nowSec(); await g.pickerTick(); await flush(); await flush(); };
  await tick(); await tick(); await tick();
  assert.equal(caps.get("%1"), 1, "静止 pane: 首拍抓一次, 之后跳过");
  assert.equal(caps.get("%2"), 3, "有输出的 pane 每拍都抓");
  assert.equal(caps.get("%3"), 3, "上回抓到确认框的 pane 每拍都抓 (发卡重试 / 本地按掉作废卡)");
  acts["%1"] = nowSec() + 1; await tick();
  assert.equal(caps.get("%1"), 2, "静止 pane 一有输出 (活动时间变了) 下一拍就抓");
  await tick(REFRESH_MS);
  assert.equal(caps.get("%1"), 3, "兜底刷新期到了, 静止 pane 也抓一次");
  assert.equal(caps.get("%4") ?? 0, 0, "前台是 shell 的 pane 不抓 (有输出 / 兜底期都不抓)");
  listOk = false; const before = caps.get("%1")!; await tick();
  assert.equal(caps.get("%1"), before + 1, "pane 表取不到: 不门控, 退回每拍全抓");
  assert.equal(caps.get("%4"), 1, "pane 表取不到时认不出 shell, 照旧抓");
  // CLI 在跑时弹了框 (抓到 → modalSeen), 随后退回 shell: 框还记着就照抓, 抓到框没了才开始跳过。
  listOk = true; cmd4 = "claude"; shellModal = true; await tick();
  assert.equal(caps.get("%4"), 2, "CLI 在跑: 照抓");
  cmd4 = "bash"; await tick();
  assert.equal(caps.get("%4"), 3, "上回抓到过框的 shell pane 照抓 (框消失要靠这一拍作废卡)");
  shellModal = false; await tick(); await tick();
  assert.equal(caps.get("%4"), 4, "抓到框已消失之后, shell pane 回到跳过");
  // 忙 pane (屏上带 spinner 脚注, 输出一直在动): 抓到一次 spinner 之后隔 BUSY_REFRESH_MS 才再抓; 屏一静下来 (落定) 立刻抓。
  busyScreen = true; const b0 = caps.get("%2")!;
  await tick();                       // 这一拍抓到 spinner
  assert.equal(caps.get("%2"), b0 + 1);
  await tick(); await tick();
  assert.equal(caps.get("%2"), b0 + 1, "还在转圈: 跳过");
  await tick(BUSY_REFRESH_MS);
  assert.equal(caps.get("%2"), b0 + 2, "到了忙 pane 的兜底期照抓");
  busyScreen = false; quiet2 = true; await tick(); await tick();
  assert.equal(caps.get("%2"), b0 + 3, "输出静下来 (框顶掉了 spinner): 下一拍就抓");
  // 一直摆着同一只框、已经处理过 (去重键在) 的 pane: 没有新输出就不再每拍抓; 一有输出 / 去重键被清 (发卡失败) / 兜底期 → 照抓。
  const m = gatePanes.get("m")! as { pickerSentinelFp?: string };
  m.pickerSentinelFp = "call-1"; const m0 = caps.get("%3")!;
  await tick(); await tick(); await tick();
  assert.equal(caps.get("%3"), m0, "同一只框已处理、屏没动: 跳过");
  acts["%3"] = nowSec() - 10; await tick();
  assert.equal(caps.get("%3"), m0 + 1, "框所在 pane 有了输出 (本地按掉 / 换框): 照抓");
  await tick();
  assert.equal(caps.get("%3"), m0 + 1, "抓过之后又静了: 再跳");
  m.pickerSentinelFp = undefined; await tick();
  assert.equal(caps.get("%3"), m0 + 2, "去重键被清 (发卡失败要重试): 照抓");
  m.pickerSentinelFp = "call-1"; await tick(); await tick(REFRESH_MS);
  assert.equal(caps.get("%3"), m0 + 3, "兜底期到了照抓");
  g.stop();
}
console.log("maintenance scheduler: independent probes, shared pane serialization, dedup, errors and stop passed");
