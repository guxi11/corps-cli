// 步骤 4b 的事件缝: 钉住 replay golden 抓不到的几个次序点 / 接线点 (它们在 4b 变异自检里「golden 不红」)。
//   A. 订阅方次序: `turns` 必须先于 `presenter` —— 用户行被印章认领后, presenter 不得再对它做「对话边界清算」(voidTurnAgents)
//   B. `activateDispatch`: 先收旧轮、后换 event id (收口的重复终稿判据读的是旧 event id)
//   C. `turn-end` 事件: 硬 turn_end 才发, 且在 closeBriefTurn 之前 (订阅方看到 turn 仍开着); 软的 / 没有活跃 turn 不发
//   D. `user_inject` 经 turns 订阅方记成插话 (golden 的 queued_command 夹具没有印章可认)
//   E. 总线: 注册顺序派发, 一个订阅方抛了不影响别的
//   F. 状态以绑定对象为键: 两个绑定互不串; 同一个绑定原地换 sid 不丢
//   G. 门面接线: tool_use 签名账由 `tool-sigs` 订阅方记 (flushBeforeCard 的 poll-drain 靠它); onSpawn / onContextCut 钩子仍可装
// 运行: npx tsx tests/session-events.test.ts
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";

const root = mkdtempSync(join(tmpdir(), "session-events-"));
process.env.HOME = root;
const { initDetailPersistence, recordTurnStart, getDetail } = await import("../daemon/detail.js");
const { createBriefPresenter } = await import("../daemon/session/presenter/brief.js");
const { createTurns } = await import("../daemon/session/turns.js");
const { createSessionEvents } = await import("../daemon/session/events.js");
const { NO_IDENTITY } = await import("../daemon/session/types.js");
const approvalFlows = await import("../daemon/approval.js");
type AttachState = import("../daemon/session/types.js").AttachState;
type SessionEvent = import("../daemon/session/events.js").SessionEvent;

initDetailPersistence(join(root, "state"));
const cfg = ConfigSchema.parse({ bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(root, "state") }, wrc: { allowFrom: ["user:tester"], mirror: { brief: true, flushBeforeCardWaitMs: 300 } } });
const TARGET = "chat:wrEvents#w1";
const noop = (): undefined => undefined;

/** 与门面同样的装配: events + turns(host 惰性取 presenter) + presenter, 订阅方顺序 [turns, presenter, spy]。`order` 可反过来给变异用。 */
const wire = (order: "right" | "wrong" = "right") => {
  const events = createSessionEvents(pino({ level: "silent" }));
  const turns = createTurns({
    cfg, identity: NO_IDENTITY,
    host: {
      turnId: (a) => presenter.host.turnId(a), concluded: (a) => presenter.host.concluded(a), closeTurn: (a) => presenter.host.closeTurn(a),
      openTurn: (a, q) => presenter.host.openTurn(a, q), mergedAway: (a, q) => presenter.host.mergedAway(a, q),
    },
  });
  const sent: string[] = [];
  const spy = (n: string) => (...x: unknown[]): never => { sent.push(`${n} ${String(x[1] ?? x[0])}`); return undefined as never; };
  const presenter = createBriefPresenter({
    cfg, log: pino({ level: "silent" }), identity: NO_IDENTITY, approvalFlows,
    inject: spy("inject") as never, transportOf: (() => undefined) as never, cards: { send: spy("cards.send") } as never,
    placeholderWindowOf: () => 0, touch: noop, STILL_WORKING: "", newTurnId: (() => { let n = 0; return () => `tt${++n}`; })(),
    scheduleFlush: spy("scheduleFlush"), finalizeStream: spy("finalizeStream") as never, openStream: spy("openStream") as never,
    chatTurnUrl: () => undefined, withLinkedTag: (_a, c) => c, sendStandalone: spy("sendStandalone"), sendRaw: spy("sendRaw"),
    enqueueStandalone: spy("enqueueStandalone"), recordToolEntry: spy("recordToolEntry"), sendStandaloneNow: spy("sendStandaloneNow"),
    handleDeferredItem: spy("handleDeferredItem"), tmuxPaneAlive: async () => true, idleVerdict: () => undefined,
    turns, events, chainStandalone: noop,
  } as never);
  const seen: SessionEvent[] = [];
  if (order === "right") { events.add(turns.observer); events.add(presenter.observer); } else { events.add(presenter.observer); events.add(turns.observer); }
  events.add({ name: "spy", on: (e) => { seen.push(e); } });
  return { events, turns, presenter, seen, sent };
};
let bindings = 0;
const bind = (sessionId = `s${++bindings}`): AttachState => ({
  sessionId, jsonlPath: "", target: TARGET, tmuxPane: "", tmuxSession: "", runningCwd: "/w", pendingCwd: "", model: "", effort: "",
  tail: { stop: noop, drain: noop, livePath: () => undefined }, standalonePending: Promise.resolve(), recentToolSigs: new Map(),
});
const st = <T>(p: { stateOf: (a: AttachState) => unknown }, a: AttachState): T => p.stateOf(a) as T;
type B = { briefTurnId?: string; briefConcluded?: boolean; briefLastText?: string; openAgents?: Map<string, unknown>; lastConcludedBody?: string; lastConcludedEpoch?: number; lastConcludedAt?: number };

// ── A. turns 先于 presenter: 被印章认领的用户行, presenter 不清算 ──────────────────────────────────
/** 摆一个前台派发的账, 喂一行我们自己注入的用户行, 返回 presenter 之后账还剩几笔 (认领对了 = 1, presenter 抢先清算 = 0)。 */
const sealedLeft = (order: "right" | "wrong"): number => {
  const w = wire(order);
  const a = bind();
  w.turns.pushSeal(a, { keys: ["HELLO-SEALED"], at: Date.now(), query: "HELLO-SEALED", fresh: true });
  st<B>(w.presenter, a).openAgents = new Map([["call-1", { at: Date.now(), background: false, label: "L", turnId: "older-turn" }]]);
  w.events.emit({ kind: "item", a, item: { kind: "user_text", body: "HELLO-SEALED", ts: Date.now() } });
  return st<B>(w.presenter, a).openAgents!.size;
};
assert.equal(sealedLeft("right"), 1, "A1 印章认领的用户行不触发对话边界清算 (turns 先于 presenter)");
assert.equal(sealedLeft("wrong"), 0, "A1 对照: 订阅方次序反了, presenter 抢在认领之前清算 —— 本断言证明 A1 对次序敏感");
{
  const w = wire();
  const a = bind();
  w.turns.pushSeal(a, { keys: ["HELLO-SEALED"], at: Date.now(), query: "HELLO-SEALED", fresh: true });
  w.events.emit({ kind: "item", a, item: { kind: "user_text", body: "HELLO-SEALED", ts: Date.now() } });
  assert.equal(w.turns.queryEpoch(a), 0, "A1 认领的行不推进 query 轮次");
  // A2. 认不出的行 (人在 CLI 里敲的) —— 对话边界: 清前台派发的账, 轮次 +1
  st<B>(w.presenter, a).openAgents = new Map([["call-1", { at: Date.now(), background: false, label: "L", turnId: "older-turn" }]]);
  w.events.emit({ kind: "item", a, item: { kind: "user_text", body: "TYPED-BY-HAND", ts: Date.now(), eventId: "ev-typed" } });
  assert.equal(st<B>(w.presenter, a).openAgents!.size, 0, "A2 CLI 手敲的用户行清掉旧轮的前台派发");
  assert.equal(w.turns.queryEpoch(a), 1, "A2 query 轮次 +1");
  assert.equal(w.turns.activeEventId(a), "ev-typed", "A2 event id 取这一行自带的");
}
console.log("  ✓ A 订阅方次序: 印章认领的用户行 presenter 不再清算 (含次序反了的对照)");

// ── B. activateDispatch: 先收旧轮, 后换 event id ──────────────────────────────────────────────────
{
  const w = wire();
  const a = bind();
  recordTurnStart({ id: "old-turn", target: TARGET, sessionId: a.sessionId });
  recordTurnStart({ id: "new-turn", target: TARGET, sessionId: a.sessionId });
  const b = st<B>(w.presenter, a);
  // 旧轮已有一份终稿, 且这份「正要收口的文本」与它高度相同: 此刻 event id 还空着 → 判重复终稿, 不重新记 lastConcludedAt
  const longAgo = Date.now() - 1000;
  Object.assign(b, { briefTurnId: "old-turn", briefLastText: "SAME-CONCLUSION", lastConcludedBody: "SAME-CONCLUSION", lastConcludedEpoch: 0, lastConcludedAt: longAgo });
  const bubble = { room: "r", done: true };
  w.turns.activateDispatch(a, { eventId: "ev-new", keys: ["NEW"], at: Date.now(), query: "NEW", fresh: true, turn: { turnId: "new-turn", bubble, isSlash: false } });
  assert.equal(b.lastConcludedAt, longAgo, "B 旧轮收口时 event id 尚未换成新的 (判重复终稿, 不更新 lastConcludedAt)");
  assert.equal(w.turns.activeEventId(a), "ev-new", "B 收完旧轮之后 event id 才换");
  assert.equal(b.briefTurnId, "new-turn", "B 新轮接成活跃 turn");
  assert.equal(getDetail("old-turn")?.kind === "turn" && (getDetail("old-turn") as { closed?: boolean }).closed, true, "B 旧轮记了收口");
}
console.log("  ✓ B activateDispatch: 旧轮先收、event id 后换");

// ── C. turn-end 事件: 硬的才发, 在 closeBriefTurn 之前 ───────────────────────────────────────────────
{
  const w = wire();
  const a = bind();
  recordTurnStart({ id: "c-turn", target: TARGET, sessionId: a.sessionId });
  st<B>(w.presenter, a).briefTurnId = "c-turn";
  const openWhenSeen: Array<string | undefined> = [];
  w.events.add({ name: "probe", on: (e) => { if (e.kind === "turn-end") openWhenSeen.push(w.presenter.turnIdOf(a)); } });
  w.events.emit({ kind: "item", a, item: { kind: "turn_end" } });
  assert.deepEqual(w.seen.filter((e) => e.kind === "turn-end"), [{ kind: "turn-end", target: TARGET }], "C 硬 turn_end 发一次 turn-end");
  assert.deepEqual(openWhenSeen, ["c-turn"], "C 订阅方看到 turn-end 时 turn 还开着 (先通知、后 closeBriefTurn)");
  assert.equal(w.presenter.turnIdOf(a), undefined, "C 随后 turn 收口");
  // 没有活跃 turn: 不发 (旧行为: turn-end 只在 handleBriefItem 里、即有活跃 turn 时才报给 room)
  w.events.emit({ kind: "item", a, item: { kind: "turn_end" } });
  assert.equal(w.seen.filter((e) => e.kind === "turn-end").length, 1, "C 没有活跃 turn 不再发");
  // 软 turn_end: 不报 (软收口由计时器确认后才收轮, 那时 closeBriefTurn 不经 handleBriefItem)
  const a2 = bind();
  st<B>(w.presenter, a2).briefTurnId = "c-turn-2";
  w.events.emit({ kind: "item", a: a2, item: { kind: "turn_end", soft: true } });
  assert.equal(w.seen.filter((e) => e.kind === "turn-end").length, 1, "C 软 turn_end 不发");
  w.presenter.cancelSoftEnd(a2);
}
console.log("  ✓ C turn-end 事件: 硬才发 / 先发后收 / 无活跃 turn 不发");

// ── D. user_inject → turns.interject: 记成插话 ──────────────────────────────────────────────────────
{
  const w = wire();
  const a = bind();
  recordTurnStart({ id: "d-turn", target: TARGET, sessionId: a.sessionId });
  st<B>(w.presenter, a).briefTurnId = "d-turn";
  w.turns.pushSeal(a, { keys: ["QUEUED-WORDS"], at: Date.now(), query: "QUEUED-WORDS", fresh: false, channel: "chat:wrOther", speaker: "alice" });
  w.events.emit({ kind: "item", a, item: { kind: "user_inject", said: "QUEUED-WORDS", ts: 4242 } });
  const rec = getDetail("d-turn") as { injects?: Array<{ body: string; channel?: string; speaker?: string }> };
  assert.deepEqual(rec.injects?.map((x) => [x.body, x.channel, x.speaker]), [["QUEUED-WORDS", "chat:wrOther", "alice"]], "D 排队输入按它自己的印章记成插话");
}
console.log("  ✓ D user_inject: 经 turns 订阅方记成插话");

// ── E. 总线 ────────────────────────────────────────────────────────────────────────────────────────
{
  const events = createSessionEvents(pino({ level: "silent" }));
  const order: string[] = [];
  events.add({ name: "a", on: () => { order.push("a"); } });
  events.add({ name: "boom", on: () => { order.push("boom"); throw new Error("x"); } });
  events.add({ name: "c", on: () => { order.push("c"); } });
  events.emit({ kind: "spawned" });
  assert.deepEqual(order, ["a", "boom", "c"], "E 按注册顺序派发, 抛的那个不拦后面的");
}
console.log("  ✓ E 总线: 注册顺序 / 订阅方互不拖累");

// ── F. 状态以绑定对象为键 ───────────────────────────────────────────────────────────────────────────
{
  const w = wire();
  const a1 = bind("sid-a"); const a2 = bind("sid-b");
  w.turns.setActiveEventId(a1, "e1");
  st<B>(w.presenter, a1).briefTurnId = "p1";
  assert.equal(w.turns.activeEventId(a2), undefined, "F 另一个绑定看不到");
  assert.equal(st<B>(w.presenter, a2).briefTurnId, undefined, "F 呈现状态也互不串");
  a1.sessionId = "sid-a-rotated"; // /clear 迁移: 同一个绑定原地换 sid
  assert.equal(w.turns.activeEventId(a1), "e1", "F 原地换 sid 不丢轮归属");
  assert.equal(st<B>(w.presenter, a1).briefTurnId, "p1", "F 原地换 sid 不丢呈现状态");
}
console.log("  ✓ F 状态以绑定对象为键");

// ── G. 门面接线 (真 startMirror + 真转录文件) ───────────────────────────────────────────────────────
{
  const { startMirror } = await import("../daemon/mirror-bridge.js");
  const { loadMirrorStore } = await import("../daemon/mirror-store.js");
  const { FakeWecomClient } = await import("./support/fake-wecom-client.js");
  const { bindCliBackends } = await import("../shared/cli-backends.js");
  bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
  const logs: string[] = [];
  const log = pino({ level: "warn" }, { write: (s: string) => { logs.push(s); } });
  const bridge = startMirror({
    cfg, log, client: new FakeWecomClient().asClient(),
    transports: { of: () => undefined, byId: () => undefined, send: async () => ({ ok: true }), sendCard: async () => ({ ok: true }) } as never,
    store: loadMirrorStore(join(root, "store.json")), approvalFlows, identity: NO_IDENTITY,
  });
  const sid = "00000000-0000-4000-8000-0000000000e1";
  const file = join(root, ".claude", "projects", "-w-events", `${sid}.jsonl`);
  mkdirSync(join(root, ".claude", "projects", "-w-events"), { recursive: true });
  writeFileSync(file, "");
  assert.equal(bridge.attach({ sessionId: sid, jsonlPath: file, target: TARGET, cwd: "/w/events" }).ok, true);
  const input = { command: "CMD-EVENTS", description: "D" };
  appendFileSync(file, JSON.stringify({ type: "assistant", uuid: "a-1", isSidechain: false, timestamp: "2026-01-01T00:00:01.000Z", message: { id: "m-1", role: "assistant", model: "m", content: [{ type: "tool_use", id: "toolu-e1", name: "Bash", input }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } } }) + "\n");
  const t0 = Date.now();
  await bridge.flushBeforeCard(sid, { toolName: "Bash", toolInput: input });
  assert.equal(logs.some((l) => l.includes("flushBeforeCard wait timed out")), false, "G tool_use 的签名被 tool-sigs 订阅方记下 (flushBeforeCard 没等到超时)");
  assert.ok(Date.now() - t0 < 280, "G 签名在 poll-drain 里即时确认");
  // 钩子仍可装 (单槽 setter, 读调用那一刻的值)
  const cuts: string[] = [];
  bridge.onContextCut((t, c) => { cuts.push(`${t}:${c}`); });
  appendFileSync(file, JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "s-1", timestamp: "2026-01-01T00:00:02.000Z" }) + "\n");
  await bridge.flushBeforeCard(sid);
  assert.deepEqual(cuts, [`${TARGET}:compact`], "G onContextCut 钩子经 hooks 订阅方照常触发");
  bridge.shutdown();
}
console.log("  ✓ G 门面接线: tool-sigs 订阅方 / onContextCut 钩子");

// ── H. 门面里的订阅方注册次序 (源码钉: 装配次序是契约, 反了 presenter 会抢在 turns 认领之前清算) ──
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../daemon/mirror-bridge.ts", import.meta.url), "utf8");
  const at = (needle: string): number => { const i = src.indexOf(needle); assert.ok(i >= 0, `门面里找不到 ${needle}`); return i; };
  const order = ['name: "tool-sigs"', "events.add(turns.observer)", "events.add(presenter.observer)", 'name: "hooks"'].map(at);
  assert.deepEqual(order, [...order].sort((x, y) => x - y), "H 订阅方次序: tool-sigs → turns → presenter → hooks");
  assert.equal(src.split("events.add(").length - 1, 4, "H 门面只注册这四个订阅方");
}
console.log("  ✓ H 门面订阅方注册次序");

console.log("session-events: all ok");
process.exit(0);
