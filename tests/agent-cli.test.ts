// AgentCli 适配层 (架构迁移第 5 步): caps 表按后端逐项钉死 + 每个后端分叉点的行为。
// 凡是「改某后端的返回值 / 漏一个后端 / 状态按值传」应该红的地方, 都在这里有断言。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_BACKEND_DEFAULTS, activateBackend, type CliBackend, type CliBackendName } from "../src/shared/cli-backends.js";
import { bindCodexStateDir, recordCodexPaneSession, codexSessionForPane } from "../src/shared/codex.js";
import { agentCli, agentCliNamed, charterRidesLaunch, everyAgentCli, forkKnownAtLaunch } from "../src/daemon/session/cli/index.js";
import { claudeCli } from "../src/daemon/session/cli/claude.js";
import { codebuddyCli } from "../src/daemon/session/cli/codebuddy.js";
import { codexCli } from "../src/daemon/session/cli/codex.js";
import type { ClearSettleCtx } from "../src/daemon/session/cli/types.js";
import { makeTxBox, settleCtxOf } from "../src/daemon/session/clear.js";
import { resumeTranscriptMissing } from "../src/daemon/session/pane-io.js";

const root = mkdtempSync(join(tmpdir(), "agent-cli-"));
const binding0 = () => ({ sessionId: "old", jsonlPath: "/x/old.jsonl", runningCwd: "/x" }) as never;
const quiet = { info() {}, warn() {}, debug() {}, error() {}, child() { return quiet; } } as never;
try {
  // ── A. caps 表: 每个后端逐项钉死, 表里少一个后端 = 红 ────────────────────────
  const EXPECT: Record<CliBackendName, unknown> = {
    claude:            { turnEndQuietMs: 4000, modelRecord: "inline",   hookBlindDialogs: false, charter: "first-message", imageInput: "clipboard",     nativeConfirm: "pressable",   liveModelSwitch: true,  forkClaim: "await-transcript", resumeByTranscript: true,  hookReview: false },
    "claude-internal": { turnEndQuietMs: 4000, modelRecord: "inline",   hookBlindDialogs: false, charter: "first-message", imageInput: "clipboard",     nativeConfirm: "pressable",   liveModelSwitch: true,  forkClaim: "await-transcript", resumeByTranscript: true,  hookReview: false },
    tclaude:           { turnEndQuietMs: 4000, modelRecord: "inline",   hookBlindDialogs: false, charter: "first-message", imageInput: "clipboard",     nativeConfirm: "pressable",   liveModelSwitch: true,  forkClaim: "await-transcript", resumeByTranscript: true,  hookReview: false },
    codebuddy:         { turnEndQuietMs: 1000, modelRecord: "inline",   hookBlindDialogs: true,  charter: "first-message", imageInput: "path-ref",      nativeConfirm: "pressable",   liveModelSwitch: true,  forkClaim: "await-transcript", resumeByTranscript: true,  hookReview: false },
    codex:             { turnEndQuietMs: 4000, modelRecord: "separate", hookBlindDialogs: false, charter: "launch-arg",    imageInput: "verified-paste", nativeConfirm: "independent", liveModelSwitch: false, forkClaim: "at-launch",        resumeByTranscript: false, hookReview: true },
    pi:                { turnEndQuietMs: 4000, modelRecord: "inline",   hookBlindDialogs: false, charter: "first-message", imageInput: "path-ref",      nativeConfirm: "independent", liveModelSwitch: false, forkClaim: "at-launch",        resumeByTranscript: true,  hookReview: false },
  };
  assert.deepEqual(Object.keys(CLI_BACKEND_DEFAULTS).sort(), Object.keys(EXPECT).sort(), "caps 表覆盖每一个已知后端");
  for (const name of Object.keys(EXPECT) as CliBackendName[]) {
    const cli = agentCli(CLI_BACKEND_DEFAULTS[name]);
    assert.equal(cli.name, name);
    assert.deepEqual(cli.caps, EXPECT[name], `${name} caps`);
  }
  assert.equal(everyAgentCli().length, Object.keys(EXPECT).length);
  // 同一个数据描述恒返回同一个适配器; 换了描述对象 (primary 覆盖 projectsDir) 就是新的。
  assert.equal(agentCli(CLI_BACKEND_DEFAULTS.codex), agentCli(CLI_BACKEND_DEFAULTS.codex));
  assert.notEqual(agentCli({ ...CLI_BACKEND_DEFAULTS.codex }), agentCli(CLI_BACKEND_DEFAULTS.codex));

  // ── B. 名字查找 / 派生判据 ────────────────────────────────────────────────
  assert.equal(agentCliNamed("codex")?.name, "codex");
  assert.equal(agentCliNamed("constructor"), undefined, "原型链上的名字不是后端");
  assert.equal(agentCliNamed("toString"), undefined);
  assert.equal(agentCliNamed(undefined), undefined);
  assert.equal(agentCliNamed("nope"), undefined);
  assert.deepEqual(["claude", "claude-internal", "tclaude", "codebuddy", "codex"].map(charterRidesLaunch), [false, false, false, false, true]);
  assert.deepEqual(["claude", "claude-internal", "tclaude", "codebuddy", "codex"].map(forkKnownAtLaunch), [false, false, false, false, true]);
  assert.equal(charterRidesLaunch(undefined), false, "未知后端按「随首条消息」处理");
  assert.equal(forkKnownAtLaunch("nope"), false);
  // resume 判据: 只有按转录 resume 的后端在转录不在时回绝; 未知后端也回绝 (与旧 `cli !== "codex"` 同)。
  const gone = join(root, "no-such.jsonl");
  assert.match(resumeTranscriptMissing(gone, "claude") ?? "", /会话转录已不存在/);
  assert.match(resumeTranscriptMissing(gone, "codebuddy") ?? "", /会话转录已不存在/);
  assert.match(resumeTranscriptMissing(gone, "mystery") ?? "", /会话转录已不存在/);
  assert.equal(resumeTranscriptMissing(gone, "codex"), undefined);
  assert.equal(resumeTranscriptMissing("", "claude"), undefined);

  // ── C. 转录定位 ──────────────────────────────────────────────────────────
  const flat = join(root, "claude-proj", "-x");
  mkdirSync(flat, { recursive: true });
  writeFileSync(join(flat, "aaa.jsonl"), "{}\n"); writeFileSync(join(flat, "bbb.jsonl"), "{}\n"); writeFileSync(join(flat, "note.txt"), "x");
  for (const name of ["claude", "claude-internal", "tclaude", "codebuddy"] as const) {
    const cli = agentCli(CLI_BACKEND_DEFAULTS[name]);
    assert.deepEqual(cli.sessionsIn(flat, "/x").map((s) => s.sessionId).sort(), ["aaa", "bbb"], `${name} sessionsIn`);
    assert.equal(cli.sessionsIn(join(root, "missing"), "/x").length, 0, `${name} 目录读不出 = 空`);
    assert.deepEqual(cli.findSession(join(root, "claude-proj"), "aaa"), [join(flat, "aaa.jsonl")], `${name} findSession`);
    assert.deepEqual(cli.findSession(join(root, "missing"), "aaa"), []);
  }
  const rollouts = join(root, "codex-sessions");
  const rollout = (day: string, id: string, cwd: string) => {
    const dir = join(rollouts, "2026", "12", day);
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `rollout-${id}.jsonl`);
    writeFileSync(p, JSON.stringify({ type: "session_meta", payload: { id, cwd } }) + "\n");
    return p;
  };
  const r1 = rollout("26", "sid-1", "/work/a"), r2 = rollout("27", "sid-2", "/work/b");
  const codex = agentCli(CLI_BACKEND_DEFAULTS.codex);
  assert.deepEqual(codex.sessionsIn(rollouts, "/work/a"), [{ sessionId: "sid-1", jsonlPath: r1 }], "codex 按 session_meta.cwd 过滤");
  assert.deepEqual(codex.findSession(rollouts, "sid-2"), [r2]);
  assert.deepEqual(codex.findSession(rollouts, "nope"), []);

  // ── D. SessionStart 身份: codex (SessionStart hook) 与 pi (corps 扩展的 session_start) 有 ──
  const state = join(root, "state");
  bindCodexStateDir(state);
  recordCodexPaneSession({ sessionId: "sid-1", jsonlPath: r1, cwd: "/work/a", pane: "%7", startedAt: 1000 });
  for (const cli of everyAgentCli()) {
    const isCodex = cli.name === "codex" || cli.name === "pi";
    assert.equal(typeof cli.sessionStartOnPane, isCodex ? "function" : "undefined", `${cli.name} sessionStartOnPane`);
    // idleFromTranscript: codex 读 rollout, claude / codebuddy 读 jsonl (transcript-idle.ts), 三家都有
    assert.equal(typeof cli.idleFromTranscript, "function", `${cli.name} idleFromTranscript`);
    assert.equal(typeof cli.commandPids, isCodex ? "function" : "undefined", `${cli.name} commandPids`);
    assert.equal(typeof cli.independentConfirm, isCodex ? "object" : "undefined", `${cli.name} independentConfirm`);
    assert.equal(typeof cli.liveSwitchRefusal, isCodex ? "object" : "undefined", `${cli.name} liveSwitchRefusal`);
    assert.ok(cli.paneIdentityMissing.length > 0);
  }
  assert.deepEqual(codex.sessionStartOnPane!("%7"), { sessionId: "sid-1", jsonlPath: r1, cwd: "/work/a", pane: "%7", startedAt: 1000 });
  assert.equal(codex.sessionStartOnPane!("%8"), undefined);
  assert.equal(codex.sessionStartOnPane!("not-a-pane"), undefined);
  assert.deepEqual([...codex.commandPids!({ commands: new Map([[1, "/usr/bin/codex"], [2, "bash"], [3, "codex"]]) })].sort(), [1, 3], "按命令名 basename 认");
  assert.match(agentCli(CLI_BACKEND_DEFAULTS.codebuddy).paneIdentityMissing, /^CodeBuddy/);
  assert.match(codex.paneIdentityMissing, /^Codex/);
  assert.match(agentCli(CLI_BACKEND_DEFAULTS.claude).paneIdentityMissing, /^Claude/);
  assert.match(codex.liveSwitchRefusal!.model, /Codex 运行中的模型/);
  assert.match(codex.liveSwitchRefusal!.effort, /推理强度/);
  assert.deepEqual(codex.independentConfirm, { press: "Codex 原生沙箱审批必须单独处理", modal: "Codex native approval is independent" });
  // 没有 rollout 说不准轮忙闲 → undefined (交给注册表 / pane); 有 task_started 无收尾 = 忙。
  assert.equal(codex.idleFromTranscript!(join(root, "none.jsonl"), "%7"), undefined);
  const busyRollout = join(root, "busy.jsonl");
  writeFileSync(busyRollout, JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_started" } }) + "\n");
  assert.equal(codex.idleFromTranscript!(busyRollout, "%9"), false);
  writeFileSync(busyRollout, JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete" } }) + "\n");
  assert.equal(codex.idleFromTranscript!(busyRollout, "%9"), true);

  // ── E. headless ──────────────────────────────────────────────────────────
  const cfg = { wrc: { cwd: join(root, "wd"), extraArgs: ["--extra"] }, daemon: { stateDir: join(root, "corps-state") }, approval: { hookTimeoutSec: 60, enabled: true } } as never;
  const spec = { cfg, log: quiet, jsonlPath: join(root, "x.jsonl"), sessionId: "sid-h", text: "hello", finalText: "hello @img", images: ["/tmp/a.png"] };
  for (const name of ["claude", "claude-internal", "tclaude", "codebuddy"] as const) {
    const plan = await agentCli(CLI_BACKEND_DEFAULTS[name]).headless(spec);
    assert.ok(plan.ok, `${name} headless ok`);
    if (!plan.ok) continue;
    assert.equal(plan.cwd, join(root, "wd"));
    assert.equal(plan.args[0], "-p");
    assert.equal(plan.args[1], "hello @img", "图片折成 @path 的正文");
    assert.match(plan.args.join(" "), /--resume sid-h --output-format stream-json --verbose --extra$/);
    assert.deepEqual(plan.env, name === "tclaude" ? { TCLAUDE_SKIP_UPDATE: "1" } : {}, `${name} 追加环境`);
  }
  const bad = await codex.headless({ ...spec, jsonlPath: join(root, "no-rollout.jsonl") });
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? "" : bad.reason, /^Codex resume setup failed: /, "读不到 rollout = 拒绝, 不带病起");

  // ── F. 原生 /clear ───────────────────────────────────────────────────────
  assert.deepEqual(everyAgentCli().map((c) => [c.name, !!c.nativeClear]).sort(), [["claude", true], ["claude-internal", true], ["codebuddy", true], ["codex", true], ["pi", false], ["tclaude", true]].sort());
  assert.equal(codex.nativeClear!.statusCommand, true);
  for (const name of ["claude", "codebuddy"] as const) assert.equal(agentCli(CLI_BACKEND_DEFAULTS[name]).nativeClear!.statusCommand, false);
  // 谁带哪些可选成员
  const opt = (c: ReturnType<typeof agentCli>) => ["support", "identityPid", "sidOnPane", "recoverSpawned"].filter((k) => k in c.nativeClear!);
  assert.deepEqual(opt(agentCli(CLI_BACKEND_DEFAULTS.claude)), ["identityPid", "sidOnPane", "recoverSpawned"]);
  assert.deepEqual(opt(agentCli(CLI_BACKEND_DEFAULTS["claude-internal"])), ["identityPid", "sidOnPane", "recoverSpawned"]);
  assert.deepEqual(opt(agentCli(CLI_BACKEND_DEFAULTS.tclaude)), ["identityPid", "sidOnPane", "recoverSpawned"]);
  assert.deepEqual(opt(agentCli(CLI_BACKEND_DEFAULTS.codebuddy)), ["support"]);
  assert.deepEqual(opt(codex), ["sidOnPane", "recoverSpawned"]);

  // 事务凭证持有者: confirm 之后 tx() 读到的是新值 (不是旧快照), 且每次 confirm 都经 submitted 落盘。
  const persisted: unknown[] = [];
  const box = makeTxBox({ pane: "%1", pid: 1, panePid: 2, sid: "old", at: 5 }, (t) => persisted.push(t));
  const held = box.tx;
  assert.equal(held().nextSid, undefined);
  box.confirm("new");
  assert.equal(held().nextSid, "new", "tx() 读到最新凭证");
  assert.deepEqual(persisted, [{ pane: "%1", pid: 1, panePid: 2, sid: "old", at: 5, nextSid: "new" }]);

  {
    const seen: unknown[] = [];
    const ctx = settleCtxOf(makeTxBox({ pane: "%1", pid: 1, panePid: 2, sid: "old", at: 5 }, (t) => seen.push(t)), {
      target: "t", pane: "%1", pid: 1, panePid: 2, a: binding0(), sameProcess: async () => true, emptyComposer: async () => true,
      statusId: async () => undefined, command: async () => true, claimedByOthers: () => new Set(), migrate() {}, displayName: () => "", stateDir: "", log: quiet,
    });
    assert.equal(ctx.tx().nextSid, undefined);
    ctx.confirm("n1");
    assert.equal(ctx.tx().nextSid, "n1", "settleCtxOf: tx() 在 confirm 之后读到新凭证 (不是装配时的快照)");
    assert.equal(seen.length, 1);
  }
  // 假现场: 一个 settle 上下文 (凭证走 makeTxBox, 与 clear.ts 同一个持有者)。
  const ctxOf = ({ sid, nextSid, claimed, ...over }: Partial<ClearSettleCtx> & { a: ClearSettleCtx["a"]; sid?: string; nextSid?: string; claimed?: string[] }) => {
    const submitted: unknown[] = [], migrated: Array<[string, string]> = [];
    const b = makeTxBox({ pane: "%5", pid: 42, panePid: 41, sid: sid ?? "old", at: 7, ...(nextSid ? { nextSid } : {}) }, (t) => submitted.push(t));
    // 与 clear.ts 同一个装配函数: 「凭证按值传」的变异落在这里就会红。
    const ctx: ClearSettleCtx = settleCtxOf(b, {
      target: "t", pane: "%5", pid: 42, panePid: 41,
      sameProcess: async () => true, emptyComposer: async () => true, statusId: async () => undefined, command: async () => true,
      claimedByOthers: () => new Set(claimed ?? []), migrate: (s, p) => migrated.push([s, p]),
      displayName: () => "wiz", stateDir: state, log: quiet, ...over,
    });
    return { ctx, submitted, migrated };
  };
  const binding = (sid: string, jsonlPath: string, runningCwd = "/work/a") => ({ sessionId: sid, jsonlPath, runningCwd }) as never;

  // ─ claude (假注册表) ─
  let rows: Array<{ pid: number; sessionId: string; status: string; pane: string; statusUpdatedAt: number }> = [];
  const fakeRegistry = {
    sessionOnPane: ((_home: string, pane: string) => rows.filter((r) => r.pane === pane)[0]) as never,
    readRegistry: (() => rows) as never,
  };
  const claude = claudeCli(CLI_BACKEND_DEFAULTS.claude, fakeRegistry);
  const cc = claude.nativeClear!;
  rows = [{ pid: 42, sessionId: "old", status: "idle", pane: "%5", statusUpdatedAt: 1 }];
  assert.equal(cc.identityPid!("%5"), 42);
  assert.equal(cc.sidOnPane!("%5"), "old");
  assert.equal(await cc.pidOnPane("%5", 41), 42);
  assert.equal(await cc.evidencePid("%5", 41, "old"), 42);
  assert.equal(await cc.evidencePid("%5", 41, "other"), undefined, "会话 id 对不上 = 没有进程证据");
  assert.equal(await cc.verify({ pane: "%5", pid: 42, sid: "old", at: 1, nextSid: "old" }, 41), true);
  assert.equal(await cc.verify({ pane: "%5", pid: 43, sid: "old", at: 1, nextSid: "old" }, 41), false, "pid 不是原进程");
  assert.equal(await cc.verify({ pane: "%5", pid: 42, sid: "old", at: 1, nextSid: "zzz" }, 41), false, "会话不是清空后那个");
  const orphanRows = [{ pid: 9, sessionId: "spawn-1", status: "idle", pane: "%9", statusUpdatedAt: 1 }];
  rows = orphanRows;
  assert.deepEqual(await cc.recoverSpawned!("spawn-1", (s) => `/proj/${s}.jsonl`), { pane: "%9", sessionId: "spawn-1", jsonlPath: "/proj/spawn-1.jsonl" });
  assert.equal(await cc.recoverSpawned!("nope", (s) => s), undefined);
  rows = [{ pid: 42, sessionId: "old", status: "idle", pane: "%5", statusUpdatedAt: 1 }];
  {
    const begun = await cc.begin("%5", 42);
    assert.ok(begun.ok);
    if (begun.ok) {
      assert.equal(await begun.currentSid(async () => "ignored"), "old");
      assert.equal(await begun.sameSession("old"), true);
      rows = [{ ...rows[0]!, status: "busy" }];
      assert.equal(await begun.sameSession("old"), false, "busy = 不能收命令");
      rows = [{ ...rows[0]!, status: "idle", sessionId: "newer" }];
      assert.equal(await begun.sameSession("old"), false);
      // settle: 新会话出现 → 记凭证 → 迁移绑定
      const dir = join(root, "cproj"); mkdirSync(dir, { recursive: true });
      const ok = ctxOf({ a: binding("old", join(dir, "old.jsonl")) });
      assert.deepEqual(await begun.settle(ok.ctx), { ok: true });
      assert.deepEqual(ok.migrated, [["newer", join(dir, "newer.jsonl")]]);
      assert.equal(ok.ctx.tx().nextSid, "newer", "settle 后凭证带 nextSid (live)");
      assert.equal(ok.submitted.length, 1);
      const claimed = ctxOf({ a: binding("old", join(dir, "old.jsonl")), claimed: ["newer"] });
      assert.deepEqual(await begun.settle(claimed.ctx), { ok: false, reason: "native session identity belongs to another member" });
      assert.equal(claimed.migrated.length, 0);
      const drift = ctxOf({ a: binding("old", join(dir, "old.jsonl")), nextSid: "different" });
      assert.deepEqual(await begun.settle(drift.ctx), { ok: false, reason: "Claude native session changed after clear confirmation" });
      const moved = ctxOf({ a: binding("old", join(dir, "old.jsonl")), sameProcess: async () => false });
      assert.deepEqual(await begun.settle(moved.ctx), { ok: false, reason: "CLI process changed during /clear" });
      // 注册表先报新 sid 但还在 busy: 不算清完, 等到 idle 那一刻的会话 (而不是先看到的那个)。
      rows = [{ pid: 42, sessionId: "first-seen", status: "busy", pane: "%5", statusUpdatedAt: 1 }];
      setTimeout(() => { rows = [{ pid: 42, sessionId: "settled", status: "idle", pane: "%5", statusUpdatedAt: 2 }]; }, 250);
      const late = ctxOf({ a: binding("old", join(dir, "old.jsonl")) });
      assert.deepEqual(await begun.settle(late.ctx), { ok: true });
      assert.deepEqual(late.migrated, [["settled", join(dir, "settled.jsonl")]], "busy 的不算, 等 idle");
    }
  }

  // ─ codebuddy (本地 http 端点 + 注册表行) ─
  const cbHome = join(root, "cb-home");
  mkdirSync(join(cbHome, "sessions"), { recursive: true });
  let liveSid = "old";
  const server = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: { sessionId: liveSid } })); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  const cbBackend: CliBackend = { ...CLI_BACKEND_DEFAULTS.codebuddy, homeDir: cbHome, projectsDir: join(cbHome, "projects") };
  const cb = codebuddyCli(cbBackend);
  const cbc = cb.nativeClear!;
  try {
    // 没有端点: 拒绝, 一个认不出结果的 /clear 是纯破坏。
    const none = await cbc.begin("%5", process.pid);
    assert.deepEqual(none, { ok: false, reason: "codebuddy process endpoint unavailable; native /clear not verifiable; pane unchanged" });
    writeFileSync(join(cbHome, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: "root", url: `http://127.0.0.1:${port}/` }));
    const begun = await cbc.begin("%5", process.pid);
    assert.ok(begun.ok);
    if (begun.ok) {
      assert.equal(await begun.currentSid(async () => "ignored"), "old");
      assert.equal(await begun.sameSession("old"), true);
      assert.equal(await begun.sameSession("other"), false);
      const dir = join(root, "cbproj"); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "fresh.jsonl"), "{}\n");
      liveSid = "fresh";
      const ok = ctxOf({ a: binding("old", join(dir, "old.jsonl")) });
      assert.deepEqual(await begun.settle(ok.ctx), { ok: true });
      assert.deepEqual(ok.migrated, [["fresh", join(dir, "fresh.jsonl")]]);
      assert.equal(ok.ctx.tx().nextSid, "fresh");
      const claimed = ctxOf({ a: binding("old", join(dir, "old.jsonl")), claimed: ["fresh"] });
      assert.deepEqual(await begun.settle(claimed.ctx), { ok: false, reason: "codebuddy native session belongs to another member" });
      const drift = ctxOf({ a: binding("old", join(dir, "old.jsonl")), nextSid: "different" });
      assert.deepEqual(await begun.settle(drift.ctx), { ok: false, reason: "codebuddy native session changed after clear confirmation" });
      const moved = ctxOf({ a: binding("old", join(dir, "old.jsonl")), sameProcess: async () => false });
      assert.deepEqual(await begun.settle(moved.ctx), { ok: false, reason: "codebuddy CLI process changed during /clear" });
    }
    // 准入 (support): pane 还没起来就放行; 绑定的会话与端点说的不一致就拒绝。
    assert.deepEqual(await cbc.support!({ tmuxPane: "", sessionId: "x" }, async () => true), { ok: true });
    assert.deepEqual(await cbc.support!({ tmuxPane: "%5", sessionId: "x" }, async () => false), { ok: true });
  } finally { server.close(); }

  // ─ codex (SessionStart 映射 + /status 假读数) ─
  const cx = agentCli({ ...CLI_BACKEND_DEFAULTS.codex, projectsDir: rollouts }).nativeClear!;
  assert.equal(cx.sidOnPane!("%7"), "sid-1");
  assert.equal(cx.sidOnPane!("%8"), undefined);
  assert.equal(await cx.verify({ pane: "%7", pid: 1, sid: "sid-1", at: 1, nextSid: "other" }, 2), false, "映射里不是清空后那个线程");
  assert.equal(await cx.evidencePid("%7", 2, "other"), undefined, "映射与会话对不上 = 没有证据");
  {
    const begun = await cx.begin("%7", 42);
    assert.ok(begun.ok);
    if (begun.ok) {
      assert.equal(await begun.currentSid(async () => "from-status"), "from-status", "清之前用 /status 读");
      assert.equal(await begun.sameSession("anything"), true);
      const newRollout = rollout("28", "sid-new", "/work/a");
      const commands: string[] = [];
      const ok = ctxOf({ a: binding("sid-1", r1), statusId: async () => "sid-new", command: async (t) => { commands.push(t); return true; } });
      assert.deepEqual(await begun.settle(ok.ctx), { ok: true });
      assert.deepEqual(ok.migrated, [["sid-new", newRollout]]);
      assert.equal(ok.ctx.tx().nextSid, "sid-new");
      assert.deepEqual(commands, [], "rollout 已落盘就不必 /rename");
      assert.equal(codexSessionForPane("%5", state)?.sessionId, "sid-new", "SessionStart 映射被改写到新线程");
      assert.equal(codexSessionForPane("%5", state)?.startedAt, 7, "沿用事务起点时间");
      const none = ctxOf({ a: binding("sid-1", r1), statusId: async () => undefined });
      assert.deepEqual(await begun.settle(none.ctx), { ok: false, reason: "Codex native /status did not confirm the cleared thread; no retry" });
      const same = ctxOf({ a: binding("sid-1", r1), sid: "sid-new", statusId: async () => "sid-new" });
      assert.equal((await begun.settle(same.ctx)).ok, false, "没换线程 = 没清掉");
      const claimed = ctxOf({ a: binding("sid-1", r1), statusId: async () => "sid-new", claimed: ["sid-new"] });
      assert.deepEqual(await begun.settle(claimed.ctx), { ok: false, reason: "native Codex thread belongs to another member" });
      const moved = ctxOf({ a: binding("sid-1", r1), sameProcess: async () => false });
      assert.deepEqual(await begun.settle(moved.ctx), { ok: false, reason: "Codex CLI process changed during /clear" });
      // 空 thread 没有 rollout: 用 /rename 逼它持久化; 命令没提交成功就拒绝。
      const missingCwd = ctxOf({ a: binding("sid-1", r1, "/work/elsewhere"), statusId: async () => "sid-new", command: async () => false });
      assert.deepEqual(await begun.settle(missingCwd.ctx), { ok: false, reason: "Codex /rename persistence unconfirmed; thread preserved" });
    }
  }
  console.log("agent-cli: all ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
