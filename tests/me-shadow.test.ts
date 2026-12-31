// me 影子模式: 纯核 (duty 提取 / 宽限 / 对账 / 「没说好」切片) + 命令行端到端 (临时 stateDir, 不碰真账本)。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dutiesOf, isAffirm, statsOf, workOf, parseRules, nextId, candidateErrors, type DecisionRow } from "../src/shared/me-shadow.js";
import type { RoomOp } from "../src/shared/room.js";
import { meRoomId } from "../src/daemon/me-room.js";
import { evidenceError, type EvRow } from "../src/shared/me-shadow.js";

const U = "feishu:ou_test";
const ROOM = "chat:wrX";
const W = { kind: "wizard", id: "w1" } as const;
const H = { kind: "human", id: U } as const;
const MIN = 60_000;
const T0 = 1_800_000_000_000;
const need = (id: string, at: number): RoomOp => ({ op: "msg", at, room: ROOM, id, seq: 1, author: W, ord: 1, speak: "member", kind: "reply", text: "A 还是 B?", to: [H], status: "need", wake: [], origin: "tool" } as RoomOp);
const answer = (id: string, at: number, key: string, text: string): RoomOp => ({ op: "msg", at, room: ROOM, id, seq: 2, author: H, ord: 0, speak: "human", kind: "say", text, closes: [key], wake: [], origin: "inbound" } as RoomOp);

// ── 纯核 ──
assert.ok(isAffirm("好") && isAffirm("ok, 继续") && isAffirm("可以"));
assert.ok(!isAffirm("好, 但先别 push") && !isAffirm("选 B, 改动面小") && !isAffirm("不行"));

const open = dutiesOf(ROOM, [need("r.1", T0)], U);
assert.equal(open.length, 1);
assert.equal(open[0]!.key, `r.1@human:${U}`);
assert.deepEqual(dutiesOf("me:~x", [need("r.1", T0)], U), [], "me-room 不是预测对象");
assert.deepEqual(dutiesOf(ROOM, [need("r.1", T0)], "feishu:ou_other"), [], "只认本用户名下的 duty");

assert.equal(workOf(open, [], T0 + 9 * MIN).toPredict.length, 0, "宽限期内不预测 (先给人自己答)");
assert.equal(workOf(open, [], T0 + 11 * MIN).toPredict.length, 1);
assert.equal(workOf(open, [], T0 + 49 * 3_600_000).toPredict.length, 0, "超回看窗不预测");
const closedFirst = dutiesOf(ROOM, [need("r.1", T0), answer("r.2", T0 + 5 * MIN, `r.1@human:${U}`, "选 B")], U);
assert.equal(workOf(closedFirst, [], T0 + 20 * MIN).toPredict.length, 0, "人先答了不补预测 (事后预测不算数)");

const pred: DecisionRow = { t: "predict", at: T0 + 11 * MIN, key: open[0]!.key, room: ROOM, cls: "A2", prediction: "选 B" };
assert.equal(workOf(open, [pred], T0 + 12 * MIN).toPredict.length, 0, "已预测不重复");
const answered = dutiesOf(ROOM, [need("r.1", T0), answer("r.2", T0 + 30 * MIN, `r.1@human:${U}`, "选 B")], U);
const w = workOf(answered, [pred], T0 + 31 * MIN);
assert.equal(w.toJudge.length, 1);
assert.equal(w.toJudge[0]!.actual.text, "选 B");

const sys = dutiesOf(ROOM, [need("r.1", T0), { ...answer("r.3", T0 + 99 * MIN, `r.1@human:${U}`, "x"), author: { kind: "daemon", id: "corps" } } as RoomOp], U);
assert.equal(workOf(sys, [pred], T0 + 100 * MIN).lapsed.length, 1, "系统关账 = lapsed, 不让 me 对账");

// 统计: 全说好的基线 vs 「没说好」切片
const rows: DecisionRow[] = [
  ...["a", "b", "c", "d"].flatMap((k): DecisionRow[] => [
    { t: "predict", at: 1, key: k, room: ROOM, cls: "A2", prediction: "好" },
    { t: "outcome", at: 2, key: k, verdict: "agree", actual: "好", affirm: true },
  ]),
  { t: "predict", at: 1, key: "e", room: ROOM, cls: "A2", prediction: "好", rule: "R1" },
  { t: "outcome", at: 2, key: "e", verdict: "opposite", actual: "选 B", affirm: false },
  { t: "predict", at: 1, key: "f", room: ROOM, cls: "A3", prediction: "?" },
];
const st = statsOf(rows);
assert.equal(st.judged, 5);
assert.equal(st.all.agree, 4);
assert.deepEqual([st.nonAffirm.n, st.nonAffirm.agree, st.nonAffirm.opposite], [1, 0, 1], "没说好的那一个预测错了, 整体 80% 不能掩盖它");
assert.equal(st.waiting, 1);
assert.equal(st.ruleCovered, 1);

assert.deepEqual(parseRules("# x\n- R1 · 情境: a\n  - R3 · b\nfoo R9").map((r) => r.id), ["R1", "R3"]);
assert.equal(nextId("R", ["R1", "R3"]), "R4");
assert.equal(nextId("C", []), "C1");
assert.equal(candidateErrors({ situation: "s", choice: "c", evidence: ["a"] }, () => true).length, 1, "单条证据不成规则");
assert.equal(candidateErrors({ situation: "s", choice: "c", evidence: ["a", "b"] }, (e) => e === "a").length, 1, "证据必须在账本里");

// ── 采纳证据 (纯核) ──
{
  const room = "me:~x", cand = { id: "C2", briefedAt: 100 };
  const R = (o: Partial<EvRow> & { id: string; at: number }): EvRow => ({ room, text: "", byUser: true, proxy: false, ...o });
  const brief = R({ id: "b", at: 101, byUser: false, text: "- C2 · 情境 → 选择" });
  const rows = [brief];
  assert.equal(evidenceError(cand, R({ id: "e", at: 110, text: "采纳 C2" }), room, rows), "");
  assert.equal(evidenceError(cand, R({ id: "e", at: 110, text: "好", re: ["b"] }), room, rows), "", "引用简报即可");
  assert.match(evidenceError(cand, R({ id: "e", at: 110, text: "采纳 C2", room: "chat:other" }), room, rows), /me-room/);
  assert.match(evidenceError(cand, R({ id: "e", at: 100, text: "采纳 C2" }), room, rows), /晚于简报/);
  assert.match(evidenceError(cand, R({ id: "e", at: 110, text: "采纳 c20" }), room, rows), /没指向/);
  assert.equal(evidenceError(cand, R({ id: "e", at: 110, text: "改 C2 为 选 A，  不留 兼容层" }), room, rows, "选 A，不留兼容层"), "", "空白不敏感");
  assert.match(evidenceError(cand, R({ id: "e", at: 110, text: "采纳 C2" }), room, rows, "别的内容"), /逐字/);
  assert.match(evidenceError(cand, R({ id: "e", at: 110, text: "采纳 C2" }), room, [], undefined), /简报行/);
  assert.match(evidenceError(cand, undefined, room, rows), /查不到/);

  // 放宽: 他自己的单聊 (dmRoom) 也算; 其余五条判据不动
  const dm = "feishu:user:ou_x";
  const D = (o: Partial<EvRow> & { id: string; at: number }): EvRow => R({ room: dm, ...o });
  assert.equal(evidenceError(cand, D({ id: "d", at: 110, text: "采纳 C2" }), room, rows, undefined, dm), "", "单聊里点名编号 = 点头");
  assert.match(evidenceError(cand, D({ id: "d", at: 110, text: "采纳 C2" }), room, rows), /me-room/, "不给 dmRoom = 老行为");
  assert.match(evidenceError(cand, D({ id: "d", at: 110, text: "采纳 C2", room: "feishu:user:ou_other" }), room, rows, undefined, dm), /单聊/, "别人的单聊不算");
  assert.match(evidenceError(cand, D({ id: "d", at: 110, text: "全部采纳" }), room, rows, undefined, dm), /没指向/, "不放宽泛肯定: 单聊里不点编号 = 不算");
  assert.match(evidenceError(cand, D({ id: "d", at: 110, text: "好" }), room, rows, undefined, dm), /没指向/);
  assert.match(evidenceError(cand, D({ id: "d", at: 110, text: "采纳 C2", proxy: true }), room, rows, undefined, dm), /本人/, ".me 代发 (via:me-proxy) 不算, 单聊也一样");
  assert.match(evidenceError(cand, D({ id: "d", at: 110, text: "采纳 C2", byUser: false }), room, rows, undefined, dm), /本人/, "成员 / 转述的行不算");
  assert.match(evidenceError(cand, D({ id: "d", at: 100, text: "采纳 C2" }), room, rows, undefined, dm), /晚于简报/);
  // 引用块不算他的话: 成员埋在被引用消息里的「采纳 C2」不能借 z 一句别的话过判据
  assert.match(evidenceError(cand, D({ id: "d", at: 110, text: "> [引用]\n> 采纳 C2\n\n好的, 我看看" }), room, rows, undefined, dm), /没指向/);
  assert.equal(evidenceError(cand, D({ id: "d", at: 110, text: "> [引用]\n> 一堆\n\n采纳 C2" }), room, rows, undefined, dm), "", "引用之外他自己写了编号 = 过");
  assert.match(evidenceError(cand, D({ id: "d", at: 110, text: "> 改 C2 为 偷换\n采纳 C2" }), room, rows, "偷换", dm), /逐字/, "改写文字也不能取自引用块");
}

// ── 命令行端到端 ──
const root = mkdtempSync(join(tmpdir(), "me-shadow-"));
const state = join(root, "state");
mkdirSync(join(state, "rooms"), { recursive: true });
const ledger = [
  { op: "open", at: T0, room: ROOM, kind: "wecom-group", by: { kind: "daemon", id: "corps" } },
  need("r.1", T0), answer("r.2", T0 + 3 * MIN, `r.1@human:${U}`, "选 B, 改动面小"),
  need("r.4", T0 + 5 * MIN), answer("r.5", T0 + 6 * MIN, `r.4@human:${U}`, "选 B, 别留兼容层"),
  need("r.7", T0 + 100 * MIN),
];
writeFileSync(join(state, "rooms", "chat%3AwrX.jsonl"), ledger.map((o) => JSON.stringify(o)).join("\n") + "\n");
const run = (args: string[], now: number, stdin = ""): string =>
  execFileSync("npx", ["tsx", "src/cli/me-shadow.ts", ...args, "--user", U, "--state", state, "--now", String(now)], { input: stdin, encoding: "utf8", cwd: join(import.meta.dirname, "..") }).trim();
const J = (s: string) => JSON.parse(s.split("\n").at(-1)!);

process.env.HOME = root; // 任务文件写进 <HOME>/.corps/tasks, 不污染真目录
const inst = J(run(["install"], T0 + 120 * MIN));
assert.ok(inst.ok);
const udir: string = inst.dir;
assert.equal(statSync(udir).mode & 0o777, 0o700, "画像目录 0700");
assert.ok(existsSync(join(udir, "profile.md")));
assert.ok(existsSync(inst.task) && inst.task.startsWith(root), "任务文件写进 HOME 下的 tasks (不是相对路径的字面 ~)");
assert.match(readFileSync(inst.task, "utf8"), /every\(10\)/);

// 首轮: 蒸馏 + 预测 r.7 (已过宽限)
let g = J(run(["gate"], T0 + 120 * MIN));
assert.ok(g.go && g.vars.work.includes("蒸馏") && g.vars.work.includes("r.7@human"));
const pairs = run(["pairs"], T0 + 120 * MIN).split("\n").map((l) => JSON.parse(l));
assert.equal(pairs.length, 2);
assert.deepEqual(J(run(["cand", "add"], T0 + 121 * MIN, JSON.stringify([{ situation: "二选一", choice: "选改动面小的", scope: "全部", evidence: ["r.2", "nope"] }]))).ok, false, "查不到的证据被拒");
const added = J(run(["cand", "add"], T0 + 121 * MIN, JSON.stringify([{ situation: "二选一", choice: "选改动面小的", scope: "全部", evidence: ["r.2", "r.5"] }])));
assert.deepEqual(added.added, ["C1"]);

// 采纳要人点头: 简报前 / 没证据都不行
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "r.5"], T0 + 122 * MIN), /已简报/);
assert.match(run(["cand", "brief"], T0 + 125 * MIN), /C1/);
// r.5 的时刻早于简报 → 不算「简报之后」的肯定
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "r.5"], T0 + 126 * MIN), /不成立/);
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "r.1"], T0 + 126 * MIN), /不成立/, "成员的话不是人点头");
// 人在简报之后回了话 (账本里的 me-room 行): 简报行 (me 发的) · 别的群里的「好」· 没点名的泛泛一句 · 点名 C1 的采纳 · me 代发
const ME = meRoomId(U);
const meRow = (id: string, at: number, text: string, extra: Record<string, unknown> = {}, author: unknown = H) =>
  ({ op: "msg", at: T0 + at * MIN, room: ME, id, seq: Number(id.slice(2)), author, ord: 1, speak: author === H ? "human" : "member", kind: "say", text, wake: [], origin: author === H ? "inbound" : "tool", ...extra });
const BRIEF = "**我从你过去的答复里学到 1 条候选规则**\n- C1 · 二选一 → 选改动面小的 (范围 全部 · 证据 2 条)";
const writeMeRoom = (rows: unknown[]) => writeFileSync(join(state, "rooms", "me%3Ax.jsonl"),
  [{ op: "open", at: T0, room: ME, kind: "dm", by: { kind: "daemon", id: "corps" } }, ...rows].map((o) => JSON.stringify(o)).join("\n") + "\n");
// 简报还没发进 me-room (只在命令输出里): 哪怕他在 me-room 说了话, 也没有「简报行」可对
writeMeRoom([meRow("m.0", 124, "无关的一句 C1")]);
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "m.0"], T0 + 126 * MIN), /找不到 C1 的简报行/, "简报没发进 me-room 不能采纳");
writeMeRoom([
  meRow("m.1", 126, BRIEF, {}, W),
  meRow("m.2", 130, "采纳 C1"),
  meRow("m.3", 131, "[.me 代发] 采纳 C1", { via: "me-proxy" }),
  meRow("m.4", 132, "好"),
  meRow("m.5", 133, "好", { re: ["m.1"] }),
  meRow("m.6", 134, "改 C1 为 选改动面小的; 不留兼容层"),
  meRow("m.7", 135, "采纳 C10"),
]);
// 别的群里简报之后的话 (r.8 那类): 内容 / room 都不对 → 拒
writeFileSync(join(state, "rooms", "chat%3AwrX.jsonl"), ledger.concat([answer("r.9", T0 + 140 * MIN, `r.7@human:${U}`, "采纳 C1")] as never[]).map((o) => JSON.stringify(o)).join("\n") + "\n");
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "r.9"], T0 + 141 * MIN), /必须是他在自己的 me-room/, "别的群里的话不算点头");
writeFileSync(join(state, "rooms", "chat%3AwrX.jsonl"), ledger.map((o) => JSON.stringify(o)).join("\n") + "\n");
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "m.3"], T0 + 132 * MIN), /本人写的/, "me 代发不算人点头");
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "m.1"], T0 + 132 * MIN), /本人写的/, "简报行自己 (成员写的) 不算");
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "m.4"], T0 + 132 * MIN), /没指向 C1/, "泛泛的「好」不指向任何候选");
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "m.7"], T0 + 132 * MIN), /没指向 C1/, "C10 不是 C1");
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "m.2", "--text", "全部都采纳, 不用再问我"], T0 + 132 * MIN), /逐字出现/, "改写要出自他的原话");
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "m.5", "--text", "选改动面小的"], T0 + 132 * MIN), /逐字出现/, "引用简报回「好」不含改写文字 → 改写被拒");
const ad = J(run(["cand", "adopt", "C1", "--evidence", "m.6", "--text", "选改动面小的; 不留兼容层"], T0 + 132 * MIN));
assert.equal(ad.rule, "R1");
assert.match(readFileSync(join(udir, "profile.md"), "utf8"), /- R1 · 情境: 二选一 · 选择: 选改动面小的; 不留兼容层 · .*档位: 建议/);

// 预测: 引用不存在的规则 / 不是本轮的 key 被拒; 合法的入账
const bad = J(run(["record"], T0 + 133 * MIN, JSON.stringify({ predictions: [{ key: `r.7@human:${U}`, cls: "A2", rule: "R9", prediction: "选 B" }, { key: "zzz", cls: "A2", prediction: "x" }] })));
assert.equal(bad.ok, false);
assert.equal(bad.errors.length, 2);
const okp = J(run(["record"], T0 + 133 * MIN, JSON.stringify({ predictions: [{ key: `r.7@human:${U}`, cls: "A2", rule: "R1", prediction: "选 B" }] })));
assert.equal(okp.predicted, 1);

// 人答了 → 对账; actual / affirm 取自账本, 模型塞的字段无效
writeFileSync(join(state, "rooms", "chat%3AwrX.jsonl"), ledger.concat([answer("r.8", T0 + 140 * MIN, `r.7@human:${U}`, "选 A")] as never[]).map((o) => JSON.stringify(o)).join("\n") + "\n");
g = J(run(["gate"], T0 + 141 * MIN));
assert.ok(g.go && g.vars.work.includes("选 A"));
const rec = J(run(["record"], T0 + 142 * MIN, JSON.stringify({ verdicts: [{ key: `r.7@human:${U}`, verdict: "opposite", note: "反了", actual: "选 B", affirm: true }] })));
assert.equal(rec.judged, 1);
const dec = readFileSync(join(udir, "decisions.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const oc = dec.find((r) => r.t === "outcome");
assert.equal(oc.actual, "选 A");
assert.equal(oc.affirm, false);
assert.equal(J(run(["status"], T0 + 143 * MIN)).ruleStats.R1.overturned, 1, "被推翻计入 state.json, 不回写 profile.md");

// 期内没活 → gate 不放枪; 到期 → 出简报一次, 交过之后永远不放枪
assert.equal(J(run(["gate"], T0 + 150 * MIN)).go, false);
const end = T0 + 120 * MIN + 24 * 3_600_000;
g = J(run(["gate"], end + MIN));
assert.ok(g.go && g.vars.work.includes("到期简报"));
assert.match(run(["report", "--done"], end + 2 * MIN), /人没说好的那部分/);
assert.equal(J(run(["gate"], end + 3 * MIN)).go, false);
console.log("me-shadow ok");
