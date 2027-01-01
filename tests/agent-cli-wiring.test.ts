// AgentCli 的会话层接线 (架构迁移第 5 步): 跑**真** startMirror / inject / startMirrorTail, 钉住每个后端在会话层里
// 走哪条分支 —— caps 表 (agent-cli.test.ts) 只证明「表里写的是什么」, 这里证明「会话层真的照表办事」。
//   ① codex 绑定: setModel / setEffort 回适配器给的拒绝语; answerNativeModal 判「原生审批归它自己」; armCharter 不挂宪章
//   ② 克隆 codex 父会话: 开场白打在子会话 (启动时 CLI 已回报 id / rollout) 上, 不是父亲的
//   ③ headless 注入: claude 系的 argv / 追加环境 (tclaude) 与 codex 读不到 rollout 时的拒绝
//   ④ tail: codex 的 model / effort 分行记录补回用量条目
//   ④b 本地对话框发卡: codebuddy 转录里的 ExitPlanMode / AskUserQuestion function_call 驱动卡流 (hook 看不见它们); claude 系不发 (它们走 hook, 发了就是双卡)
//   ⑤ 维护哨兵: 有 hook 审查的后端在审批关着时照扫, 没有的不扫 (vm 切片同 maintenance-scheduler)
// 运行: npx tsx tests/agent-cli-wiring.test.ts
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import vm from "node:vm";
import pino from "pino";
import ts from "typescript";
import { installFakeTmux } from "./support/fake-tmux.js";
import { ENV } from "../src/shared/home.js";

const root = mkdtempSync(join(tmpdir(), "agent-cli-wiring-"));
process.env.HOME = root; // codebuddy 的转录根 (~/.codebuddy/projects) 落进临时目录, backendForPath 才认得出
process.env.CODEX_HOME = join(root, "codex-home"); // 必须先于 cli-backends 载入: codex 的转录根在模块初始化时读它
const tmux = installFakeTmux();
const { ConfigSchema } = await import("../src/shared/config.js");
const { bindCliBackends } = await import("../src/shared/cli-backends.js");
const { loadMirrorStore } = await import("../src/daemon/mirror-store.js");
const { startMirror, startMirrorTail } = await import("../src/daemon/mirror-bridge.js");
const approvalFlows = await import("../src/daemon/approval.js");
const { NO_IDENTITY } = await import("../src/daemon/session/types.js");
const { FakeWecomClient } = await import("./support/fake-wecom-client.js");
const { normalizeCodex } = await import("../src/shared/codex.js");
const { inject } = await import("../src/daemon/session/inject.js");
const { agentCliNamed } = await import("../src/daemon/session/cli/index.js");

const log = pino({ level: "silent" });
const mkCfg = (over: Record<string, unknown> = {}) => ConfigSchema.parse({
  bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(root, "state") },
  wrc: { allowFrom: ["user:tester"], cwd: root, mirror: { brief: true }, ...over },
});
tmux.screen({ paneId: "%live" });

type Call = Record<string, unknown>;
const harness = (spawn?: (a: Call) => Call, flows: Record<string, unknown> = {}) => {
  const cfg = mkCfg();
  bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
  const spawns: Call[] = [];
  const injected: Call[] = [];
  const transport = { id: "feishu", caps: { markdown: "plain", maxTextBytes: 100_000, placeholder: { windowMs: 350_000 }, cards: "native", cardUpdateWindowMs: 5000, threads: false, createThread: false, replyToId: false, media: "inline", history: false },
    owns: () => true, addrOf: (r: string) => ({ kind: "group", chat: r }), roomOf: (a: { chat: string }) => a.chat,
    send: async () => ({ ok: true }), sendCard: async () => ({ ok: true }), updateCard: async () => true,
    placeholder: { open: async () => ({ transport: "feishu", data: {} }), update: async () => true, cover: async () => true, close: async () => undefined },
  };
  const registry = { of: () => transport, byId: () => transport, send: async () => ({ ok: true }), sendCard: async () => ({ ok: true }) };
  const ports = {
    probePane: (async () => ({ state: "session" })) as never,
    spawnTmuxClaude: (async (a: Call) => { spawns.push(a); return spawn?.(a) ?? { ok: true, tmuxPane: "%n1", tmuxSession: "s" }; }) as never,
    inject: (async (a: Call) => {
      const prepare = a.prepareText as (() => string) | undefined;
      injected.push({ ...a, prepared: prepare?.() ?? String(a.text) });
      (a.beforeInput as (() => void) | undefined)?.();
      return { ok: true };
    }) as never,
  };
  const store = loadMirrorStore(join(root, `store-${Math.random().toString(36).slice(2)}.json`));
  const bridge = startMirror({ cfg, log, client: new FakeWecomClient().asClient(), transports: registry as never, store, approvalFlows: { ...approvalFlows, ...flows }, identity: NO_IDENTITY, ports } as never);
  const attach = (target: string, kind: "claude" | "codex" | "codebuddy", sessionId = `sid-${Math.random().toString(36).slice(2, 10)}`) => {
    const jsonlPath = kind === "codex"
      ? join(process.env.CODEX_HOME!, "sessions", "2026", "12", "27", `rollout-${sessionId}.jsonl`)
      : kind === "codebuddy"
        ? join(root, ".codebuddy", "projects", root.replace(/^[/]+/, "").replace(/[/.]/g, "-"), `${sessionId}.jsonl`)
        : join(root, ".claude", "projects", root.replace(/[/.]/g, "-"), `${sessionId}.jsonl`);
    mkdirSync(dirname(jsonlPath), { recursive: true });
    writeFileSync(jsonlPath, kind === "codex" ? JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd: root } }) + "\n" : "");
    const r = bridge.attach({ sessionId, jsonlPath, target, tmuxPane: "%live", tmuxSession: "s-old", cwd: root });
    assert.ok(r.ok, `attach: ${r.reason}`);
    return { sessionId, jsonlPath };
  };
  return { bridge, spawns, injected, attach, cfg };
};

try {
  // ── ① codex 绑定的接线 ───────────────────────────────────────────────────
  {
    const h = harness();
    const cx = h.attach("user:codex", "codex");
    const cl = h.attach("user:claude", "claude");
    const m = await h.bridge.setModel("user:codex", "opus");
    assert.equal(m.ok, false);
    assert.match(m.reason ?? "", /Codex 运行中的模型请在终端 \/model 切换/, "codex: 运行中不切模型, 回适配器给的话");
    const e = await h.bridge.setEffort("user:codex", "high");
    assert.equal(e.ok, false);
    assert.match(e.reason ?? "", /Codex 运行中的推理强度/);
    const mc = await h.bridge.setModel("user:claude", "opus");
    assert.doesNotMatch(mc.reason ?? "", /Codex/, "claude 走读屏切模型, 不是 codex 的拒绝");
    const ec = await h.bridge.setEffort("user:claude", "high");
    assert.doesNotMatch(ec.reason ?? "", /Codex/);

    assert.deepEqual(await h.bridge.answerNativeModal(cx.sessionId, { waitMs: 0 }), { status: "no_modal", reason: "Codex native approval is independent" }, "codex 的原生审批归它自己, 不读屏代按");
    const viaClaude = await h.bridge.answerNativeModal(cl.sessionId, { waitMs: 0 });
    assert.notEqual((viaClaude as { reason?: string }).reason, "Codex native approval is independent");

    // 宪章: codex 随启动参数走, 不挂到首条注入上; claude 挂。
    assert.equal(h.bridge.armCharter("user:codex", "CHARTER-BODY"), true);
    assert.equal(h.bridge.armCharter("user:claude", "CHARTER-BODY"), true);
    await h.bridge.injectText("user:codex", "hi codex");
    await h.bridge.injectText("user:claude", "hi claude");
    const byTarget = (t: string) => h.injected.find((i) => String(i.tmuxTarget) === "%live" && String(i.prepared).includes(t))!;
    assert.ok(!String(byTarget("hi codex").prepared).includes("CHARTER-BODY"), "codex 不带宪章 preamble");
    assert.ok(String(byTarget("hi claude").prepared).includes("CHARTER-BODY"), "claude 首条注入带宪章 preamble");
    h.bridge.shutdown();
  }

  // ── ② 克隆 codex 父会话: 启动时就拿到 id / rollout ─────────────────────
  {
    const childId = "child-sid";
    const childPath = join(process.env.CODEX_HOME!, "sessions", "2026", "12", "27", `rollout-${childId}.jsonl`);
    mkdirSync(dirname(childPath), { recursive: true });
    writeFileSync(childPath, JSON.stringify({ type: "session_meta", payload: { id: childId, cwd: root } }) + "\n");
    const h = harness(() => ({ ok: true, tmuxPane: "%live", tmuxSession: "s-clone", sessionId: childId, jsonlPath: childPath }));
    const parent = h.attach("user:parent", "codex", "parent-sid");
    const r = await h.bridge.cloneSession({ parent: "user:parent", target: "user:child", windowName: "child", systemPrompt: "CHILD-CHARTER" });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.sessionId, childId, "克隆认的是启动时就回报的那个会话, 不等新转录出现");
    const boot = h.injected.find((i) => String(i.text).includes("克隆初始化") || String(i.prepared).includes("克隆初始化"));
    assert.equal(boot?.sessionId, childId, "开场白打在子会话上 (不是父亲的 sid)");
    assert.equal(boot?.jsonlPath, childPath);
    assert.notEqual(boot?.sessionId, parent.sessionId);
    assert.ok(!String(boot?.text).includes("CHILD-CHARTER"), "codex 的子宪章在 developer_instructions, 不再 preamble 一遍");
    h.bridge.shutdown();
  }

  // ── ③ headless ──────────────────────────────────────────────────────────
  {
    const bin = join(root, "bin"); mkdirSync(bin, { recursive: true });
    const out = join(root, "headless.out");
    writeFileSync(join(bin, "tclaude"), `#!/bin/sh\n{ printf 'ARG:%s\\n' "$@"; printf 'ENV:TCLAUDE_SKIP_UPDATE=%s\\nENV:CORPS_MANAGED=%s\\n' "$TCLAUDE_SKIP_UPDATE" "$CORPS_MANAGED"; } > "${out}"\n`);
    chmodSync(join(bin, "tclaude"), 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath}`;
    try {
      const cfg = mkCfg({ extraArgs: ["--extra-flag"] });
      const proj = join(root, "tproj");
      bindCliBackends({ ...cfg.wrc, defaultCli: "tclaude", projectsDirOverride: proj });
      const jsonlPath = join(proj, "-x", "sid-h.jsonl");
      mkdirSync(dirname(jsonlPath), { recursive: true }); writeFileSync(jsonlPath, "");
      const r = await inject({ text: "do it", images: [], cfg, log, sessionId: "sid-h", jsonlPath } as never);
      assert.equal(r.ok, true, r.reason);
      const lines = readFileSync(out, "utf8").trim().split("\n");
      const args = lines.filter((l) => l.startsWith("ARG:")).map((l) => l.slice(4));
      assert.equal(args[0], "-p");
      assert.equal(args[1], "do it");
      assert.match(args.join(" "), /--resume sid-h --output-format stream-json --verbose --extra-flag$/);
      assert.ok(lines.includes("ENV:TCLAUDE_SKIP_UPDATE=1"), "tclaude 的一次性注入跳过它的更新检查");
      assert.ok(lines.includes("ENV:CORPS_MANAGED=1"), "归属标记仍在");
    } finally { process.env.PATH = prevPath; }
    // codex 读不到 rollout: 拒绝, 不带病起。
    const cfg = mkCfg();
    bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
    const miss = join(process.env.CODEX_HOME!, "sessions", "no-such-rollout.jsonl");
    const bad = await inject({ text: "x", images: [], cfg, log, sessionId: "nope", jsonlPath: miss } as never);
    assert.equal(bad.ok, false);
    assert.match(bad.reason ?? "", /^Codex resume setup failed: /);
  }

  // ── ④ tail: codex 的 model / effort 补回用量条目 ──────────────────────────
  // 用量记录自己不带模型; 模型在另一行 turn_context 里。两种开局都要补回: 从头读 (turn_context 在窗口里),
  // 以及从中途接上 (reload 后 startOffset 落在 turn_context 之后, 要回读文件里最近记的那个)。
  {
    const cfg = mkCfg();
    bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
    const usageOf = (rollout: string, startOffset: number, steps: (append: (rec: unknown) => void) => void) => {
      const items: Array<{ kind: string; model?: string; effort?: string }> = [];
      const tail = startMirrorTail({
        jsonlPath: rollout, sessionId: "tail", target: "user:tail", log, includeUser: false, includeTools: true, includeToolResults: true,
        toolResultMaxChars: 100, toolUseInlineMaxChars: 100, isOwnInject: () => false, detailUrlFor: () => "", normalizeLine: normalizeCodex, startOffset,
        onItem: (item: never) => { items.push(item); },
      } as never);
      steps((rec) => { appendFileSync(rollout, JSON.stringify(rec) + "\n"); tail.drain(); });
      tail.stop?.();
      return items.find((i) => i.kind === "turn_usage");
    };
    const dir = join(process.env.CODEX_HOME!, "sessions", "2026", "12", "27");
    mkdirSync(dir, { recursive: true });
    const ctxLine = JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-astra", effort: "high" } }) + "\n";
    const usageRec = { type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 100, cached_input_tokens: 70, output_tokens: 8 } } };
    const fresh = join(dir, "rollout-tail-fresh.jsonl");
    writeFileSync(fresh, "");
    const u1 = usageOf(fresh, 0, (append) => { append(JSON.parse(ctxLine)); append(usageRec); });
    assert.equal(u1?.model, "gpt-6-astra", "从头读: 用量条目带上 turn_context 里记的模型");
    assert.equal(u1?.effort, "high");
    const resumed = join(dir, "rollout-tail-resumed.jsonl");
    writeFileSync(resumed, ctxLine);
    const u2 = usageOf(resumed, Buffer.byteLength(ctxLine), (append) => append(usageRec));
    assert.equal(u2?.model, "gpt-6-astra", "中途接上: turn_context 在 startOffset 之前, 回读文件里最近记的模型");
  }
  // ── ④b 本地对话框发卡 (hookBlindDialogs) ──────────────────────────────────
  // codebuddy 的 ExitPlanMode / AskUserQuestion 不过 PreToolUse hook, 只能从转录里的 function_call 看见, mirror 据此发卡;
  // claude 系有 hook 即时发卡, 这条路再发就是双卡。两侧都钉: 一边必须发, 另一边必须不发。
  {
    const run = async (kind: "claude" | "codebuddy", name: string, input: unknown) => {
      const calls: string[] = [];
      const h = harness(undefined, {
        hasMirrorPlan: () => false, hasMirrorAskq: () => false,
        runMirrorPlanFlow: async () => { calls.push("plan"); },
        runMirrorAskqFlow: async () => { calls.push("askq"); },
      });
      const { jsonlPath } = h.attach(`user:dlg-${kind}-${name}`, kind);
      const line = kind === "codebuddy"
        ? { type: "function_call", callId: "c1", name, arguments: JSON.stringify(input), id: "m1", parentId: "p1" }
        : { type: "assistant", uuid: "u1", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name, input }] } };
      appendFileSync(jsonlPath, JSON.stringify(line) + "\n");
      for (let i = 0; i < 50 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 300)); // 该发的发了之后再多等一拍, 看是否多发
      h.bridge.shutdown();
      return calls;
    };
    const questions = { questions: [{ question: "q?", header: "h", options: [{ label: "a", description: "" }, { label: "b", description: "" }], multiSelect: false }] };
    assert.deepEqual(await run("codebuddy", "ExitPlanMode", { plan: "# p" }), ["plan"], "codebuddy: ExitPlanMode 的 function_call 驱动计划审批卡");
    assert.deepEqual(await run("codebuddy", "AskUserQuestion", questions), ["askq"], "codebuddy: AskUserQuestion 的 function_call 驱动提问卡");
    assert.deepEqual(await run("claude", "ExitPlanMode", { plan: "# p" }), [], "claude 系: 走 hook, 转录路径不发计划卡 (否则双卡)");
    assert.deepEqual(await run("claude", "AskUserQuestion", questions), [], "claude 系: 走 hook, 转录路径不发提问卡");
  }

  // ── ⑤ 维护哨兵: hook 审查的后端在审批关着时照扫 ──────────────────────────
  {
    const source = readFileSync(new URL("../src/daemon/session/native-prompts.ts", import.meta.url), "utf8");
    const start = source.indexOf("  const maintenance = createKeyedScheduler(4);");
    const end = source.indexOf("  const pickerTimer =", start);
    assert(start >= 0 && end > start);
    const code = ts.transpileModule(source.slice(start, end) + "\nglobalThis.harness={pickerTick,stop:()=>maintenance.stop()};", {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const { createKeyedScheduler } = await import("../src/shared/keyed-scheduler.js");
    const { PaneInputError } = await import("../src/daemon/pane-input.js");
    const { memoAfter, parseActivity, pickerDue } = await import("../src/daemon/session/picker-gate.js");
    const scan = async (cli: string, approvalEnabled: boolean): Promise<string[]> => {
      const scanned: string[] = [];
      const panes = new Map([["t", { target: "t", tmuxPane: "%t", sessionId: "t", jsonlPath: "t.jsonl", injectGen: 0 }]]);
      const ctx = vm.createContext({
        createKeyedScheduler, client: { on() {} }, byTarget: panes, cfg: { wrc: { mirror: {} }, approval: { enabled: approvalEnabled }, daemon: { stateDir: "/unused" } }, readHookMode: () => "wecom",
        PaneInputError, agentCliNamed, process: { env: {} }, ENV, envOf: () => undefined, Date, setInterval: () => 0,
        normAssistant: (t: string) => t, statSync: () => ({ mtimeMs: 0 }), cliOf: () => cli,
        log: { warn() {}, info() {}, debug() {} }, mootMirrorPicker() {}, looksLikePicker: () => false, makeClickGuard: () => async () => true,
        withPaneInput: async (_p: string, action: (live: () => boolean) => Promise<void>, opts: { guard: () => boolean }) => { if (opts.guard()) await action(opts.guard); },
        tmuxPaneAlive: async () => true, runTmux: async () => ({ ok: false, stdout: "" }), memoAfter, parseActivity, pickerDue,
        paneTable: { get: async () => undefined }, isShellCommand: () => false, hasMirrorPicker: () => false, busySkip: () => false, paneIsBusy: () => false, modalStill: () => false,
        detectModalPicker: async (pane: string) => { scanned.push(pane); return { modal: false, screen: "" }; },
      });
      vm.runInContext(code, ctx);
      const h = ctx.harness as { pickerTick: () => void; stop: () => void };
      h.pickerTick();
      await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
      h.stop();
      return scanned;
    };
    assert.deepEqual(await scan("codex", false), ["%t"], "codex: 启动期 hook 审查与工具审批开关无关, 审批关着也扫");
    assert.deepEqual(await scan("codebuddy", false), [], "没有 hook 审查的后端: 审批关着不扫");
    assert.deepEqual(await scan("codebuddy", true), ["%t"], "审批开着照扫");
  }
  console.log("agent-cli-wiring: all ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
// tail / 真 startMirror 留着 fs.watch 与定时器, 不显式退出进程不会自己结束。
process.exit(0);
