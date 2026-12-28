// 注入门的行为用例 (架构迁移第 3 步): 跑**真** startMirror, 只把会话层碰外界的三个口子 (probePane / spawnTmuxClaude / inject)
// 经 `MirrorDeps.ports` 换成替身 —— 不切源码、不要真 CLI。覆盖原先靠切 mirror-bridge.ts 源码才测得到的东西:
//   ① injectText 的门: 活 pane 直贴 / 死 pane 经 ensurePane 重生后贴 (freshSpawn) / 探活无定论不重生 / 无绑定的判决
//   ② dispatch (斜杠命令) 走同一道 ensurePane: /clear 的裸 "cleared" 确认 (room 口径, 全群同形) 与迁移 watcher 武装
//   ③ 两个入口共用一个熔断窗口: 一条死 pane 无论从哪边进, 重生次数合计封顶, 封堵只在群里发一条 [mirror] ⛔
//   ④ newSession 的 spawn 规格 (router / steward 档位) —— 原 steward-creation 的切片
// 运行: npx tsx tests/inject-gate.test.ts
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pino from "pino";
import { installFakeTmux } from "./support/fake-tmux.js";
import { ConfigSchema } from "../src/shared/config.js";
import { bindCliBackends } from "../src/shared/cli-backends.js";
import type { OutMsg, ReplyHandle, SendResult, Transport } from "../src/shared/transport.js";
import type { MirrorPorts } from "../src/daemon/session/ensure-pane.js";

const tmux = installFakeTmux(); // 任何漏网的 runTmux 都落在假 tmux 上 (一律成功、display-message 空答)
const { loadMirrorStore } = await import("../src/daemon/mirror-store.js");
const { startMirror } = await import("../src/daemon/mirror-bridge.js");
const approvalFlows = await import("../src/daemon/approval.js");
const { NO_IDENTITY } = await import("../src/daemon/session/types.js");
const { FakeWecomClient } = await import("./support/fake-wecom-client.js");
const { bindNoticeBox } = await import("../src/daemon/notices.js");
const { initDetailPersistence, lastChannelOf } = await import("../src/daemon/detail.js");

const root = mkdtempSync(join(tmpdir(), "inject-gate-"));
initDetailPersistence(join(root, "state"));
tmux.screen({ paneId: "%live" }); // 存活核对 (restore / paneAliveFor 走真 runTmux): %live 是活的
const mkCfg = (over: Record<string, unknown> = {}) => ConfigSchema.parse({
  bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(root, "state") },
  wrc: { allowFrom: ["user:tester"], cwd: root, mirror: { brief: true }, ...over },
});

type Injected = { text: string; tmuxTarget: string; freshSpawn?: boolean; requireIdle?: unknown; hasGuard: boolean; prepared?: string };
const harness = (opts: { cfg?: ReturnType<typeof mkCfg>; probe?: () => { state: string }; spawn?: (args: Record<string, unknown>) => Record<string, unknown>; inject?: (a: Record<string, unknown>) => Record<string, unknown> } = {}) => {
  const cfg = opts.cfg ?? mkCfg();
  bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
  const sent: string[] = [];
  /** 回在发话那条消息上的话 (占位气泡 open / cover)。 */
  const replies: string[] = [];
  const probes: string[] = [];
  const spawns: Array<Record<string, unknown>> = [];
  const injected: Injected[] = [];
  const script: { busy?: boolean; failAfterPrepare?: boolean; onPasted?: (full: string) => Promise<void> } = {};
  const transport = { id: "feishu", caps: { markdown: "plain", maxTextBytes: 100_000, placeholder: { windowMs: 350_000 }, cards: "native", cardUpdateWindowMs: 5000, threads: false, createThread: false, replyToId: false, media: "inline", history: false },
    owns: () => true, addrOf: (r: string) => ({ kind: "group", chat: r }), roomOf: (a: { chat: string }) => a.chat,
    send: async () => ({ ok: true }), sendCard: async () => ({ ok: true }), updateCard: async () => true,
    placeholder: { open: async (_h: unknown, md?: string) => { replies.push(md ?? ""); return { transport: "feishu", data: {} }; }, update: async () => true, cover: async () => true, close: async () => undefined },
  } as unknown as Transport;
  const registry = {
    of: () => transport, byId: () => transport,
    send: async (_room: string, m: OutMsg): Promise<SendResult> => { sent.push(m.md); return { ok: true }; },
    sendCard: async (): Promise<SendResult> => ({ ok: true }),
  };
  const ports: MirrorPorts = {
    probePane: (async (pane: string) => { probes.push(pane); return (opts.probe?.() ?? { state: "session" }); }) as never,
    spawnTmuxClaude: (async (args: Record<string, unknown>) => { spawns.push(args); return opts.spawn?.(args) ?? { ok: true, tmuxPane: `%n${spawns.length}`, tmuxSession: "s-new" }; }) as never,
    // 按真 inject 的次序与语义演: 先判忙 / 预检失败 (一个字没动, 提示不消耗), 再核授权, 然后才渲染整段 (prepareText)、
    // 盖印章并解除静默 (beforeInput), 最后才算贴进去; `script` 控制这一次的成败与「CLI 在贴进去之后做了什么」。
    inject: (async (a: Record<string, unknown>) => {
      const rec: Injected = { text: String(a.text), tmuxTarget: String(a.tmuxTarget), freshSpawn: a.freshSpawn as boolean | undefined, requireIdle: a.requireIdle, hasGuard: typeof a.guard === "function" };
      if (script.busy) return { ok: false, retryable: true, reason: "target busy" };
      const early = opts.inject?.(a);
      if (early) return early;
      if (typeof a.guard === "function" && !(a.guard as (p: string) => boolean)("paste")) return { ok: false, retryable: true, reason: "input permission withdrawn" };
      const prepare = a.prepareText as (() => string) | undefined;
      if (prepare) rec.prepared = prepare();
      if (script.failAfterPrepare) { injected.push(rec); return { ok: false, retryable: true, reason: "load failed" }; }
      (a.beforeInput as (() => void) | undefined)?.();
      injected.push(rec);
      await script.onPasted?.(rec.prepared ?? rec.text);
      return { ok: true };
    }) as never,
  };
  const store = loadMirrorStore(join(root, `store-${Math.random().toString(36).slice(2)}.json`));
  const bridge = startMirror({ cfg, log: pino({ level: "silent" }), client: new FakeWecomClient().asClient(), transports: registry as never, store, approvalFlows, identity: NO_IDENTITY, ports } as never);
  const attach = (target: string, over: { tmuxPane?: string; sessionId?: string } = {}) => {
    const sessionId = over.sessionId ?? `sid-${Math.random().toString(36).slice(2, 10)}`;
    const jsonlPath = join(root, ".claude", "projects", root.replace(/[/.]/g, "-"), `${sessionId}.jsonl`);
    mkdirSync(dirname(jsonlPath), { recursive: true });
    writeFileSync(jsonlPath, "");
    const r = bridge.attach({ sessionId, jsonlPath, target, tmuxPane: over.tmuxPane ?? "%live", tmuxSession: "s-old", cwd: root });
    assert.ok(r.ok, `attach: ${r.reason}`);
    return { sessionId, jsonlPath };
  };
  return { bridge, sent, replies, probes, spawns, injected, script, attach, store, cfg };
};
const dispatchArgs = (principal: string, text: string) => ({
  principal, text, frame: { headers: { req_id: "r1" }, body: { msgid: "M1" } } as never, streamId: "M1",
  handle: { transport: "feishu", data: { msg: "M1" } } as ReplyHandle,
});

// ── ① injectText ──
{
  // 活 pane: 探一次, 不重生, 原文贴进那只 pane; 无 requireIdle 不传 (人话 / 同伴默认「不等不打断」)
  const h = harness();
  h.attach("user:tester");
  const r = await h.bridge.injectText("user:tester", "hello peer");
  assert.equal(r.ok, true);
  assert.deepEqual(h.probes, ["%live"]);
  assert.equal(h.spawns.length, 0, "活 pane 不重生");
  assert.equal(h.injected.length, 1);
  assert.equal(h.injected[0]!.tmuxTarget, "%live");
  assert.match(h.injected[0]!.text, /hello peer/);
  assert.equal(h.injected[0]!.prepared?.includes("hello peer"), true, "prepareText 在 pane 放行后渲染整段");
  assert.equal(h.injected[0]!.requireIdle, undefined);
  assert.equal(h.injected[0]!.freshSpawn, false);
  assert.ok((await h.bridge.injectText("user:tester", "again", { requireIdle: true })).ok);
  assert.equal(typeof h.injected[1]!.requireIdle, "function", "requireIdle 交给物理层在抢到 pane 车道之后判");
  // 空文本不进门
  const empty = await h.bridge.injectText("user:tester", "   ");
  assert.deepEqual([empty.ok, empty.retryable], [false, true]);
  assert.equal(h.injected.length, 2);
  // 授权撤了: 一个字都不贴
  const denied = await h.bridge.injectText("user:tester", "x", { guard: () => false });
  assert.deepEqual([denied.ok, denied.retryable], [false, true]);
  assert.equal(h.injected.length, 2);
  // 物理层的失败原样交回 (retryable / uncertain 由 inject 定, 门不改写)
  const h2 = harness({ inject: () => ({ ok: false, retryable: false, uncertain: true, reason: "paste lost" }) });
  h2.attach("user:tester");
  const u = await h2.bridge.injectText("user:tester", "boom");
  assert.deepEqual([u.ok, u.retryable, u.uncertain, u.reason], [false, false, true, "paste lost"]);
  h.bridge.shutdown(); h2.bridge.shutdown();
}
{
  // 没绑定: 不重生, 回「无会话」判决 (出生窗口例外见 gone-birth-window.test)
  const h = harness();
  const r = await h.bridge.injectText("user:nobody", "hi");
  assert.equal(r.ok, false);
  assert.equal(h.spawns.length, 0);
  assert.equal(h.injected.length, 0);
  h.bridge.shutdown();
}
{
  // 死 pane: ensurePane 重生 (--resume 原 sid, 在 runningCwd), 然后贴进新 pane, 并带冷启动宽限
  const h = harness({ probe: () => ({ state: "shell" }) });
  const { sessionId } = h.attach("user:tester");
  const r = await h.bridge.injectText("user:tester", "wake up");
  assert.equal(r.ok, true);
  assert.equal(h.spawns.length, 1);
  assert.equal(h.spawns[0]!.resumeSessionId, sessionId, "按原 sid --resume");
  assert.equal(h.spawns[0]!.cwdOverride, root);
  assert.equal(h.injected[0]!.tmuxTarget, "%n1", "贴进新 pane, 不是旧壳");
  assert.equal(h.injected[0]!.freshSpawn, true);
  assert.match(h.injected[0]!.text, /wake up/);
  assert.equal(h.store.get("user:tester")?.tmuxPane, "%n1", "新 pane 落盘");
  // handoff 携带不重生
  const h2 = harness({ probe: () => ({ state: "gone" }) });
  h2.attach("user:tester");
  const n = await h2.bridge.injectText("user:tester", "carry", { noRespawn: true });
  assert.deepEqual([n.ok, n.retryable], [false, false]);
  assert.equal(h2.spawns.length, 0);
  // tmux 无定论: 不重生、可重试
  const h3 = harness({ probe: () => ({ state: "unknown" }) });
  h3.attach("user:tester");
  const un = await h3.bridge.injectText("user:tester", "later");
  assert.deepEqual([un.ok, un.retryable], [false, true]);
  assert.equal(h3.spawns.length, 0);
  assert.equal(h3.injected.length, 0);
  // 起不来: 失败交回, 绑定不动
  const h4 = harness({ probe: () => ({ state: "gone" }), spawn: () => ({ ok: false, reason: "login expired", retryable: false }) });
  h4.attach("user:tester");
  const f = await h4.bridge.injectText("user:tester", "nope");
  assert.deepEqual([f.ok, f.retryable], [false, false]);
  assert.match(f.reason ?? "", /respawn failed: login expired/);
  assert.equal(h4.store.get("user:tester")?.tmuxPane, "%live");
  for (const x of [h, h2, h3, h4]) x.bridge.shutdown();
}

// ── ② dispatch: 斜杠命令走同一道门 ──
{
  // /clear: 命令贴进 pane, 之后一条裸 "cleared" (room 口径, 不再分群加 [corps] 前缀); 迁移 watcher 武装 (之后无新转录 → 不抛)
  const h = harness();
  h.attach("user:tester");
  await h.bridge.dispatch(dispatchArgs("user:tester", "/clear"));
  assert.equal(h.injected.length, 1);
  assert.equal(h.injected[0]!.text, "/clear", "斜杠命令不带宪章 preamble");
  assert.equal(h.injected[0]!.tmuxTarget, "%live");
  assert.ok(h.sent.includes("cleared"), `/clear 确认裸文案: ${JSON.stringify(h.sent)}`);
  assert.ok(!h.sent.some((m) => /^\[corps\]/.test(m) && m.includes("cleared")));
  h.bridge.shutdown();
}
{
  // /clear 注入失败: 一条 clean, 不报 cleared
  const h = harness({ inject: () => ({ ok: false, retryable: false, reason: "paste lost" }) });
  h.attach("user:tester");
  await h.bridge.dispatch(dispatchArgs("user:tester", "/clear"));
  assert.ok(!h.sent.includes("cleared"));
  assert.deepEqual(h.replies, ["clean"], "失败只在原消息上回一个 clean");
  h.bridge.shutdown();
}
{
  // dispatch 遇死 pane 也经 ensurePane 重生 (与 injectText 同一份), 冷启动宽限随之带上; 重生失败 (无 event 重投) 退化成 spawn 模式注入, 不抹 tmuxSession
  const h = harness({ probe: () => ({ state: "gone" }) });
  h.attach("user:tester");
  await h.bridge.dispatch(dispatchArgs("user:tester", "/status"));
  assert.equal(h.spawns.length, 1);
  assert.equal(h.injected[0]!.tmuxTarget, "%n1");
  assert.equal(h.injected[0]!.freshSpawn, true);
  const h2 = harness({ probe: () => ({ state: "gone" }), spawn: () => ({ ok: false, reason: "no cli" }) });
  h2.attach("user:tester");
  await h2.bridge.dispatch(dispatchArgs("user:tester", "/status"));
  assert.equal(h2.injected[0]!.tmuxTarget, "", "没 pane 可贴: 本轮退化成 spawn 模式注入");
  assert.equal(h2.store.get("user:tester")?.tmuxSession, "s-old", "不抹 tmuxSession, 下一条入站再试");
  h.bridge.shutdown(); h2.bridge.shutdown();
}

// ── ③ 两个入口共用一个熔断窗口 ──
{
  const cfg = mkCfg({ spawnGuard: { maxRespawns: 2, windowMin: 10 } });
  const h = harness({ cfg, probe: () => ({ state: "gone" }), spawn: () => ({ ok: true, tmuxPane: "%dies", tmuxSession: "s-new" }) });
  h.attach("user:tester");
  assert.ok((await h.bridge.injectText("user:tester", "a")).ok);
  assert.ok((await h.bridge.injectText("user:tester", "b")).ok);
  assert.equal(h.spawns.length, 2);
  // 第 3 次 (injectText) 与之后的 dispatch 都被同一个窗口挡住: 不再起 pane
  const third = await h.bridge.injectText("user:tester", "c");
  assert.deepEqual([third.ok, third.retryable], [false, true]);
  assert.match(third.reason ?? "", /respawn 已熔断/);
  await h.bridge.dispatch(dispatchArgs("user:tester", "/status"));
  assert.equal(h.spawns.length, 2, "dispatch 与 injectText 合计封顶");
  assert.equal(h.sent.filter((m) => m.includes("⛔")).length, 1, "封堵只在群里提示一次");
  // /new 重置窗口 (newSession 的 reset): 之后又能重生
  h.bridge.shutdown();
}

// ── ④ newSession 的 spawn 规格 (router / steward 档位): 原 steward-creation 对 newSessionOnce 的切片 ──
{
  const cfg = ConfigSchema.parse({ bot: { botId: "test", secret: "test" }, daemon: { stateDir: join(root, "state4") }, wrc: { defaultCli: "codex", allowFrom: ["user:test"] }, models: {
    router: "standard", steward: "light", backends: { codex: { tiers: {
      standard: { model: "gpt-6.1-sol", effort: "medium" }, light: { model: "gpt-6-luna", effort: "low" },
    } } },
  }, chatPolicy: { "user:test": { steward: "mini" } } });
  const h = harness({ cfg, spawn: () => ({ ok: false, reason: "process boundary" }) });
  const specOf = () => ({ model: h.spawns.at(-1)?.model, effort: h.spawns.at(-1)?.effort, cli: h.spawns.at(-1)?.cli });
  await h.bridge.newSession("user:test");
  assert.deepEqual(specOf(), { model: "gpt-6.1-sol", effort: "medium", cli: "codex" }, "领主首建走 router 档位");
  h.store.set("user:test", { sessionId: "old", jsonlPath: "/old.jsonl", model: "gpt-6-luna", effort: "high" } as never);
  await h.bridge.newSession("user:test", "test", { model: "task-model", effort: "low" });
  assert.deepEqual(specOf(), { model: "gpt-6.1-sol", effort: "medium", cli: "codex" }, "/new 重开领主同样走 router, 显式档位不覆盖");
  await h.bridge.newSession("user:test#child", "child", { model: "task-model", effort: "low" });
  assert.deepEqual({ model: specOf().model, effort: specOf().effort }, { model: "task-model", effort: "low" }, "普通成员保留任务给的 model / effort");
  await h.bridge.newSession("user:test#guide", "guide", { model: "task-model", effort: "low" });
  assert.deepEqual({ model: specOf().model, effort: specOf().effort }, { model: "gpt-6.1-sol", effort: "medium" }, "引导化身首建也走 router");
  h.bridge.shutdown();
}

// ── ⑤ /new 的会话边界回执: 成功只发一条裸 created (无 tip / 项目行); silent 不发; 前一个 pane 没问题 ──
{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const mkSpawn = () => (args: Record<string, unknown>) => {
    const sid = String(args.sessionId ?? args.resumeSessionId ?? `new-${Math.random().toString(36).slice(2, 8)}`);
    const jsonlPath = join(root, ".claude", "projects", root.replace(/[/.]/g, "-"), `${sid}.jsonl`);
    mkdirSync(dirname(jsonlPath), { recursive: true });
    writeFileSync(jsonlPath, "");
    return { ok: true, sessionId: sid, jsonlPath, tmuxPane: "%born", tmuxSession: "s-born", cwd: root };
  };
  const h = harness({ spawn: mkSpawn() });
  let spawned = 0;
  h.bridge.onSpawn(() => { spawned++; }); // 4b: onSpawn 现在是总线上 `spawned` 事件的 hooks 订阅方, 新 pane 落地恰好报一次
  const r = await h.bridge.newSession("user:tester", "tester");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(spawned, 1, "newSession 成功: onSpawn 钩子恰好一次");
  await sleep(1500);
  assert.equal(h.sent.length, 1, `/new 只发一条回执: ${JSON.stringify(h.sent)}`);
  assert.match(h.sent[0]!, /created$/, "回执就是 created (带会话名头), 无 tip / 项目行");
  const quiet = harness({ spawn: mkSpawn() });
  assert.equal((await quiet.bridge.newSession("user:tester", "tester", { silent: true })).ok, true);
  await sleep(1500);
  assert.deepEqual(quiet.sent, [], "silent 开会话不发回执");
  h.bridge.shutdown(); quiet.bridge.shutdown();
}

// ═══ ⑥ 投递的归属边界 (原 pane-delivery 后半的断言, 现在对真 startMirror 行为化; inject 替身按真 inject 的次序演) ═══
{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const rid = (): string => Math.random().toString(36).slice(2, 10);
  const ts = (): string => new Date().toISOString();
  const userLine = (text: string): string => JSON.stringify({ type: "user", uuid: `u-${rid()}`, isSidechain: false, timestamp: ts(), message: { role: "user", content: text } });
  const assistantText = (text: string): string => JSON.stringify({ type: "assistant", uuid: `a-${rid()}`, isSidechain: false, timestamp: ts(), message: { id: `msg-${rid()}`, role: "assistant", model: "m", content: [{ type: "text", text }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, service_tier: "standard" } } });
  const detailsText = (): string => { try { return readFileSync(join(root, "state", "details.jsonl"), "utf8"); } catch { return ""; } };
  const mkSpawn = (born: Map<string, string>) => (args: Record<string, unknown>) => {
    const sid = String(args.sessionId ?? args.resumeSessionId ?? `new-${rid()}`);
    const jsonlPath = join(root, ".claude", "projects", root.replace(/[/.]/g, "-"), `${sid}.jsonl`);
    mkdirSync(dirname(jsonlPath), { recursive: true });
    writeFileSync(jsonlPath, "");
    born.set(sid, jsonlPath);
    return { ok: true, sessionId: sid, jsonlPath, tmuxPane: "%born", tmuxSession: "s-born", cwd: root };
  };
  /** 提示信箱的替身: 记 suffix / commit 的每次调用 (真 noticeSuffixFor / noticeCommitFor 读的就是进程内这一个)。 */
  const notices = { suffix: [] as Array<{ via: unknown; lead: unknown; carried: string }>, commit: [] as string[] };
  bindNoticeBox({ post: () => undefined, drain: () => [], forget: () => undefined,
    suffix: (_t: string, via: unknown, lead: unknown, carried?: string) => { notices.suffix.push({ via, lead, carried: carried ?? "" }); return " <<NOTICE>>"; },
    commit: (_t: string, pasted: string) => { notices.commit.push(pasted); },
  } as never);
  const reset = (): void => { notices.suffix.length = 0; notices.commit.length = 0; };

  // 6a 失败 / 忙的重试: 一个字没贴就不消耗提示、不盖印章、不 commit; 只有 r.ok 之后才 commit 贴进去的整段
  {
    const h = harness();
    h.attach("user:tester");
    reset();
    h.script.busy = true;
    for (let i = 0; i < 3; i++) { const r = await h.bridge.injectText("user:tester", "receipt", { requireIdle: true }); assert.deepEqual([r.ok, r.retryable], [false, true]); }
    assert.equal(notices.suffix.length, 0, "忙重试不渲染尾巴 (不消耗提示)");
    assert.equal(notices.commit.length, 0);
    h.script.busy = false;
    h.script.failAfterPrepare = true;
    const f = await h.bridge.injectText("user:tester", "receipt", { requireIdle: true });
    assert.equal(f.ok, false);
    assert.equal(notices.suffix.length, 1, "渲染过 (这一轮的提示已用掉, 同名册增量)");
    assert.equal(notices.commit.length, 0, "失败不 commit 游标");
    h.script.failAfterPrepare = false;
    assert.equal((await h.bridge.injectText("user:tester", "peer line", { requireIdle: true })).ok, true);
    assert.equal(notices.commit.length, 1, "r.ok 之后才 commit");
    assert.match(notices.commit[0]!, /peer line/);
    assert.equal(notices.commit[0], h.injected.at(-1)!.prepared, "commit 的是贴进去的那一整段");
    h.bridge.shutdown();
  }
  // 6b 唤醒尾巴: tail.via / tail.lead 原样交给提示信箱, 没有 tail 的注入 (同伴 / 回执 / 定时) 不带
  {
    const h = harness();
    h.attach("user:tester");
    reset();
    const tail = { via: { human: { channel: "chat:G" } }, lead: [() => ({ text: "", keys: [] })] };
    assert.equal((await h.bridge.injectText("user:tester", "human line", { requireIdle: true, tail: tail as never })).ok, true);
    assert.equal(notices.suffix[0]!.via, tail.via, "tail.via 原样交给提示信箱");
    assert.equal(notices.suffix[0]!.lead, tail.lead, "tail.lead 原样交给提示信箱");
    assert.match(notices.suffix[0]!.carried, /human line/);
    assert.equal((await h.bridge.injectText("user:tester", "peer line", { requireIdle: true })).ok, true);
    assert.deepEqual(notices.suffix[1]!.via, {}, "没有 tail 就没有 via");
    assert.deepEqual(notices.suffix[1]!.lead, [], "没有 tail 就没有 lead");
    h.bridge.shutdown();
  }
  // 6c 印章先于输入可见、静默在贴时解除: 贴进去之后 CLI 立刻落盘的用户行 / 回复行 (真 inject 的验证循环能拖好几秒) 不能被当成「手敲」或被静默吞掉
  {
    const born = new Map<string, string>();
    const h = harness({ spawn: mkSpawn(born) });
    const r0 = await h.bridge.newSession("user:alice", "alice"); // 新生 pane: justSpawned + muteUntilInject
    assert.equal(r0.ok, true);
    const jsonl = born.get(r0.sessionId!)!;
    h.script.onPasted = async (full) => {
      appendFileSync(jsonl, userLine(full) + "\n" + assistantText("ASSIST-AFTER-PASTE") + "\n");
      await sleep(2500); // 贴进去之后、inject 返回之前: tail 已经读到这两行
    };
    const r = await h.bridge.injectText("user:alice", "peer wake", { speaker: "user:carol", channel: "chat:G9", requireIdle: true });
    assert.equal(r.ok, true);
    assert.equal(h.injected[0]!.freshSpawn, true, "新生 pane 带冷启动宽限");
    const seal = lastChannelOf("user:alice");
    assert.equal(seal?.speaker, "user:carol", "印章盖在输入可见之前 → 落盘的那行认得出是谁说的");
    assert.equal(seal?.channel, "chat:G9");
    assert.ok(detailsText().includes("ASSIST-AFTER-PASTE"), "静默在贴时解除: 紧跟落盘的回复没被吞");
    // 第二条: 冷启动宽限只给第一条 (justSpawned 在贴时消费)
    h.script.onPasted = undefined;
    assert.equal((await h.bridge.injectText("user:alice", "second", { requireIdle: true })).ok, true);
    assert.equal(h.injected[1]!.freshSpawn, false);
    h.bridge.shutdown();
  }
  // 6d 失败的那次不盖印章: 之后同文的「手敲」行不会被认成那次注入的说话人
  {
    const h = harness();
    const { jsonlPath } = h.attach("user:dave");
    h.script.failAfterPrepare = true;
    assert.equal((await h.bridge.injectText("user:dave", "never pasted", { speaker: "user:mallory", channel: "chat:G7" })).ok, false);
    appendFileSync(jsonlPath, userLine("never pasted") + "\n");
    await sleep(1800);
    assert.notEqual(lastChannelOf("user:dave")?.speaker, "user:mallory", "没贴进去就没有印章");
    h.bridge.shutdown();
  }
  // 6e dispatch 的 afterProbe 才消费 justSpawned: 新生 pane 的第一条斜杠命令带冷启动宽限, 第二条不再带
  {
    const born = new Map<string, string>();
    const h = harness({ spawn: mkSpawn(born) });
    assert.equal((await h.bridge.newSession("user:erin", "erin")).ok, true);
    await h.bridge.dispatch(dispatchArgs("user:erin", "/status"));
    await h.bridge.dispatch(dispatchArgs("user:erin", "/status"));
    assert.deepEqual(h.injected.map((i) => i.freshSpawn), [true, false], "冷启动宽限只给第一条, 探活之后即消费");
    h.bridge.shutdown();
  }
  // 6f /clear 武装迁移 watcher: 命令贴进去后 CLI 换新 sid 落盘的转录 (首条是 /clear) 要被跟上
  {
    const h = harness();
    const { sessionId, jsonlPath } = h.attach("user:tester");
    await h.bridge.dispatch(dispatchArgs("user:tester", "/clear"));
    const newSid = `post-clear-${rid()}`;
    const next = join(dirname(jsonlPath), `${newSid}.jsonl`);
    writeFileSync(next, userLine("<command-name>/clear</command-name>") + "\n" + userLine("first real message") + "\n");
    await sleep(2200);
    assert.deepEqual(h.bridge.status().mirrors.map((m) => m.sessionId), [newSid], `绑定迁到 /clear 之后的新转录 (旧 ${sessionId})`);
    h.bridge.shutdown();
  }
  // 6g 绑定在 store 里、内存里没有 (reload 之后): 懒恢复后照常贴进原 pane, 不重生
  {
    const h = harness();
    const sessionId = `sid-${rid()}`;
    const jsonlPath = join(root, ".claude", "projects", root.replace(/[/.]/g, "-"), `${sessionId}.jsonl`);
    mkdirSync(dirname(jsonlPath), { recursive: true });
    writeFileSync(jsonlPath, "");
    h.store.set("user:frank", { sessionId, jsonlPath, tmuxSession: "s-old", tmuxPane: "%live", cwd: root } as never);
    assert.equal(h.bridge.status().mirrors.length, 0, "内存里没有");
    const r = await h.bridge.injectText("user:frank", "after reload");
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.injected[0]!.tmuxTarget, "%live");
    assert.equal(h.spawns.length, 0);
    h.bridge.shutdown();
  }
  // 6h #1 dispatch 探活之后授权撤了: 不静默 return (气泡要挂到 hardTimer 才收), 照旧往下走, 由物理层的 guard 拒绝 → 一行 [mirror] ✗ 收口
  {
    let allowed = true;
    const h = harness({ probe: () => { allowed = false; return { state: "session" }; } });
    h.attach("user:tester");
    await h.bridge.dispatch({ ...dispatchArgs("user:tester", "/status"), guard: () => allowed });
    assert.equal(h.injected.length, 0, "撤权: 一个字没贴");
    assert.ok(h.sent.some((m) => m.includes("[mirror] ✗")), `撤权要有收口的提示, 不能静默: ${JSON.stringify(h.sent)}`);
    h.bridge.shutdown();
  }
  // 6i 同上, 但只是会话换了 sid (/clear 迁移刚好落在探活期间): 照常贴进同一 pane
  // —— sid 不在 dispatch 的授权判据里 (见 ensure-pane.test 对单元的钉法); 这里钉的是整条路径不静默丢掉命令。
  // 做法: 先 /clear 武装迁移 watcher, 再发一条 /status, 它的探活期间落下 /clear 的新转录并等 watcher 把同一个 attachment 就地迁到新 sid。
  {
    let swapAt: (() => Promise<void>) | undefined;
    const h = harness({ probe: (() => (swapAt ? swapAt() : Promise.resolve()).then(() => ({ state: "session" }))) as never });
    const { jsonlPath } = h.attach("user:tester");
    await h.bridge.dispatch(dispatchArgs("user:tester", "/clear"));
    const newSid = `post-clear-${rid()}`;
    swapAt = async () => {
      swapAt = undefined;
      writeFileSync(join(dirname(jsonlPath), `${newSid}.jsonl`), userLine("<command-name>/clear</command-name>") + "\n" + userLine("first real message") + "\n");
      await sleep(1500);
    };
    await h.bridge.dispatch(dispatchArgs("user:tester", "/status"));
    assert.deepEqual(h.bridge.status().mirrors.map((m) => m.sessionId), [newSid], "探活期间迁移落地了 (前提)");
    assert.deepEqual(h.injected.map((i) => i.text), ["/clear", "/status"], `换 sid 不丢命令: ${JSON.stringify(h.sent)}`);
    assert.equal(h.injected[1]!.tmuxTarget, "%live");
    assert.ok(!h.sent.some((m) => m.includes("[mirror] ✗")), "换 sid 不是撤权, 不该报错");
    h.bridge.shutdown();
  }
  // 6j /clear 打到死 pane: ensurePane 重生时 skipForkWatch —— 之后只认 /clear 自己的迁移 watcher, 不另起「resume 分叉」跟随。
  // 观察法 (变异: dispatch 传 skipForkWatch:false): 分叉跟随认「任何带用户话的新转录」, 一旦另起就会把下面的普通转录认领走。
  // 成功路径上 /clear 的 watcher 会重新武装并顶掉分叉跟随, 所以分叉跟随只在「/clear 注入失败 (watcher 不再武装)」时才看得出来。
  {
    const dirOf = (jsonlPath: string): string => dirname(jsonlPath);
    const plain = (jsonlPath: string): string => {
      const sid = `fork-${rid()}`;
      writeFileSync(join(dirOf(jsonlPath), `${sid}.jsonl`), userLine("an ordinary resumed conversation") + "\n");
      return sid;
    };
    // 失败路径: 重生后 /clear 没贴进去 → 没有任何 watcher 在跟; 普通分叉转录不该被认领
    const h = harness({ probe: () => ({ state: "gone" }), inject: () => ({ ok: false, retryable: false, reason: "paste lost" }) });
    const { sessionId, jsonlPath } = h.attach("user:tester");
    await h.bridge.dispatch(dispatchArgs("user:tester", "/clear"));
    assert.equal(h.spawns.length, 1, "死 pane 先重生");
    plain(jsonlPath);
    await sleep(1800);
    assert.deepEqual(h.bridge.status().mirrors.map((m) => m.sessionId), [sessionId], "/clear 重生不另起分叉跟随: 普通分叉转录不迁绑定");
    h.bridge.shutdown();
    // 成功路径: 普通分叉转录不迁, /clear 转录才迁
    const h2 = harness({ probe: () => ({ state: "gone" }) });
    const r2 = h2.attach("user:tester");
    await h2.bridge.dispatch(dispatchArgs("user:tester", "/clear"));
    assert.equal(h2.spawns.length, 1);
    plain(r2.jsonlPath);
    await sleep(1200);
    assert.deepEqual(h2.bridge.status().mirrors.map((m) => m.sessionId), [r2.sessionId], "普通分叉不迁");
    const clearSid = `post-clear-${rid()}`;
    writeFileSync(join(dirOf(r2.jsonlPath), `${clearSid}.jsonl`), userLine("<command-name>/clear</command-name>") + "\n" + userLine("first real message") + "\n");
    await sleep(2200);
    assert.deepEqual(h2.bridge.status().mirrors.map((m) => m.sessionId), [clearSid], "/clear 转录才是迁移目标");
    h2.bridge.shutdown();
  }
  bindNoticeBox({ post: () => undefined, drain: () => [], forget: () => undefined, suffix: () => "", commit: () => undefined } as never);
}

tmux.dispose();
console.log("inject-gate: injectText 活 / 死 / 无定论 / 无绑定 / 撤权 · dispatch 同门 (/clear 确认, 重生) · 熔断合计封顶 · newSession spawn 规格 全过");
process.exit(0);
