// perceptron 一次性判决: 纯核 (shared/perceive-oneshot) + daemon 外壳 (daemon/perceive-oneshot)。
import assert from "node:assert/strict";
import { applyOp, type MsgRow, type RoomState } from "../src/shared/room.js";
import { awaitingVerdict } from "../src/shared/monitor-fallback.js";
import { parseVerdict, perceivePrompt, type PerceiveFacts } from "../src/shared/perceive-oneshot.js";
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

console.log("perceive-oneshot: ok");
