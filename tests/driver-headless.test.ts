// 单元测试: 无头驱动的进程生命周期 (假 stream-json CLI) — 运行: npx tsx tests/driver-headless.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { createHeadlessDriver, installHeadlessDriver } from "../src/daemon/session/driver-headless.js";
import { headlessAwareSpawn, injectHeadless } from "../src/daemon/session/headless-ports.js";
import { runTmux, setHeadlessTmux, type HeadlessLaunch, type SpawnArgs, type SpawnResult } from "../src/daemon/spawn-tmux.js";
import { sleep } from "../src/shared/std.js";

const fake = fileURLToPath(new URL("./support/fake-stream-cli.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "hl-test-"));
const log = pino({ level: "silent" });
let knobs = { ...ConfigSchema.parse({}).wrc.headless, enabled: true, maxCrashes: 2, crashWindowMin: 10, idleMin: 30 };
let clock = 1_000_000;
const exits: Array<{ crash: boolean; tripped: boolean }> = [];
const d = createHeadlessDriver({
  knobs: () => knobs, log, now: () => clock, ackTimeoutMs: 800, initTimeoutMs: 800, stopGraceMs: 500,
  spawnProc: (_bin, argv, opts) => spawn(process.execPath, [fake, ...argv], opts),
  onExit: (_p, info) => exits.push({ crash: info.crash, tripped: info.tripped }),
});
const plan = (sid: string, env: Record<string, string> = {}): HeadlessLaunch => ({
  bin: "claude", argv: ["--session-id", sid], env, cwd: dir, backend: "claude", sessionId: sid, jsonlPath: join(dir, `${sid}.jsonl`), model: "",
});

try {
  // ① 起来: hl: pane, 活着, 不忙; 环境里剥了 API key 和 TMUX_PANE, 带上 extra; 启动尾巴带 replay + 禁掉要按 pane 的工具。
  process.env.ANTHROPIC_API_KEY = "sk-test";
  process.env.TMUX_PANE = "%99";
  const envOut = join(dir, "env.json");
  const s1 = await d.start(plan("sid-1", { FAKE_ENV_OUT: envOut, CORPS_MANAGED: "1" }), "chat:wrA#a");
  assert.ok(s1.ok);
  const pane = s1.ok ? s1.pane : "";
  assert.match(pane, /^hl:[0-9a-f]{8}$/);
  assert.equal(d.alive(pane), true);
  assert.equal(d.busy(pane), false);
  assert.equal(d.busy("%3"), undefined, "not my pane");
  assert.equal(d.paneOfTarget("chat:wrA#a"), pane);
  // 启动探测的应答记下来 (版本 / 账号 / 权限模式)。
  assert.deepEqual(d.info(pane)?.init, { version: "9.9.9-fake", permissionMode: "default", apiProvider: "firstParty", subscription: "Claude Max" });
  const seen = JSON.parse(readFileSync(envOut, "utf8")) as { key: string | null; pane: string | null; managed: string | null; args: string[] };
  assert.equal(seen.key, null, "ANTHROPIC_API_KEY stripped under billing=subscription");
  assert.equal(seen.pane, null, "TMUX_PANE stripped");
  assert.equal(seen.managed, "1");
  for (const a of ["-p", "--input-format", "--replay-user-messages", "--disallowedTools", "AskUserQuestion"]) assert.ok(seen.args.includes(a), a);
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.TMUX_PANE;

  // ② 写一条: 回显即收下; 收下后忙, result 后闲。init 报的 apiKeySource 记下来。
  const r1 = await d.send(pane, "hello");
  assert.deepEqual(r1, { ok: true });
  assert.equal(d.busy(pane), true, "busy until result");
  await sleep(150);
  assert.equal(d.busy(pane), false, "result clears busy");
  assert.equal(d.info(pane)?.apiKeySource, "none");

  // ③ 忙时不插队 (阶段 1): 可重投, 不写。
  assert.deepEqual(await d.send(pane, "HANG please"), { ok: true });
  const refused = await d.send(pane, "second");
  assert.equal(refused.ok, false);
  assert.equal(refused.retryable, true);
  assert.match(refused.reason ?? "", /busy/);

  // ④ 中断: control_response 确认, 并等到这一轮的 result —— 紧接着的注入不撞忙。tmux 替身的 Esc 同一条路。
  assert.equal(await d.interrupt(pane), true);
  assert.equal(d.busy(pane), false);
  assert.deepEqual(await d.send(pane, "HANG again"), { ok: true });
  const esc = await runTmuxVia(["send-keys", "-t", pane, "Escape"]);
  assert.equal(esc.ok, true);
  assert.equal(d.busy(pane), false);
  assert.equal(await d.interrupt(pane), true, "idle interrupt is a no-op success");

  // ⑤ tmux 替身: 探活两种格式答得出, 窗口名 / pid 答空; 不认识的命令不适用; kill-pane = 收掉 (非 crash)。
  installHeadlessDriver(d);
  setHeadlessTmux(d.tmux);
  const idOut = await runTmux(["display-message", "-p", "-t", pane, "#{pane_id}"]);
  assert.deepEqual([idOut.ok, idOut.stdout], [true, pane]);
  assert.equal((await runTmux(["display-message", "-p", "-t", pane, "#{pane_current_command}"])).stdout, "claude");
  assert.equal((await runTmux(["display-message", "-p", "-t", pane, "#{window_name}\t#{pane_pid}"])).stdout, "\t");
  assert.equal((await runTmux(["paste-buffer", "-t", pane])).ok, false);
  assert.equal((await runTmux(["send-keys", "-t", pane, "hello", "Enter"])).ok, false, "only Esc is meaningful");
  assert.equal((await runTmux(["kill-pane", "-t", pane])).ok, true);
  assert.equal(d.alive(pane), false);
  assert.deepEqual(exits.at(-1), { crash: false, tripped: false });
  const gone = await runTmux(["display-message", "-p", "-t", pane, "#{pane_id}"]);
  assert.equal(gone.ok, false, "dead headless pane reads as can't-find-pane");
  assert.equal((await d.send(pane, "x")).retryable, true, "send to a stopped process is retryable");

  // ⑥ inject 入口: guard 撤权不写; images 变 @路径; 收下前先调 beforeInput。
  const s2 = await d.start(plan("sid-2"), "chat:wrA#b");
  const p2 = s2.ok ? s2.pane : "";
  const base = { cfg: ConfigSchema.parse({}), log, sessionId: "sid-2", jsonlPath: join(dir, "sid-2.jsonl"), tmuxTarget: p2 };
  const withdrawn = await injectHeadless({ ...base, text: "nope", guard: () => false });
  assert.equal(withdrawn.ok, false);
  assert.equal(d.busy(p2), false, "withdrawn inject writes nothing");
  let before = 0;
  const ok2 = await injectHeadless({ ...base, text: "看图", images: ["/tmp/a.png"], beforeInput: () => { before += 1; } });
  assert.deepEqual(ok2, { ok: true });
  assert.equal(before, 1);
  await sleep(150);
  const notIdle = await injectHeadless({ ...base, text: "x", requireIdle: () => false });
  assert.equal(notIdle.retryable, true);

  // ⑦ 同一 target 再起: 旧进程先收掉 (一个 sid 只许一个持有者)。
  const s3 = await d.start(plan("sid-2"), "chat:wrA#b");
  assert.ok(s3.ok);
  assert.equal(d.alive(p2), false, "previous holder stopped before the new start");
  const p3 = s3.ok ? s3.pane : "";

  // ⑧ 不回显 = 不确定, 不自动重发。
  const s4 = await d.start(plan("sid-4", { FAKE_MODE: "noack" }), "chat:wrA#c");
  const p4 = s4.ok ? s4.pane : "";
  const unsure = await d.send(p4, "hello");
  assert.equal(unsure.ok, false);
  assert.equal(unsure.uncertain, true);

  // ⑧b 不应答启动探测 = 起不来, 进程被收掉 (不算 crash); 账号报成非订阅照样起来 (只 warn)。
  const crashesBefore = exits.filter((e) => e.crash).length;
  const mute = await d.start(plan("sid-mute", { FAKE_MODE: "noinit" }), "chat:wrA#m");
  assert.equal(mute.ok, false);
  assert.match(!mute.ok ? mute.reason : "", /启动探测/);
  assert.equal(d.paneOfTarget("chat:wrA#m"), undefined, "probe failure leaves no process");
  assert.equal(exits.filter((e) => e.crash).length, crashesBefore, "a probe failure we stopped is not a crash");
  const api = await d.start(plan("sid-api", { FAKE_MODE: "apikey" }), "chat:wrA#k");
  assert.ok(api.ok);
  assert.equal(d.info(api.ok ? api.pane : "")?.init?.subscription, "");
  await d.stop(api.ok ? api.pane : "", "test");

  // ⑨ 起来即退 = 起不来 (带 stderr); 回显后崩 = crash, 窗口内第 2 次熔断 → 钉 tmux; unpin 解除。
  const dead = await d.start(plan("sid-5", { FAKE_MODE: "die" }), "chat:wrA#d");
  assert.equal(dead.ok, false);
  assert.match(!dead.ok ? dead.reason : "", /bad flag/);
  const s6 = await d.start(plan("sid-6"), "chat:wrA#e");
  const c1 = await d.send(s6.ok ? s6.pane : "", "CRASH");
  assert.equal(c1.ok, true, "accepted before the crash");
  await sleep(200);
  assert.deepEqual(exits.at(-1), { crash: true, tripped: false });
  const s7 = await d.start(plan("sid-6"), "chat:wrA#e");
  await d.send(s7.ok ? s7.pane : "", "CRASH");
  await sleep(200);
  assert.deepEqual(exits.at(-1), { crash: true, tripped: true });
  assert.match(d.takePin("chat:wrA#e") ?? "", /异常退出/);
  assert.ok(d.takePin("chat:wrA#e"), "breaker pin is not consumed by asking");
  d.unpin("chat:wrA#e");
  assert.equal(d.takePin("chat:wrA#e"), undefined);
  // takeover 钉住只管下一次判。
  d.pin("chat:wrA#f", "takeover", "人要看");
  assert.equal(d.takePin("chat:wrA#f"), "人要看");
  assert.equal(d.takePin("chat:wrA#f"), undefined);

  // ⑩ 空闲回收: idleMin 没到不收, 到了收 (非 crash); 忙的不收; 0 = 不收。
  clock += 29 * 60_000;
  assert.equal(await d.reapIdle(), 0);
  assert.deepEqual(await d.send(p3, "HANG"), { ok: true });
  clock += 2 * 60_000;
  const reaped = await d.reapIdle();
  assert.equal(d.alive(p3), true, "busy one is kept");
  assert.equal(reaped >= 1, true, "idle ones are reaped");
  assert.equal(exits.at(-1)?.crash, false);
  await d.interrupt(p3);
  knobs = { ...knobs, idleMin: 0 };
  clock += 120 * 60_000;
  assert.equal(await d.reapIdle(), 0, "idleMin=0 disables");

  // ⑪ 起会话的外层: 没事实 / 交接 / 判 tmux → 原路; 判 headless 但起不来 → 回 tmux。
  const calls: string[] = [];
  const real = async (a: SpawnArgs): Promise<SpawnResult> => { calls.push(a.target ?? ""); return { ok: true, tmuxPane: "%1", sessionId: "t", jsonlPath: "/t" }; };
  const cfg = ConfigSchema.parse({ wrc: { headless: { enabled: true }, defaultCli: "claude" } });
  const facts = { name: "x", steward: false, defaultSession: false, spawned: true };
  let starts = 0;
  const failing = { ...d, start: async () => { starts += 1; return { ok: false as const, reason: "boom" }; } };
  // 真的 headlessLaunchPlan 会写 stateDir 下的会话 hook / MCP 文件 (= 线上 daemon 的那几份) 并预信任工作区: 测试一律换替身。
  const planOf = (a: SpawnArgs) => ({ ok: true as const, plan: plan(a.sessionId ?? "sid-z") });
  const wrap = (factsOf?: () => typeof facts) => headlessAwareSpawn(real, { cfg, log, driver: failing, factsOf, planOf });
  const args = (o: Partial<SpawnArgs> = {}): SpawnArgs => ({ cfg, log, target: "chat:wrA#z", cwdOverride: dir, ...o });
  assert.equal((await wrap()(args())).tmuxPane, "%1", "no facts → tmux");
  assert.equal((await wrap(() => facts)(args({ handoffId: "h" }))).tmuxPane, "%1", "handoff → tmux");
  assert.equal((await wrap(() => ({ ...facts, spawned: false }))(args())).tmuxPane, "%1", "judged tmux");
  assert.equal((await wrap(() => facts)(args())).tmuxPane, "%1", "headless start failure falls back to tmux");
  assert.equal(calls.length, 4);
  assert.equal(starts, 1, "only the judged-headless case tried the driver");
  // 判 headless 且起得来: 回 hl: pane, sid / 转录来自启动计划。
  const okWrap = headlessAwareSpawn(real, { cfg, log, driver: d, factsOf: () => facts, planOf });
  const born = await okWrap(args({ sessionId: "sid-born" }));
  assert.equal(born.ok, true);
  assert.match(born.tmuxPane ?? "", /^hl:/);
  assert.equal(born.sessionId, "sid-born");
  assert.equal(calls.length, 4, "tmux path untouched");
  // 无头进程数到 hardMaxPanes 就回 tmux。
  const capped = headlessAwareSpawn(real, { cfg: ConfigSchema.parse({ wrc: { headless: { enabled: true }, defaultCli: "claude", spawnGuard: { hardMaxPanes: 1 } } }), log, driver: d, factsOf: () => facts, planOf });
  assert.equal((await capped(args({ sessionId: "sid-over" }))).tmuxPane, "%1", "over the cap → tmux");
  assert.equal(calls.length, 5);
} finally {
  await d.shutdown();
  setHeadlessTmux(undefined);
  installHeadlessDriver(undefined);
  rmSync(dir, { recursive: true, force: true });
}
console.log("driver-headless: ok");

async function runTmuxVia(args: string[]) { return d.tmux(args); }
