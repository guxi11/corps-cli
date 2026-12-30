// GET /api/transcript: 票据只定位 (失效 = 落地到自己的页面) / 读口缺失降级 / 旧会话选择 / 翻页 / 取全文 / 不放行轨迹外的 sid。
// 运行: npx tsx tests/transcript-route.test.ts
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type SimpleHandler, type TranscriptReader } from "../src/shared/chat-http.js";
import type { DetailRecord, DetailStore, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { pickSessions } from "../src/shared/transcript-view.js";
import { uid } from "./room-fixture.js";

const now = Date.now();
const T = "chat:wrG";
const turn = { kind: "turn", id: "tk", createdAt: now - 4000, updatedAt: now - 1000, closed: true, target: T, sessionId: "s1", channel: T, userQuery: "q", items: [] } as unknown as TurnDetailRecord;
const store = { get: (id: string) => (id === "tk" ? turn : undefined), list: () => [turn as DetailRecord] } as unknown as DetailStore;
const facts = (): WorldFacts => ({
  wizards: [{ target: T, name: "alice", uid: uid(1), description: "", chat: "群G", cwd: "/w", model: "x", cli: "claude", busy: false, alive: true, bornAt: now - 9000, lastActivity: now }],
  plans: [], schedules: [], chatNames: { [T]: "群G" }, names: { [uid(1)]: "alice" },
} as unknown as WorldFacts);

const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r) + "\n").join("");
const mk = (n: number, tag: string) => jl(Array.from({ length: n }, (_, i) => i % 2
  ? { type: "assistant", timestamp: new Date(now + i).toISOString(), message: { content: [{ type: "text", text: `${tag}-a${i}` }] } }
  : { type: "user", timestamp: new Date(now + i).toISOString(), message: { content: `${tag}-u${i}` } }));
const files: Record<string, Buffer> = { "aaaa1111": Buffer.from(mk(10, "old")), "bbbb2222": Buffer.from(mk(150, "new")) };
const reader: TranscriptReader = {
  sessions: (t) => (t === T ? pickSessions(["aaaa1111", "bbbb2222"], { bound: true }) : []),
  open: (sid) => { const b = files[sid]; return b ? { size: b.length, read: (s, e) => b.subarray(s, e) } : undefined; },
};

const get = (handler: SimpleHandler, query: string): Promise<any> => new Promise((resolve) => {
  const res = { statusCode: 200, setHeader() {}, end: (body: string) => resolve({ status: res.statusCode, ...JSON.parse(body) }) } as unknown as ServerResponse & { statusCode: number };
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});
const q = (extra = "") => `id=tk&role=${encodeURIComponent(T)}${extra}`;

const run = async (): Promise<void> => {
  const none = createChatRoutes(store, facts, undefined, undefined, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
  const d = await get(none.transcript, q());
  assert.deepEqual([d.status, d.available], [200, false], "svr 没有读口 = available:false, 不炸");

  const routes = createChatRoutes(store, facts, undefined, undefined, undefined, undefined, reader, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
  // 票据只定位不授权: 失效票据 + 不认识的 role 落地到登录人自己的页面 (human:t), 不再 404, 也读不到别人的会话
  const bad = await get(routes.transcript, "id=nope&role=x");
  assert.deepEqual([bad.status, bad.role, bad.sessions, bad.items], [200, "human:t", [], []], "失效票据落地到自己的页面, 空内容");

  const p1 = await get(routes.transcript, q("&limit=30"));
  assert.equal(p1.ok, true);
  assert.equal(p1.sid, "bbbb2222", "缺省 = 最新会话");
  assert.deepEqual(p1.sessions.map((s: { sid: string }) => s.sid), ["bbbb2222", "aaaa1111"], "会话列表新→旧");
  assert.equal(p1.items.length, 30);
  assert.equal(p1.items.at(-1).text, "new-a149", "最新一页以最后一条结尾");
  const p2 = await get(routes.transcript, q(`&limit=30&before=${p1.prev}`));
  assert.deepEqual([p1.items[0].text, p2.items.at(-1).text], ["new-u120", "new-a119"], "下一页紧挨着上一页 (无重无漏)");
  assert.equal(p2.items.length, 30);

  const old = await get(routes.transcript, q("&sid=aaaa11"));
  assert.equal(old.sid, "aaaa1111", "sid 前缀选旧会话");
  assert.equal(old.items.length, 10);
  assert.equal(old.prev, 0, "短会话一页到头");

  assert.equal((await get(routes.transcript, q("&sid=cccc3333"))).status, 404, "轨迹外的 sid 不放行");
  assert.equal((await get(routes.transcript, q("&sid=..%2F..%2Fetc"))).status, 404, "路径形态不放行");

  const long = Buffer.from(jl([{ type: "user", message: { content: "长".repeat(5000) } }]));
  files["bbbb2222"] = long;
  const lp = await get(routes.transcript, q());
  assert.equal(lp.items[0].more, 5000);
  const full = await get(routes.transcript, q(`&at=${lp.items[0].at}&i=${lp.items[0].i}`));
  assert.equal(full.item.text.length, 5000, "取全文");
  assert.equal((await get(routes.transcript, q("&at=99999&i=0"))).status, 404);

  delete files["bbbb2222"];
  const gone = await get(routes.transcript, q());
  assert.deepEqual([gone.ok, gone.gone, gone.items.length], [true, true, 0], "转录不在盘上 = gone, 仍给会话列表");

  console.log("transcript-route ok");
};
run().catch((e) => { console.error(e); process.exit(1); });
