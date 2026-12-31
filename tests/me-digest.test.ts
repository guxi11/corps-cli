// me 每日摘要 (设计 §4.3) + 候选写入幂等 (cand add 重跑不叠复本; brief 追加的 briefed 快照不是重复)。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_SURFACE_MAX, answersOf, digestDue, digestFacts, digestText, freshAnswers, confirmAskOf, confirmText, CONFIRM_HEAD, type Candidate, type EvRow } from "../src/shared/me-shadow.js";
import { meRoomId } from "../src/daemon/me-room.js";
import type { RoomOp } from "../src/shared/room.js";

const U = "feishu:ou_test";
const ME_UID = "wme1";
const ROOM = "chat:wrX";
const H = { kind: "human", id: U } as const;
const W = { kind: "wizard", id: "w1" } as const;
const ME = { kind: "wizard", id: ME_UID } as const;
const HOUR = 3_600_000;
const NOW = new Date(2027, 0, 15, 22, 0).getTime(); // 本地 22:00, 过了 21 点
const msg = (id: string, at: number, extra: Record<string, unknown>): RoomOp =>
  ({ op: "msg", at, room: ROOM, id, seq: 1, author: W, ord: 1, speak: "member", kind: "say", text: "x", wake: [], origin: "tool", ...extra } as RoomOp);

// ── 到期判定: 21 点前不到期; 今天交过不再到期; 隔天又到期 ──
assert.equal(digestDue({}, new Date(2027, 0, 15, 20, 59).getTime()), false);
assert.equal(digestDue({}, NOW), true);
assert.equal(digestDue({ digestAt: NOW - HOUR }, NOW), false, "今天已交");
assert.equal(digestDue({ digestAt: NOW - 24 * HOUR }, NOW), true, "昨天交的, 今天又到期");

// ── N=0: 只读不代答也有一行 (带 派出 X / 等你 Y) ──
const quiet: RoomOp[] = [
  msg("r.1", NOW - 2 * HOUR, { kind: "ask", author: ME, to: [W] }),
  msg("r.2", NOW - 3 * HOUR, { kind: "reply", status: "need", to: [H] }),
  msg("r.3", NOW - 30 * HOUR, { kind: "ask", author: ME, to: [W] }), // 24h 外不计
];
const f0 = digestFacts([{ room: ROOM, ops: quiet }], U, ME_UID, NOW);
assert.deepEqual({ n: f0.proxied.length, x: f0.dispatched, y: f0.waiting }, { n: 0, x: 1, y: 1 });
assert.equal(digestText(f0), "**今日摘要**: 今天 0 次代答, 派出 1 件, 等你 1 件");
assert.equal(digestFacts([{ room: ROOM, ops: quiet }], U, undefined, NOW).dispatched, 0, "认不出 me 的 uid: 派出记 0, 摘要照出");

// ── N>0: 代答逐条带消息 id; 成员冒名 / 24h 外 / 别人的代发不计 ──
const busy: RoomOp[] = [
  msg("r.4", NOW - HOUR, { author: H, via: "me-proxy", text: "[.me 代发] 选 B", origin: "inbound" }),
  msg("r.5", NOW - 40 * HOUR, { author: H, via: "me-proxy", origin: "inbound" }),
  msg("r.6", NOW - HOUR, { author: { kind: "human", id: "feishu:ou_other" }, via: "me-proxy", origin: "inbound" }),
];
const t = digestText(digestFacts([{ room: ROOM, ops: busy }], U, ME_UID, NOW));
assert.match(t, /今天 1 次代答/);
assert.match(t, /\[r\.4\] chat:wrX: \[\.me 代发\] 选 B/);
assert.ok(!t.includes("r.5") && !t.includes("r.6"));

// ── 他回了候选 (纯核): 与 cand adopt 同一把尺子; 取他最近一句; 说不清的话封顶放行 ──
{
  const meRoom = meRoomId(U), dm = "feishu:user:ou_test";
  const cand = (id: string, status: Candidate["status"] = "briefed"): Candidate => ({ id, at: 1, situation: "s", choice: "c", scope: "", evidence: ["a", "b"], status, briefedAt: 100 });
  const R = (o: Partial<EvRow> & { id: string; at: number }): EvRow => ({ room: dm, text: "", byUser: true, proxy: false, ...o });
  const brief = R({ id: "b", at: 101, room: meRoom, byUser: false, text: "- C1 · x\n- C2 · y\n- C3 · z" });
  const rows = [brief, R({ id: "e1", at: 110, text: "好" }), R({ id: "e2", at: 120, text: "采纳 C1" }), R({ id: "e3", at: 130, text: "驳回 C1" }),
    R({ id: "e4", at: 140, text: "> 采纳 C2\n\n好的" }), R({ id: "e5", at: 150, room: "chat:other", text: "采纳 C3" })];
  const got = answersOf([cand("C1"), cand("C2"), cand("C3"), cand("C4"), cand("C5", "adopted")], rows, meRoom, dm);
  assert.deepEqual(got.map((a) => a.key), ["C1@e3"], "只有点名的、他自己写的、在单聊或 me-room 的: C1 取最近一句; 引用块里的 C2 / 别的群里的 C3 / 泛泛的「好」都不放行");
  assert.deepEqual(answersOf([cand("C1")], [R({ id: "m", at: 120, room: meRoom, text: "采纳 C1" }), brief], meRoom, dm).map((a) => a.key), ["C1@m"], "me-room 里的也算");
  assert.deepEqual(answersOf([cand("C1")], [R({ id: "x", at: 120, text: "采纳 C1", proxy: true }), brief], meRoom, dm), [], "代发不算");
  assert.deepEqual(answersOf([cand("C1")], [R({ id: "x", at: 120, text: "采纳 C1" })], meRoom, dm), [], "me-room 里没有简报行 = 不放行");
  assert.equal(freshAnswers(got, { "C1@e3": ANSWER_SURFACE_MAX - 1 }).length, 1);
  assert.equal(freshAnswers(got, { "C1@e3": ANSWER_SURFACE_MAX }).length, 0, "放行满次数就不再放");

  // 泛肯定 → 先确认 → 回「是」才采纳 (编号取自确认行)
  const ME_W = "wizard:wme1";
  const generic = [brief, R({ id: "y1", at: 120, text: "全部采纳" })];
  const c3 = [cand("C1"), cand("C2")];
  assert.deepEqual(answersOf(c3, generic, meRoom, dm, ME_W), [], "泛肯定本身不是证据");
  const ask = confirmAskOf(c3, generic, meRoom, dm, [], ME_W)!;
  assert.deepEqual([ask.yes.id, ask.cands.map((c) => c.id)], ["y1", ["C1", "C2"]]);
  assert.ok(ask.text.startsWith(CONFIRM_HEAD + "C1 C2:") && ask.text === confirmText(c3));
  assert.equal(confirmAskOf(c3, [brief, R({ id: "y2", at: 120, text: "好, 但先别推" })], meRoom, dm, [], ME_W), undefined, "带转折的不算泛肯定");
  assert.equal(confirmAskOf(c3, [brief, R({ id: "y3", at: 120, text: "采纳 C1" })], meRoom, dm, [], ME_W), undefined, "点了编号的是点名, 走一步到位");
  assert.equal(confirmAskOf(c3, [brief, R({ id: "y4", at: 120, text: "好", proxy: true })], meRoom, dm, [], ME_W), undefined, "代发不算");
  const K = R({ id: "k1", at: 125, room: meRoom, byUser: false, by: ME_W, text: confirmText(c3) });
  assert.equal(confirmAskOf(c3, [...generic, K], meRoom, dm, [], ME_W), undefined, "确认行发出后不再问");
  const yes = (id: string, at: number, text: string, o: Partial<EvRow> = {}) => R({ id, at, text, ...o });
  const adoptable = (rs: EvRow[], c = c3, who: string | undefined = ME_W) => answersOf(c, [...generic, K, ...rs], meRoom, dm, who).map((a) => a.key).sort();
  assert.deepEqual(adoptable([yes("z1", 130, "是")]), ["C1@z1", "C2@z1"], "确认行之后第一句「是」→ 两条都以这行为证据");
  assert.deepEqual(adoptable([yes("z1", 130, "> 采纳 C9\n\n确认")]), ["C1@z1", "C2@z1"], "引用块剥掉后是「确认」");
  assert.deepEqual(adoptable([yes("z1", 130, "是", { room: meRoom })]), ["C1@z1", "C2@z1"], "me-room 里回也行");
  assert.deepEqual(adoptable([yes("z1", 130, "不要")]), [], "不是肯定词");
  assert.deepEqual(adoptable([yes("z1", 130, "是", { proxy: true })]), [], "代发的「是」不算");
  assert.deepEqual(adoptable([yes("z1", 124, "是")]), [], "早于确认行的不算");
  assert.deepEqual(adoptable([R({ id: "h1", at: 127, byUser: false, by: "wizard:host", text: "要我推吗?" }), yes("z1", 130, "是")]), [], "确认行与「是」之间别人插话 (host 问了别的) → 不当作回确认");
  assert.deepEqual(adoptable([yes("z1", 130, "是")], [cand("C1"), cand("C2"), cand("C7")]), ["C1@z1", "C2@z1"], "编号取自确认行: 确认行没列的 C7 不会被采纳");
  assert.deepEqual(adoptable([yes("z1", 130, "是")], c3, "wizard:other"), [], "确认行必须是 .me (名册里那位) 写的");
  assert.deepEqual(answersOf(c3, [brief, R({ id: "y1", at: 120, text: "全部采纳" }), R({ id: "k2", at: 125, room: meRoom, byUser: false, by: "human:x", text: confirmText(c3) }), yes("z1", 130, "是")], meRoom, dm, ME_W), [], "人 / 非 wizard 写的「确认行」不算");
}

// ── 命令行: cand add 同证据重跑不叠复本; brief 的 briefed 快照读侧折成一条; digest --done 记当天 ──
const root = mkdtempSync(join(tmpdir(), "me-digest-"));
const state = join(root, "state");
mkdirSync(join(state, "rooms"), { recursive: true });
writeFileSync(join(state, "rooms", "chat%3AwrX.jsonl"), [
  { op: "open", at: NOW - 5 * HOUR, room: ROOM, kind: "wecom-group", by: { kind: "daemon", id: "corps" } },
  msg("r.7", NOW - 4 * HOUR, { author: H, kind: "say", origin: "inbound", text: "选 B" }),
  msg("r.8", NOW - 3 * HOUR, { author: H, kind: "say", origin: "inbound", text: "选 B, 别留兼容层" }),
].map((o) => JSON.stringify(o)).join("\n") + "\n");
process.env.HOME = root;
const run = (args: string[], stdin = ""): string =>
  execFileSync("npx", ["tsx", "src/cli/me-shadow.ts", ...args, "--user", U, "--state", state, "--now", String(NOW)], { input: stdin, encoding: "utf8", cwd: join(import.meta.dirname, "..") }).trim();
const J = (s: string) => JSON.parse(s.split("\n").at(-1)!);

const inst = J(run(["install"]));
const cand = JSON.stringify([{ situation: "二选一", choice: "选改动面小的", scope: "全部", evidence: ["r.7", "r.8"] }]);
assert.deepEqual(J(run(["cand", "add"], cand)).added, ["C1"]);
const again = J(run(["cand", "add"], cand));
assert.deepEqual([again.added, again.skipped, again.ok], [[], 1, true], "同证据集合重跑 = 跳过 (不是 C2)");
assert.deepEqual(J(run(["cand", "add"], JSON.stringify([{ situation: "二选一", choice: "换个说法", scope: "全部", evidence: ["r.8", "r.7"] }]))).added, [], "证据顺序不同仍是同一条");
run(["cand", "brief"]);
const file = join(inst.dir, "candidates.jsonl");
const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
assert.deepEqual(lines.map((l) => [l.id, l.status]), [["C1", "proposed"], ["C1", "briefed"]], "briefed 是状态快照 (事件流), 不是重复写 —— 去重会丢 briefedAt, 采纳就废了");
assert.equal(J(run(["status"])).candidates.join(), "C1:briefed");

const g = J(run(["gate"]));
assert.ok(g.go && g.vars.work.includes("每日摘要"), "21 点后摘要到期, gate 放行");
assert.match(run(["digest"]), /^\*\*今日摘要\*\*: 今天 0 次代答, 派出 0 件, 等你 0 件$/);
run(["digest", "--done"]);
assert.ok(!J(run(["gate"])).vars?.work?.includes("每日摘要"), "交过后当天不再出现");

// ── 命令行: z 在单聊点名 C1 → gate 放行 (封顶 3 次) → 用那行 id adopt 成功 ──
const meRoom = meRoomId(U);
const dm = "feishu:user:ou_test";
const BR = NOW + 60_000;
writeFileSync(join(state, "rooms", "me%3Ax.jsonl"), [
  { op: "open", at: NOW, room: meRoom, kind: "dm", by: { kind: "daemon", id: "corps" } },
  msg("m.1", BR, { room: meRoom, kind: "say", text: "- C1 · 二选一 → 选改动面小的" }),
].map((o) => JSON.stringify(o)).join("\n") + "\n");
const dmRows = (rows: RoomOp[]) => writeFileSync(join(state, "rooms", "feishu%3Auser%3Aou_test.jsonl"),
  [{ op: "open", at: NOW, room: dm, kind: "dm", by: { kind: "daemon", id: "corps" } }, ...rows.map((r) => ({ ...r, room: dm }))].map((o) => JSON.stringify(o)).join("\n") + "\n");
const say = (id: string, at: number, text: string, extra: Record<string, unknown> = {}) => msg(id, at, { author: H, kind: "say", origin: "inbound", text, ...extra });
dmRows([say("d.1", BR + 1000, "好"), say("d.2", BR + 2000, "> 采纳 C1\n\n先看看")]);
const g0 = J(run(["gate"]));
assert.ok(g0.go && !g0.vars.work.includes("### 【他回了候选】") && g0.vars.work.includes("他泛泛点了头"), "泛泛的好: 不当证据, 但放行「先确认」; 引用块里的编号不算点名");
dmRows([say("d.1", BR + 1000, "好"), say("d.3", BR + 3000, "采纳 C1")]);
const g1 = J(run(["gate"]));
assert.ok(g1.go && g1.vars.work.includes("他回了候选") && g1.vars.work.includes("账本 d.3") && g1.vars.work.includes("--evidence"), "点名后放行, 工作单带证据行 id");
assert.ok(J(run(["gate"])).go && J(run(["gate"])).go, "说不清的话再放行 2 次");
assert.ok(!J(run(["gate"])).go, "第 4 次封顶, 不再放行");
assert.deepEqual(J(run(["cand", "adopt", "C1", "--evidence", "d.3"])), { ok: true, adopted: "C1", rule: "R1" }, "单聊里的那行当证据: 采纳成功");
assert.match(readFileSync(join(inst.dir, "profile.md"), "utf8"), /R1 · 情境: 二选一/);

// ── 命令行: 泛肯定 → gate 放行「先确认」→ me 发出确认行 → 他回「是」→ 放行 → 用那行 adopt (编号取自确认行) ──
const cand2 = JSON.stringify([{ situation: "命名", choice: "用短名", scope: "全部", evidence: ["r.7", "r.8", "d.3"] }]);
assert.deepEqual(J(run(["cand", "add"], cand2)).added, ["C2"]);
run(["cand", "brief"]);
writeFileSync(join(state, "rooms", "me%3Ax.jsonl"), [
  { op: "open", at: NOW, room: meRoom, kind: "dm", by: { kind: "daemon", id: "corps" } },
  msg("m.1", BR, { room: meRoom, kind: "say", text: "- C1 · 二选一 → 选改动面小的" }),
  msg("m.2", BR + 10_000, { room: meRoom, kind: "say", text: "- C2 · 命名 → 用短名" }),
].map((o) => JSON.stringify(o)).join("\n") + "\n");
dmRows([say("d.1", BR + 1000, "好"), say("d.3", BR + 3000, "采纳 C1"), say("d.9", BR + 20_000, "全部采纳")]);
const g2 = J(run(["gate"]));
assert.ok(g2.go && g2.vars.work.includes("他泛泛点了头") && g2.vars.work.includes("我理解你是 采纳 C2:") && g2.vars.work.includes("先别 adopt"), "泛肯定 → 放行「先确认」, 工作单里是命令算好的确认行");
assert.throws(() => run(["cand", "adopt", "C2", "--evidence", "d.9"]), /没指向/, "泛肯定本身不能 adopt");
// me 发出确认行 (me-room 里 .me 写的一行, 正文 = 命令算好的那段)
const confirmRow = "我理解你是 采纳 C2:\n- C2 · 命名 → 用短名\n回「是」我就办; 要改 / 驳回哪条, 直接告诉我。";
const meWizardId = "wme1";
writeFileSync(join(state, "rooms", "me%3Ax.jsonl"), [
  { op: "open", at: NOW, room: meRoom, kind: "dm", by: { kind: "daemon", id: "corps" } },
  msg("m.1", BR, { room: meRoom, kind: "say", text: "- C1 · 二选一 → 选改动面小的" }),
  msg("m.2", BR + 10_000, { room: meRoom, kind: "say", text: "- C2 · 命名 → 用短名" }),
  msg("m.3", BR + 30_000, { room: meRoom, author: { kind: "wizard", id: meWizardId }, kind: "say", text: confirmRow }),
].map((o) => JSON.stringify(o)).join("\n") + "\n");
assert.ok(!J(run(["gate"])).go, "确认行发出后, 没回就什么也不做");
dmRows([say("d.1", BR + 1000, "好"), say("d.3", BR + 3000, "采纳 C1"), say("d.9", BR + 20_000, "全部采纳"), say("d.10", BR + 40_000, "是")]);
const g3 = J(run(["gate"]));
assert.ok(g3.go && g3.vars.work.includes("账本 d.10") && g3.vars.work.includes("确认行第一行"), "回「是」→ 放行, 证据是那一行");
assert.deepEqual(J(run(["cand", "adopt", "C2", "--evidence", "d.10"])), { ok: true, adopted: "C2", rule: "R2" }, "回确认的「是」当证据采纳成功");
console.log("me-digest ok");
