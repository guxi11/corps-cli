// 「我」面板的读模型 (shared/me-view.ts) + /api/me 路由的隐私闸。
// 跑法: npx tsx tests/me-view.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createChatRoutes } from "../src/shared/chat-http.js";
import { createMeReader, emptyMeView, latestCands, meViewOf, ruleOfLine } from "../src/shared/me-view.js";
import { meUser } from "../src/shared/user-id.js";
import type { Candidate } from "../src/shared/me-shadow.js";

const T0 = 1_790_000_000_000;
const state = { start: T0, hours: 24, ruleStats: { R1: { hit: 3, overturned: 1 } } };
const profile = [
  "# 已采纳的规则",
  "- R1 · 情境: A/B 二选一 · 选择: 选改动面小的 · 范围: 全部 · 档位: 建议 · 证据: m1.1,m2.3",
  "- R2 手写的一条, 不守格式",
].join("\n");
const c = (id: string, status: Candidate["status"], at: number): Candidate => ({ id, at, situation: "s" + id, choice: "c" + id, scope: "全部", evidence: ["a.1", "a.2"], status });
const decisions = [
  { t: "predict", at: T0 + 1, key: "m1.1@human:U", room: "chat:wrX", cls: "A2", rule: "R1", prediction: "选 A" },
  { t: "outcome", at: T0 + 2, key: "m1.1@human:U", verdict: "agree", actual: "好", affirm: true },
  { t: "predict", at: T0 + 3, key: "m2.1@human:U", room: "chat:wrX", cls: "A3", prediction: "推" },
  { t: "outcome", at: T0 + 4, key: "m2.1@human:U", verdict: "opposite", actual: "先别推", affirm: false },
  { t: "predict", at: T0 + 5, key: "m3.1@human:U", room: "chat:wrY", cls: "A2", prediction: "选 B" },
] as const;

// ── 纯折叠 ──
assert.deepEqual(latestCands([c("C1", "proposed", 1), c("C1", "briefed", 2), c("C2", "proposed", 1)]).map((x) => `${x.id}:${x.status}`), ["C1:briefed", "C2:proposed"], "候选是快照流, 同 id 后写的赢");
const r1 = ruleOfLine("R1", profile.split("\n")[1]!, { hit: 3, overturned: 1 });
assert.deepEqual([r1.situation, r1.choice, r1.scope, r1.tier, r1.evidence, r1.hit, r1.overturned, r1.raw], ["A/B 二选一", "选改动面小的", "全部", "建议", ["m1.1", "m2.3"], 3, 1, undefined]);
assert.equal(ruleOfLine("R2", "- R2 手写的一条, 不守格式").raw, "- R2 手写的一条, 不守格式", "认不出格式的行原样给 raw");

const v = meViewOf({ profile, candidates: [c("C1", "proposed", 1), c("C1", "briefed", 2)], decisions: decisions as never, state }, T0 + 48 * 3_600_000);
assert.equal(v.has, true);
assert.equal(v.rules.length, 2);
assert.equal(v.rules[0]!.hit, 3);
assert.equal(v.rules[1]!.hit, undefined, "没有计数 = undefined (前端写 —)");
assert.equal(v.candidates.length, 1);
assert.equal(v.shadow?.phase, "ended", "now 过了影子期终点 (24h)");
assert.deepEqual(v.rows.map((r) => [r.msg, r.verdict]), [["m3.1", "waiting"], ["m2.1", "opposite"], ["m1.1", "agree"]], "新 → 旧; 没对账的 = waiting");
assert.equal(v.rows[1]!.affirm, false);
assert.equal(v.stats.predicted, 3);
assert.equal(v.stats.nonAffirm.n, 1, "「人没说好」切片与 CLI 同一口径");
assert.equal(v.stats.waiting, 1);
assert.equal(meViewOf({ profile, candidates: [], decisions: [], state }, T0 + 3_600_000).shadow?.phase, "running");
assert.equal(emptyMeView().has, false);

// ── 盘上读口: 目录名 = meUser(uid); 目录不在 = has:false; 坏行跳过 ──
const users = mkdtempSync(join(tmpdir(), "me-view-"));
const uid = "feishu:ou_x";
const dir = join(users, meUser(uid));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "profile.md"), profile);
writeFileSync(join(dir, "decisions.jsonl"), decisions.map((d) => JSON.stringify(d)).join("\n") + "\n{坏行\n");
writeFileSync(join(dir, "state.json"), JSON.stringify(state));
const reader = createMeReader(users);
assert.equal(reader.read(uid).rows.length, 3);
assert.equal(reader.read(uid).candidates.length, 0, "没有 candidates.jsonl = 空, 不报错");
assert.equal(reader.read("feishu:ou_other").has, false, "别人的目录读不到 (没有就是没有)");
assert.equal(reader.read("../../etc").has, false, "路径穿越 id 编码后落不到 usersDir 之外");

// ── 路由: 只给本人, 只有人 ──
const call = async (authn: () => unknown, me?: ReturnType<typeof createMeReader>) => {
  const routes = createChatRoutes({ get: () => undefined, list: () => [] } as never, undefined, undefined, undefined, undefined, undefined, undefined, { authn: authn as never }, me);
  let status = 0, body = "";
  const res = { statusCode: 0, headersSent: false, setHeader() {}, writeHead(s: number) { status = s; }, end(b: string) { body = b; } } as unknown as ServerResponse;
  await new Promise<void>((done) => { const e = res.end.bind(res); (res as { end: unknown }).end = (b: string) => { e(b); done(); }; routes.me({ headers: {}, url: "/api/me" } as IncomingMessage, res, new URL("http://x/api/me?uid=feishu:ou_other")); });
  status = status || res.statusCode;
  return { status, json: JSON.parse(body) as Record<string, unknown> };
};
const own = await call(() => ({ who: { kind: "human", id: uid } }), reader);
assert.equal(own.status, 200);
assert.equal(own.json.available, true);
assert.equal((own.json.rows as unknown[]).length, 3);
const other = await call(() => ({ who: { kind: "human", id: "feishu:ou_other" } }), reader);
assert.equal(other.json.has, false, "?uid= 之类参数无效: 永远取登录人自己的目录");
assert.equal((await call(() => ({ who: { kind: "human", id: uid }, all: true }), reader)).json.has, true);
assert.equal((await call(() => undefined, reader)).status, 401);
assert.equal((await call(() => ({ who: { kind: "wizard", id: "w1" } }), reader)).status, 403);
assert.equal((await call(() => ({ who: { kind: "human", id: uid } }))).json.available, false, "没有读口 (独立 svr) = available:false");
console.log("me-view: ok");
