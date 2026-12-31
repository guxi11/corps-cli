// perceptron 一次性判决: 纯核 (shared/perceive-oneshot) + daemon 外壳 (daemon/perceive-oneshot)。
import assert from "node:assert/strict";
import { applyOp, type MsgRow, type RoomState } from "../src/shared/room.js";
import { awaitingVerdict } from "../src/shared/monitor-fallback.js";
import { FRESH_STREAK, isolationActive, judgePerceiveMode, parseVerdict, perceivePrompt, SETTINGS_HINT, stepStreak, type FailStreak, type PerceiveFacts } from "../src/shared/perceive-oneshot.js";
import { createLimiter } from "../src/shared/std.js";
import { CLI_BACKEND_DEFAULTS } from "../src/shared/cli-backends.js";
import { ConfigSchema } from "../src/shared/config.js";
import { resolve as resolveKnob } from "../src/shared/config-meta.js";
import { createOneShotPerceiver, type PerceiveRun } from "../src/daemon/perceive-oneshot.js";
import { H, room as mkRoom, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), M = W(uid(9)), H1 = H("u1");
const T0 = 10_000_000;

// ── parseVerdict ───────────────────────────────────────────────
assert.deepEqual(parseVerdict('{"to":["host"],"reason":"问进度"}'), { to: ["host"], reason: "问进度" });
assert.deepEqual(parseVerdict('```json\n{"to": [".fix", "fix", " doc "], "reason": "x"}\n```'), { to: ["fix", "doc"], reason: "x" }, "剥点 / 去重 / 容忍代码块");
assert.deepEqual(parseVerdict('想了想 {"a":1} 结论: {"to": [], "reason": "闲聊"}'), { to: [], reason: "闲聊" }, "取最后一个带 to 的对象");
assert.deepEqual(parseVerdict('{"to":["a"]}'), { to: ["a"], reason: "" });
assert.deepEqual(parseVerdict('{"to": ["\n.doc"], "reason": "文档"}\n'), { to: ["doc"], reason: "文档" }, "字符串里的裸换行 (实测)");
assert.equal(parseVerdict("交给 host"), undefined);
assert.equal(parseVerdict('{"to":"host"}'), undefined, "to 必须是数组");
assert.equal(parseVerdict('{"to":[1]}'), undefined);

// ── perceivePrompt ─────────────────────────────────────────────
{
  const f: PerceiveFacts = {
    room: "chat:wrG", label: "dev 群", notice: "周五发版", note: "- .fix 管 bug",
    candidates: [{ name: ".lead", description: "群管家", host: true }, { name: ".fix", description: "", host: false }],
    recent: [{ id: "g.1", author: "z", text: "早" }],
    target: { id: "g.2", author: "z", text: "登录挂了" },
  };
  const p = perceivePrompt(f);
  for (const x of ["dev 群", "周五发版", "- .fix 管 bug", "host · .lead: 群管家", ".fix: (未写职责)", "[g.1] z: 早", "[g.2] z: 登录挂了", "\"to\""])
    assert.ok(p.includes(x), "prompt 缺: " + x);
  assert.ok(!perceivePrompt({ ...f, note: "", notice: "" }).includes("## 群笔记"), "没有笔记不出空节");
}

// ── 外壳 ──────────────────────────────────────────────────────
const withMonitor = (): RoomState => {
  const s = mkRoom("chat:wrG", [A]);
  applyOp(s, { op: "join", at: 2_000, room: s.id, who: M, ord: s.nextOrd, via: "invite", by: A, role: "monitor" });
  return s;
};
const human = (s: RoomState, text = "登录挂了", at = T0): MsgRow => say(s, { author: H1, kind: "say", text, origin: "inbound" }, { now: at });
const facts = (s: RoomState, row: MsgRow): PerceiveFacts => ({ room: s.id, label: "", notice: "", note: "", candidates: [], recent: [], target: { id: row.id, author: "z", text: row.text } });

type Rec = { activated: { re: string; refs: readonly string[]; why: string }[]; host: { re: string; why: string }[]; runs: PerceiveRun[] };
const shell = (s: RoomState, gen: (p: string) => Promise<string>, act: (refs: readonly string[]) => { ok: true } | { ok: false; reason: string } = () => ({ ok: true })) => {
  const rec: Rec = { activated: [], host: [], runs: [] };
  const run = createOneShotPerceiver({
    now: () => T0 + 1_000,
    stateOf: (id) => (id === s.id ? s : undefined),
    factsOf: facts,
    generate: gen,
    activate: (_room, re, refs, why) => { rec.activated.push({ re, refs, why }); return act(refs); },
    handToHost: (_room, row, why) => { rec.host.push({ re: row.id, why }); return true; },
    record: (r) => { rec.runs.push(r); },
  });
  return { run: (rows: MsgRow[]) => run(new Map([[s.id, rows]])), rec };
};

await (async () => {
  // 正常判决
  const s = withMonitor();
  const row = human(s);
  assert.equal(awaitingVerdict(s, T0 + 1_000)?.id, row.id, "fixture: 人话交给了 perceptron");
  const { run, rec } = shell(s, async () => '{"to":["host"],"reason":"bug 报告"}');
  assert.equal(await run([row]), "ok");
  assert.deepEqual(rec.activated, [{ re: row.id, refs: ["host"], why: "bug 报告" }]);
  assert.equal(rec.host.length, 0);
  assert.equal(rec.runs.length, 1, "判决留档");
  assert.deepEqual({ ...rec.runs[0]!, input: "" }, { room: s.id, re: row.id, input: "", output: '{"to":["host"],"reason":"bug 报告"}', outcome: "verdict", ms: 0 });
  assert.ok(rec.runs[0]!.input.includes("登录挂了"), "留档的是实际喂给模型的 prompt");
})();

await (async () => {
  // 调用失败 → 交 host
  const s = withMonitor();
  const row = human(s);
  const { run, rec } = shell(s, async () => { throw new Error("exit 1 (timeout)"); });
  assert.equal(await run([row]), "ok", "失败也推游标 (重试归 monitor-fallback)");
  assert.equal(rec.host.length, 1);
  assert.match(rec.host[0]!.why, /一次性判决失败/);
  assert.equal(rec.runs[0]!.outcome, "host");
  assert.equal(rec.runs[0]!.output, undefined, "调用失败没有模型原文");
  assert.match(rec.runs[0]!.why ?? "", /一次性判决失败/);
})();

await (async () => {
  // 解析不出 / 判决被拒 → 交 host
  for (const [gen, act, re] of [
    [async () => "我觉得该 .fix 回", undefined, /解析不出/],
    [async () => '{"to":["nobody"]}', () => ({ ok: false as const, reason: "不是本 room 成员" }), /判决被拒/],
  ] as const) {
    const s = withMonitor();
    const row = human(s);
    const { run, rec } = shell(s, gen, act);
    await run([row]);
    assert.equal(rec.host.length, 1);
    assert.match(rec.host[0]!.why, re);
  }
})();

await (async () => {
  // 判的过程中来了更新的人话: 旧那句不再代判 host (新的有自己的唤醒)
  const s = withMonitor();
  const row = human(s);
  const { run, rec } = shell(s, async () => { human(s, "算了", T0 + 500); throw new Error("boom"); });
  await run([row]);
  assert.equal(rec.host.length, 0);
  assert.equal(rec.runs[0]!.outcome, "skipped", "被取代的那句也留档 (结局 skipped)");
})();

await (async () => {
  // 没有待判的人话 (例如 recheck 唤醒时已判过): 不调模型
  const s = withMonitor();
  let called = 0;
  const { run } = shell(s, async () => { called++; return "{}"; });
  assert.equal(await run([]), "ok");
  assert.equal(called, 0);
})();

// ── 判法: 后端支持 / 不支持 / 显式配置错位 ─────────────────────
{
  const has = (name: keyof typeof CLI_BACKEND_DEFAULTS) => ({ name, hasOneShot: !!CLI_BACKEND_DEFAULTS[name].oneShotArgs });
  assert.equal(has("claude").hasOneShot, true, "fixture: claude 有 -p");
  assert.equal(has("codex").hasOneShot, false, "fixture: codex 没有 -p");
  assert.deepEqual(judgePerceiveMode("auto", has("claude")), { mode: "oneshot" }, "支持的后端 auto → oneshot");
  assert.deepEqual(judgePerceiveMode("auto", has("codex")), { mode: "pane" }, "不支持的后端 auto → pane, 不告警 (缺省不是用户的错)");
  assert.equal(judgePerceiveMode("oneshot", has("claude")).warn, undefined);
  const bad = judgePerceiveMode("oneshot", has("codex"));
  assert.equal(bad.mode, "pane", "显式 oneshot + 不支持 → 回 pane, 不让每条人话都转 host");
  assert.match(bad.warn ?? "", /codex.*没有一次性/);
  assert.deepEqual(judgePerceiveMode("pane", has("claude")), { mode: "pane" }, "显式 pane 恒 pane");
  assert.equal(ConfigSchema.parse({ bot: { botId: "b", secret: "s" } }).wrc.channel.monitor.mode, "auto", "缺省 auto");
}

// ── 配置: 新键走 schema, 热生效, 可经 config 工具读写 ───────────
{
  const m = ConfigSchema.parse({ bot: { botId: "b", secret: "s" } }).wrc.channel.monitor;
  assert.equal(m.maxConcurrent, 2);
  assert.equal(m.isolateSettings, true);
  for (const k of ["mode", "recent", "timeoutSec", "maxConcurrent", "isolateSettings"]) {
    const r = resolveKnob(ConfigSchema, ["wrc", "channel", "monitor", k]);
    assert.ok(r && r.gate !== "hidden", k + " 可读写");
    assert.equal(r!.apply, "hot", k + " 热生效");
  }
  assert.equal(resolveKnob(ConfigSchema, ["wrc", "channel", "monitor", "maxConcurrent"])!.gate, "card", "撤闸 (0 = 不限) 要人点卡");
  assert.equal(ConfigSchema.safeParse({ bot: { botId: "b", secret: "s" }, wrc: { channel: { monitor: { maxConcurrent: 0 } } } }).success, true, "0 = 不限合法");
  assert.equal(ConfigSchema.safeParse({ bot: { botId: "b", secret: "s" }, wrc: { channel: { monitor: { maxConcurrent: -1 } } } }).success, false);
}

// ── 全局并发闸 ─────────────────────────────────────────────────
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

await (async () => {
  // 上限生效 + 排队保序 + 不丢
  const lim = createLimiter(() => 2);
  const order: string[] = [], gates = ["a", "b", "c", "d"].map((k) => [k, gate()] as const);
  let running = 0, peak = 0;
  const jobs = gates.map(([k, g]) => lim.run(async () => { order.push(k); peak = Math.max(peak, ++running); await g.p; running--; return k; }));
  await tick();
  assert.deepEqual(order, ["a", "b"], "只放前两个");
  assert.deepEqual(lim.stats(), { active: 2, queued: 2 });
  gates[0]![1].open(); await tick();
  assert.deepEqual(order, ["a", "b", "c"], "a 让出名额 → 队首 c 先上, 不插队");
  gates[2]![1].open(); await tick();
  assert.deepEqual(order, ["a", "b", "c", "d"]);
  gates[1]![1].open(); gates[3]![1].open();
  assert.deepEqual(await Promise.all(jobs), ["a", "b", "c", "d"], "全部跑完, 无一丢失");
  assert.equal(peak, 2);
  assert.deepEqual(lim.stats(), { active: 0, queued: 0 });
})();

await (async () => {
  // 子进程异常退出 (抛错) 也释放名额, 排队的不被饿死
  const lim = createLimiter(() => 1);
  const bad = lim.run(async () => { await tick(); throw new Error("child crashed"); });
  const next = lim.run(async () => "ok");
  await assert.rejects(bad, /child crashed/);
  assert.equal(await next, "ok");
  assert.deepEqual(lim.stats(), { active: 0, queued: 0 });
})();

await (async () => {
  // 热配置: 上限现读 (调高后下一次让位就多放); 0 = 不限
  let max = 1;
  const lim = createLimiter(() => max);
  const gs = [gate(), gate(), gate()];
  let started = 0;
  const jobs = gs.map((g) => lim.run(async () => { started++; await g.p; }));
  await tick(); assert.equal(started, 1);
  max = 0;
  gs[0]!.open(); await tick();
  assert.equal(started, 3, "改成 0 后排队的一并放行");
  gs[1]!.open(); gs[2]!.open(); await Promise.all(jobs);
})();

// ── 外壳 + 闸: 排队期间已被判过的不白起子进程 ───────────────────
await (async () => {
  const s = withMonitor();
  const row = human(s);
  const lim = createLimiter(() => 1);
  const hold = gate();
  const blocker = lim.run(() => hold.p);            // 占着唯一名额
  let called = 0;
  const rec: Rec = { activated: [], host: [] };
  const run = createOneShotPerceiver({
    now: () => T0 + 1_000, stateOf: (id) => (id === s.id ? s : undefined), factsOf: facts, slot: lim.run,
    generate: async () => { called++; return '{"to":["host"],"reason":"x"}'; },
    activate: (_r, re, refs, why) => { rec.activated.push({ re, refs, why }); return { ok: true }; },
    handToHost: (_r, r, why) => { rec.host.push({ re: r.id, why }); return true; },
  });
  const p = run(new Map([[s.id, [row]]]));
  await tick();
  assert.equal(called, 0, "排队中还没起");
  human(s, "算了", T0 + 500);                          // 排队期间来了更新的人话 → 旧那句被取代
  hold.open(); await blocker;
  assert.equal(await p, "ok");
  assert.equal(called, 0, "被取代的不再调模型");
  assert.equal(rec.host.length + rec.activated.length, 0);
})();

// ── 设置隔离: 连续失败告警 ─────────────────────────────────────
{
  assert.equal(isolationActive("claude", true), true);
  assert.equal(isolationActive("claude", false), false, "开关关了不生效");
  assert.equal(isolationActive("codex", true), false, "非 claude 后端不生效");
  assert.equal(isolationActive("claude-internal", true), false, "claude-internal 未验, 不加旗标也不带提示");
  assert.ok(/isolateSettings 开着/.test(SETTINGS_HINT) && /apiKeyHelper/.test(SETTINGS_HINT) && /~\/\.claude\/settings\.json/.test(SETTINGS_HINT) && /请关掉/.test(SETTINGS_HINT));

  // 纯状态机: 序列 → 哪几步告警
  const run = (seq: boolean[], armed = true): number[] => {
    let st: FailStreak = FRESH_STREAK;
    return seq.flatMap((ok, i) => { const r = stepStreak(st, ok, armed); st = r.next; return r.warn ? [i + 1] : []; });
  };
  assert.deepEqual(run([false, false, false]), [3], "连续 3 次失败告警一次");
  assert.deepEqual(run([false, false, false, false, false]), [3], "第 4、5 次不重复");
  assert.deepEqual(run([false, false, true, false, false]), [], "中间成功一次清零, 不够 3 次");
  assert.deepEqual(run([false, false, false, true, false, false, false]), [3, 7], "成功清零后再连续失败, 重新告警");
  assert.deepEqual(run([false, false, false, false], false), [], "隔离没生效 (armed=false) 不告警");
  // armed=false 期间不标记「已告」: 之后开了隔离、失败仍在继续, 下一次失败就告
  { let st: FailStreak = FRESH_STREAK; for (let i = 0; i < 3; i++) st = stepStreak(st, false, false).next;
    assert.equal(stepStreak(st, false, true).warn, true, "先没武装、后武装: 失败仍连续就告"); }
}

await (async () => {
  // 外壳: 连续失败 → 告警一次 (带提示); 每次失败日志带提示; 成功清零再失败重新告警
  const warns: { o: Record<string, unknown>; m: string }[] = [];
  const log = { warn: (o: Record<string, unknown>, m: string) => warns.push({ o, m }), info: () => undefined } as unknown as import("pino").Logger;
  let cur = withMonitor();
  let outcome: "fail" | "ok" | "unparse" = "fail";
  let hint = SETTINGS_HINT;
  const run = createOneShotPerceiver({
    now: () => T0 + 1_000, log, stateOf: () => cur, factsOf: facts, settingsHint: () => hint,
    generate: async () => { if (outcome === "fail") throw new Error("exit 1"); return outcome === "ok" ? '{"to":["host"],"reason":"x"}' : "胡话"; },
    activate: () => ({ ok: true }), handToHost: () => true,
  });
  const once = async (): Promise<void> => { cur = withMonitor(); await run(new Map([[cur.id, [human(cur)]]])); };
  const streakWarns = (): number => warns.filter((w) => /连续失败/.test(w.m)).length;
  const perFail = (): { m: string }[] => warns.filter((w) => /转 host/.test(w.m));

  await once(); await once();
  assert.equal(streakWarns(), 0, "2 次不告警");
  await once();
  assert.equal(streakWarns(), 1, "第 3 次告警一次");
  assert.match(warns.find((w) => /连续失败/.test(w.m))!.m, /isolateSettings 开着.*apiKeyHelper.*请关掉/);
  await once();
  assert.equal(streakWarns(), 1, "第 4 次不重复");
  assert.ok(perFail().length === 4 && perFail().every((w) => w.m.includes("isolateSettings 开着")), "每次失败的 warn 都带提示");

  outcome = "ok"; await once();                         // 成功一次清零并重新武装
  outcome = "unparse";                                   // 解析不出也算失败
  await once(); await once(); await once();
  assert.equal(streakWarns(), 2, "成功清零后再连续 3 次失败, 重新告警");

  // 隔离没生效 (关 / 非 claude): 提示为空 → 不带提示、不做连续失败告警
  warns.length = 0; hint = ""; outcome = "fail";
  for (let i = 0; i < 4; i++) await once();
  assert.equal(streakWarns(), 0, "隔离没生效不告警");
  assert.ok(perFail().length === 4 && perFail().every((w) => !/isolateSettings/.test(w.m)), "失败日志不带提示");
})();

console.log("perceive-oneshot: ok");
