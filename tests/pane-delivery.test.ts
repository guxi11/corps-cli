import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock } from "node:test";
import ts from "typescript";
import { withPaneInput } from "../src/daemon/pane-input.js";

// Exercise the actual transport boundary with controlled physical I/O.
// 步 1: `inject` 搬进了 daemon/session/inject.ts; 它靠自由变量 injectViaTmux / injectViaSpawn 注入物理层替身,
// 模块里没有这道缝 (加缝 = 改逻辑), 所以这一段仍按源码切片, 只把读取的文件换成新位置。
// injectText 一侧的门 (探活 / 重生 / 撤权 / 失败原样交回) 已改成对真 startMirror 的行为用例: tests/inject-gate.test.ts。
const injectSource = readFileSync(new URL("../src/daemon/session/inject.ts", import.meta.url), "utf8");
const start = injectSource.indexOf("const inject = async (");
const end = injectSource.indexOf("// ── Per-session injection queue", start);
assert(start >= 0 && end > start);
const code = ts.transpileModule(injectSource.slice(start, end) + "\nreturn inject;", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
type Result = { ok: boolean; reason?: string; retryable?: boolean; uncertain?: boolean };
type Guard = (phase?: "paste" | "submit") => boolean;
type Args = { tmuxTarget: string; text: string; guard?: Guard; requireIdle?: () => boolean; prepareText?: () => string; beforeInput?: () => void };
type Physical = (target: string, text: string, images: string[], log: unknown, fresh: boolean, backend: unknown, path: string, bypass: boolean, guard: Guard, eventId?: string, sessionId?: string, physicalGuard?: (phase: "paste" | "submit") => Promise<boolean>) => Promise<Result>;
let physical: Physical = async () => ({ ok: true });
// 无头分支 (`hl:` pane) 在切片开头就转走; 这里的 pane 都是 tmux 的, 替身恒否。
const inject = new Function("withPaneInput", "injectViaTmux", "injectViaSpawn", "backendForPath", "isHeadlessPane", "injectHeadless", code)(
  (pane: string, fn: Parameters<typeof withPaneInput>[1], opts: { guard?: Guard }) => withPaneInput(pane, fn, { ...opts, timeoutMs: 100 }),
  (...args: Parameters<Physical>) => physical(...args),
  async () => ({ ok: false, reason: "spawn exited" }),
  () => ({}),
  () => false,
  async () => ({ ok: false, reason: "headless not expected here" }),
) as (args: Args) => Promise<Result>;
const args: Args = { tmuxTarget: "%delivery", text: "receipt" };
const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
};
const drain = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const retryable = (r: Result) => { assert.equal(r.ok, false); assert.equal(r.retryable, true); assert.notEqual(r.uncertain, true); };
const uncertain = (r: Result) => { assert.equal(r.uncertain, true); assert.notEqual(r.retryable, true); };

let prepared = 0, activated = 0;
const delivery: Args = { ...args, prepareText: () => { prepared++; return "rendered"; }, beforeInput: () => { activated++; } };
retryable(await inject({ ...delivery, requireIdle: () => false }));
assert.equal(prepared, 0);
assert.equal(activated, 0);
const lane = deferred();
let idle = true;
const held = withPaneInput(args.tmuxTarget, () => lane.promise);
const queued = inject({ ...delivery, requireIdle: () => idle });
idle = false;
lane.release();
await held;
retryable(await queued);
assert.equal(prepared, 0, "idle must be checked after acquiring the physical pane");

// A pre-paste failure must not leave a seal or unmute the next real turn.
physical = async () => ({ ok: false, reason: "load failed" });
retryable(await inject(delivery));
assert.equal(activated, 0);
physical = async (_p, text, _i, _l, _f, _b, _j, _m, guard) => {
  assert.equal(text, "rendered");
  assert.equal(guard("paste"), true);
  assert.equal(guard("submit"), true);
  return { ok: true };
};
assert.equal((await inject(delivery)).ok, true);
assert.equal(activated, 1, "stamp once before input, not on every Enter");

for (const phase of ["paste", "submit"] as const) {
  physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard) => {
    assert(guard(phase));
    throw new Error("tmux disconnected after sending");
  };
  uncertain(await inject(args));
}
physical = async () => { throw new Error("preflight failed"); };
retryable(await inject(args));
physical = async () => ({ ok: true, uncertain: true });
uncertain(await inject(args));
physical = async () => ({ ok: false, uncertain: true });
uncertain(await inject(args));

// Permission/idle can change during readiness probes, before the first paste.
idle = true;
physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard, _eventId, _sessionId, physicalGuard) => {
  idle = false;
  assert.equal(await physicalGuard!("paste"), false);
  return { ok: false, reason: "busy now" };
};
retryable(await inject({ ...args, requireIdle: () => idle }));
// Default `now` remains allowed on a busy pane.
physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard) => ({ ok: guard("paste") });
assert.equal((await inject(args)).ok, true);

mock.timers.enable({ apis: ["setTimeout"] });
try {
  const late = deferred();
  let lateSubmit = false;
  physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard) => {
    assert(guard("paste"));
    await late.promise;
    lateSubmit = guard("submit");
    return { ok: lateSubmit };
  };
  const running = inject(args);
  await drain();
  const behind = inject(args);
  mock.timers.tick(100);
  uncertain(await running);
  retryable(await behind);
  late.release();
  await drain();
  assert.equal(lateSubmit, false);
} finally { mock.timers.reset(); }

console.log("pane delivery: idle revalidation, default interjection, retry evidence and timeout fencing passed (injectText 的门见 inject-gate.test)");
