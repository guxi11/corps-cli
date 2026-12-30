// me 影子模式: 纯核 (duty 提取 / 宽限 / 对账 / 「没说好」切片) + 命令行端到端 (临时 stateDir, 不碰真账本)。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dutiesOf, isAffirm, statsOf, workOf, parseRules, nextId, candidateErrors, type DecisionRow } from "../src/shared/me-shadow.js";
import type { RoomOp } from "../src/shared/room.js";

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
// 人在简报之后回了话
writeFileSync(join(state, "rooms", "me%3Ax.jsonl"), [
  { op: "open", at: T0, room: "me:~x", kind: "dm", by: { kind: "daemon", id: "corps" } },
  { op: "msg", at: T0 + 130 * MIN, room: "me:~x", id: "m.1", seq: 1, author: H, ord: 1, speak: "human", kind: "say", text: "采纳 C1", wake: [], origin: "inbound" },
  { op: "msg", at: T0 + 131 * MIN, room: "me:~x", id: "m.2", seq: 2, author: H, ord: 1, speak: "human", kind: "say", text: "[.me 代发] 采纳", via: "me-proxy", wake: [], origin: "inbound" },
].map((o) => JSON.stringify(o)).join("\n") + "\n");
assert.throws(() => run(["cand", "adopt", "C1", "--evidence", "m.2"], T0 + 132 * MIN), /不成立/, "me 代发不算人点头");
const ad = J(run(["cand", "adopt", "C1", "--evidence", "m.1", "--text", "选改动面小的; 不留兼容层"], T0 + 132 * MIN));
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
