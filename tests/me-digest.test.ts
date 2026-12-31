// me 每日摘要 (设计 §4.3) + 候选写入幂等 (cand add 重跑不叠复本; brief 追加的 briefed 快照不是重复)。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestDue, digestFacts, digestText } from "../src/shared/me-shadow.js";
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
console.log("me-digest ok");
