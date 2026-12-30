// brief 固定 (架构迁移第 6 步): 非 brief 的打字机流 / 延迟状态机 / 传输直引用退役后, 仍保留的出站行为的 oracle。
// 跑**真** startMirror (ports 换替身, 同 tests/inject-gate.test.ts), 钉住:
//   ① 人话 dispatch: 开占位气泡 (经 registry 传输), 企微 WSClient 一个字节都不碰 (stream / sendMessage 皆空)
//   ② 注入失败的三种出口: 不可重试 → `[mirror] ✗` 走 registry.send; 可重试且有 event → 只回 onSubmitted 不发话; 不确定 → ⚠ 提示
//   ③ 连发两条: 都不碰 WSClient (对话边界收上一轮)
//   ④ /stop (teardown) 收掉挂着的气泡, 同样不碰 WSClient
//   ⑤ flushBeforeCard: 发卡前把 standalone 防抖里压着的字推出去并等队列落地
//   ⑥ 占位窗口: 气泡的兜底收口计时器取传输的 caps.placeholder.windowMs; 窗口 0 的传输 (微信 typing 以外的无窗口口径) 不挂 350s 计时器
//   ⑦ (第 6 步新增语义) wrc.mirror.brief:false / 显式设了 outboundDeferMs: 启动 warn 恰好一次, 照 brief 处理; 没设不 warn
// 运行: npx tsx tests/brief-only.test.ts
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pino from "pino";
import { installFakeTmux } from "./support/fake-tmux.js";
import { ConfigSchema } from "../src/shared/config.js";
import { bindCliBackends } from "../src/shared/cli-backends.js";
import type { OutMsg, ReplyHandle, SendResult, Transport } from "../src/shared/transport.js";
import type { MirrorPorts } from "../src/daemon/session/ensure-pane.js";

const tmux = installFakeTmux();
const { loadMirrorStore } = await import("../src/daemon/mirror-store.js");
const { startMirror } = await import("../src/daemon/mirror-bridge.js");
const approvalFlows = await import("../src/daemon/approval.js");
const { NO_IDENTITY } = await import("../src/daemon/session/types.js");
const { FakeWecomClient } = await import("./support/fake-wecom-client.js");
const { initDetailPersistence } = await import("../src/daemon/detail.js");

const root = mkdtempSync(join(tmpdir(), "brief-only-"));
initDetailPersistence(join(root, "state"));
tmux.screen({ paneId: "%live" });
const mkCfg = (mirror: Record<string, unknown> = {}) => ConfigSchema.parse({
  bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(root, "state") },
  wrc: { allowFrom: ["user:tester"], cwd: root, mirror: { brief: true, ...mirror } },
});

const harness = (opts: { mirror?: Record<string, unknown>; windowMs?: number; sendDelayMs?: number; inject?: () => Record<string, unknown> } = {}) => {
  const cfg = mkCfg(opts.mirror);
  bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
  const sent: string[] = [];
  const placeholder: string[] = [];
  const warns: string[] = [];
  const ws = new FakeWecomClient();
  const transport = { id: "feishu", caps: { markdown: "plain", maxTextBytes: 100_000, placeholder: { windowMs: opts.windowMs ?? 350_000 }, cards: "native", cardUpdateWindowMs: 5000, threads: false, createThread: false, replyToId: false, media: "inline", history: false },
    owns: () => true, addrOf: (r: string) => ({ kind: "group", chat: r }), roomOf: (a: { chat: string }) => a.chat,
    send: async () => ({ ok: true }), sendCard: async () => ({ ok: true }), updateCard: async () => true,
    placeholder: {
      open: async (_h: unknown, md?: string) => { placeholder.push(`open:${md ?? ""}`); return { transport: "feishu", data: {} }; },
      update: async (_h: unknown, md: string) => { placeholder.push(`update:${md}`); return true; },
      cover: async (_h: unknown, md: string) => { placeholder.push(`cover:${md}`); return true; },
      close: async () => { placeholder.push("close"); },
    },
  } as unknown as Transport;
  const registry = {
    of: () => transport, byId: () => transport,
    send: async (_room: string, m: OutMsg): Promise<SendResult> => { if (opts.sendDelayMs) await new Promise((r) => setTimeout(r, opts.sendDelayMs)); sent.push(m.md); return { ok: true }; },
    sendCard: async (): Promise<SendResult> => ({ ok: true }),
  };
  const ports: MirrorPorts = {
    probePane: (async () => ({ state: "session" })) as never,
    spawnTmuxClaude: (async () => ({ ok: true, tmuxPane: "%n1", tmuxSession: "s-new" })) as never,
    inject: (async (a: Record<string, unknown>) => {
      const early = opts.inject?.();
      if (early) return early;
      (a.beforeInput as (() => void) | undefined)?.();
      return { ok: true };
    }) as never,
  };
  const log = pino({ level: "silent" });
  const warn = log.warn.bind(log);
  log.warn = ((...x: unknown[]) => { warns.push(x.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")); return (warn as (...a: unknown[]) => void)(...x); }) as never;
  const store = loadMirrorStore(join(root, `store-${Math.random().toString(36).slice(2)}.json`));
  const bridge = startMirror({ cfg, log, client: ws.asClient(), transports: registry as never, store, approvalFlows, identity: NO_IDENTITY, ports } as never);
  const attach = (target: string) => {
    const sessionId = `sid-${Math.random().toString(36).slice(2, 10)}`;
    const jsonlPath = join(root, ".claude", "projects", root.replace(/[/.]/g, "-"), `${sessionId}.jsonl`);
    mkdirSync(dirname(jsonlPath), { recursive: true });
    writeFileSync(jsonlPath, "");
    assert.ok(bridge.attach({ sessionId, jsonlPath, target, tmuxPane: "%live", tmuxSession: "s-old", cwd: root }).ok);
    return jsonlPath;
  };
  const submitted: Array<Record<string, unknown>> = [];
  const dispatch = (text: string, extra: Record<string, unknown> = {}) => bridge.dispatch({
    principal: "user:tester", text, frame: { headers: { req_id: "r1" }, body: { msgid: "M1" } } as never, streamId: "M1",
    handle: { transport: "feishu", data: { msg: "M1" } } as ReplyHandle,
    onSubmitted: (r: unknown) => submitted.push(r as Record<string, unknown>), ...extra,
  } as never);
  const untouched = (): void => {
    assert.deepEqual([ws.streams.length, ws.sent.length, ws.updates.length, ws.replies.length], [0, 0, 0, 0], "企微 WSClient 一个字节都不碰");
  };
  return { bridge, sent, placeholder, warns, ws, attach, dispatch, submitted, untouched, cfg };
};

/** 往转录里写一条 CLI 侧的 /goal 标记 + 一行进度正文: 没有 brief 气泡, 横幅与正文都进 standalone 防抖缓冲 (30s 才发)。 */
const seedGoal = (jsonl: string): void => {
  appendFileSync(jsonl, JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: 'session-scoped Stop hook is now active with condition: "GOAL-COND"' } }) + "\n");
  appendFileSync(jsonl, JSON.stringify({ type: "assistant", uuid: "u-g1", message: { role: "assistant", content: [{ type: "text", text: "GOAL-PROGRESS-LINE" }], stop_reason: null } }) + "\n");
};
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
const buffered = (h: { sent: string[] }): boolean => !h.sent.join("\n").includes("GOAL-PROGRESS-LINE");

// ① 人话 dispatch
{
  const h = harness();
  h.attach("user:tester");
  await h.dispatch("hello there");
  assert.equal(h.placeholder.filter((p) => p.startsWith("open:")).length, 1, "占位气泡经传输开了一次");
  assert.equal(h.submitted.length, 1);
  assert.equal(h.submitted[0]!.ok, true);
  h.untouched();
  // ③ 连发第二条: 上一轮在对话边界收掉, 新开一个
  await h.dispatch("second one");
  assert.equal(h.placeholder.filter((p) => p.startsWith("open:")).length, 2);
  h.untouched();
  // ④ /stop: teardown 收掉挂着的气泡
  const r = await h.bridge.interruptPane("user:tester", { teardown: true }) as { ok: boolean; torndown?: number };
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.torndown, 1, "teardown 收掉挂着的那一轮 (1 个气泡)");
  assert.equal((await h.bridge.interruptPane("user:tester", { teardown: true }) as { torndown?: number }).torndown, 0, "已收干净: 再 /stop 收 0 个");
  h.untouched();
  h.bridge.shutdown();
}

// ② 注入失败的出口
{
  const h = harness({ inject: () => ({ ok: false, retryable: false, reason: "paste lost" }) });
  h.attach("user:tester");
  await h.dispatch("hi");
  assert.ok(h.sent.some((m) => m.includes("[mirror] ✗ paste lost")), `不可重试: ✗ 提示走 registry.send: ${JSON.stringify(h.sent)}`);
  assert.equal(h.submitted[0]!.ok, false);
  h.untouched();
  h.bridge.shutdown();
}
{
  const h = harness({ inject: () => ({ ok: false, retryable: true, reason: "target busy" }) });
  h.attach("user:tester");
  await h.dispatch("hi", { eventId: "ev-1" });
  assert.equal(h.sent.filter((m) => m.includes("[mirror]")).length, 0, "可重试且有 event: 不发话, 交给事件层重投");
  assert.deepEqual([h.submitted[0]!.ok, h.submitted[0]!.retryable], [false, true]);
  h.untouched();
  h.bridge.shutdown();
}
{
  const h = harness({ inject: () => ({ ok: false, retryable: false, uncertain: true, reason: "unsure" }) });
  h.attach("user:tester");
  await h.dispatch("hi");
  assert.ok(h.sent.some((m) => m.includes("[mirror] ⚠ 暂时无法确认")), `不确定: ⚠ 提示: ${JSON.stringify(h.sent)}`);
  h.untouched();
  h.bridge.shutdown();
}

// ⑤ flushBeforeCard: 发卡前把 standalone 防抖 (默认 30s) 里压着的字推出去并等队列落地
//    素材: CLI 侧设了 /goal (没有 brief 气泡 → 横幅与进度正文都走 enqueueStandalone 的防抖缓冲)。
{
  const h = harness({ sendDelayMs: 80 }); // 发送要花时间: flushBeforeCard 必须等队列落地才返回
  const jsonl = h.attach("user:tester");
  const sid = (h.bridge.sessionInfo("user:tester") as { sessionId: string }).sessionId;
  seedGoal(jsonl);
  await h.bridge.flushBeforeCard(sid); // 内部先 drain tail (条目进缓冲), 再强制发防抖缓冲, 再等 FIFO 落地
  const all = h.sent.join("\n");
  assert.ok(all.includes("GOAL-COND") && all.includes("GOAL-PROGRESS-LINE"), `发卡前 standalone 缓冲被强制推出: ${JSON.stringify(h.sent)}`);
  h.untouched();
  h.bridge.shutdown();
}

// ⑤b /stop (teardown) 把 standalone 防抖缓冲里压着的字也推出去 (不是丢掉)
{
  const h = harness();
  const jsonl = h.attach("user:tester");
  seedGoal(jsonl);
  await settle(3000); // 等 tail 读到这两行 (进缓冲, 30s 防抖内不发)
  assert.ok(buffered(h), `素材应还压在防抖缓冲里: ${JSON.stringify(h.sent)}`);
  await h.bridge.interruptPane("user:tester", { teardown: true });
  assert.ok(h.sent.join("\n").includes("GOAL-PROGRESS-LINE"), `teardown 排空 standalone 缓冲: ${JSON.stringify(h.sent)}`);
  h.bridge.shutdown();
}
// ⑤c 新消息 (对话边界) 先把上一段 standalone 缓冲推出去, 不让它夹进新一轮
{
  const h = harness();
  const jsonl = h.attach("user:tester");
  seedGoal(jsonl);
  await settle(3000);
  assert.ok(buffered(h), `素材应还压在防抖缓冲里: ${JSON.stringify(h.sent)}`);
  await h.dispatch("next question");
  assert.ok(h.sent.join("\n").includes("GOAL-PROGRESS-LINE"), `dispatch 在开新轮前排空 standalone 缓冲: ${JSON.stringify(h.sent)}`);
  h.bridge.shutdown();
}

// ⑥ 占位窗口: 兜底收口计时器取传输窗口
{
  const delays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => { if (typeof ms === "number") delays.push(ms); return (realSetTimeout as (...a: unknown[]) => unknown)(fn, ms, ...rest); }) as never;
  try {
    const a = harness({ windowMs: 350_000 });
    a.attach("user:tester");
    await a.dispatch("x");
    // 计时器 = 窗口 − 已过毫秒, 慢机器上会差 1ms (349_999), 不能要求恰好等于
    assert.ok(delays.some((d) => d >= 349_000 && d <= 350_000), `窗口 350s 的传输挂 350s 兜底计时器: ${JSON.stringify(delays.filter((d) => d >= 100_000))}`);
    a.bridge.shutdown();
    delays.length = 0;
    const b = harness({ windowMs: 0 });
    b.attach("user:tester");
    await b.dispatch("x");
    assert.ok(!delays.some((d) => d >= 300_000), `无占位窗口的传输不挂 350s 计时器: ${JSON.stringify(delays.filter((d) => d >= 100_000))}`);
    await settle(200); // 也不能挂一个 0ms 的: 它会立刻把气泡收成「仍在处理中」
    assert.ok(!b.placeholder.some((p) => p.includes("仍在处理中")), `无窗口的传输不被兜底计时器收口: ${JSON.stringify(b.placeholder)}`);
    b.bridge.shutdown();
  } finally { globalThis.setTimeout = realSetTimeout; }
}

// ⑦ brief:false 退役 (第 6 步新增语义): 启动 warn 一次, 行为与 brief:true 相同
{
  const off = harness({ mirror: { brief: false } });
  assert.ok(off.warns.some((w) => w.includes("brief") && w.includes("退役")), `brief:false 启动 warn: ${JSON.stringify(off.warns)}`);
  off.attach("user:tester");
  await off.dispatch("hello");
  assert.equal(off.placeholder.filter((p) => p.startsWith("open:")).length, 1, "brief:false 照 brief 处理: 开占位气泡");
  off.untouched();
  off.bridge.shutdown();
  assert.equal(off.warns.filter((w) => w.includes("退役")).length, 1, `brief:false 恰好 warn 一次: ${JSON.stringify(off.warns)}`);
  const on = harness();
  assert.equal(on.warns.filter((w) => w.includes("退役")).length, 0, "没设过 (默认 brief:true、无 outboundDeferMs) 不 warn");
  on.bridge.shutdown();
  const brief = harness({ mirror: { brief: true } });
  assert.equal(brief.warns.filter((w) => w.includes("退役")).length, 0, "显式 brief:true 不 warn");
  brief.bridge.shutdown();
  // outboundDeferMs: 显式设过 (哪怕设的恰好是旧默认 3000) 就 warn 一次, 且值被忽略 (仍开占位气泡)
  for (const v of [3000, 0, 8000]) {
    const d = harness({ mirror: { outboundDeferMs: v } });
    assert.equal(d.warns.filter((w) => w.includes("outboundDeferMs") && w.includes("退役")).length, 1, `outboundDeferMs=${v} 恰好 warn 一次: ${JSON.stringify(d.warns)}`);
    d.attach("user:tester");
    await d.dispatch("hello");
    assert.equal(d.placeholder.filter((p) => p.startsWith("open:")).length, 1, `outboundDeferMs=${v} 被忽略: 照常开占位气泡`);
    d.untouched();
    d.bridge.shutdown();
  }
}
console.log("brief-only: all ok");
process.exit(0);
