// 宪章按会话归档: /new 之后新会话的宪章能按 sessionId 取到 (api/charter?session=),
// 时间轴的 /new 断点标记带 sessionId+cut 供前端在分界线下方挂宪章栏; 老记录 (无 sessionId) 归最后一段会话。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailStore, DetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import { H, W, room, uid } from "./room-fixture.js";

const A = W(uid(1)), H1 = H("U1");
const now = Date.now();
const G = room("chat:csG", [A, H1], now - 9000);
const T = "chat:csG#guide";
const recs: DetailRecord[] = [
  { kind: "charter", id: "k1", createdAt: now - 4000, target: T, sessionId: "s1", text: "## 甲\n甲会话宪章" },
  { kind: "charter", id: "k2", createdAt: now - 1600, target: T, sessionId: "s2", text: "## 乙\n乙会话宪章" },
  { kind: "turn", id: "t1", createdAt: now - 3000, updatedAt: now - 2000, closed: true, target: T, sessionId: "s1",
    channel: G.id, userQuery: "第一段", items: [] } as unknown as DetailRecord,
  { kind: "mark", id: "mk1", createdAt: now - 1700, target: T, sessionId: "s2", cut: "new" },
  { kind: "turn", id: "t2", createdAt: now - 1000, updatedAt: now - 500, closed: true, target: T, sessionId: "s2",
    channel: G.id, userQuery: "第二段", items: [] } as unknown as DetailRecord,
];
const byId = new Map(recs.map((r) => [r.id, r] as const));
const store = { get: (id: string) => byId.get(id), list: () => recs } as unknown as DetailStore;
const facts: WorldFacts = {
  wizards: [{ target: T, name: "alice", uid: A.id, description: "", chat: "群G", cwd: "/w",
    model: "deepseek-v4.1-flash", cli: "codebuddy", busy: false, alive: true, bornAt: now - 9000, lastActivity: now, summary: "" }],
  rooms: buildRoomFacts([G], { nameOf: () => "alice", roomLabel: () => "群G" }),
  plans: [], schedules: [], chatNames: { "chat:csG": "群G" }, names: { [A.id]: "alice" }, humanNames: { "human:U1": "张三" },
} as WorldFacts;
const get = (handler: SimpleHandler, query: string): Promise<any> => new Promise((resolve) => {
  const res = { setHeader() {}, end: (body: string) => resolve(JSON.parse(body)) } as unknown as ServerResponse;
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});

const run = async (): Promise<void> => {
  const live = { ids: () => [G.id], get: (id: string) => (id === G.id ? G : undefined), ready: () => true };
  const routes = createChatRoutes(store, () => facts, undefined, live, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
  const wiz = await get(routes.wizard, "id=t1&role=alice");
  assert.ok(wiz.charters && wiz.charters.s1 && wiz.charters.s2, "wizard 名片带按会话归档的宪章摘要");
  const mark = wiz.stream.find((r: { kind: string }) => r.kind === "mark");
  assert.equal(mark.sessionId, "s2", "/new 断点标记带新会话的 sessionId");
  assert.equal(mark.cut, "new");
  const wOld = await get(routes.wizard, "id=t1&role=alice&session=s1");
  assert.ok(!wOld.stream.some((r: { kind: string }) => r.kind === "mark"), "按旧会话过滤时 /new 标记（属于新会话）不串进来");
  const wNew = await get(routes.wizard, "id=t1&role=alice&session=s2");
  assert.ok(wNew.stream.some((r: { kind: string; sessionId?: string }) => r.kind === "mark" && r.sessionId === "s2"), "按新会话过滤时保留属于它的 /new 标记");
  const c2 = await get(routes.charter, "id=t1&role=alice&session=s2");
  assert.equal(c2.ok, true);
  assert.equal(c2.sessionId, "s2");
  assert.equal(c2.sections[0].title, "乙", "api/charter?session=s2 取的是新会话的宪章");
  const c1 = await get(routes.charter, "id=t1&role=alice&session=s1");
  assert.equal(c1.sections[0].title, "甲", "旧会话取自己的那份, 不混");
  const cl = await get(routes.charter, "id=t1&role=alice");
  assert.equal(cl.sections[0].title, "乙", "不带 session 仍是最近那份 (兼容)");

  // 老记录 (无 sessionId) 归最后一段会话; 老会话不再冒领最新宪章。
  const legacy: DetailRecord[] = [
    { kind: "charter", id: "ko", createdAt: now - 1600, target: T, text: "## 老\n老宪章" },
    ...recs.filter((r) => r.kind !== "charter"),
  ];
  const legacyStore = { get: (id: string) => legacy.find((r) => r.id === id), list: () => legacy } as unknown as DetailStore;
  const lr = createChatRoutes(legacyStore, () => facts, undefined, live, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
  const lw = await get(lr.wizard, "id=t1&role=alice");
  assert.ok(lw.charters.s2 && !lw.charters.s1, "老宪章归最后一段会话, 不堆到旧会话区");
  const ls2 = await get(lr.charter, "id=t1&role=alice&session=s2");
  assert.equal(ls2.sections[0].title, "老");
  const ls1 = await get(lr.charter, "id=t1&role=alice&session=s1");
  assert.equal(ls1.none, true, "旧会话没有自己的宪章时不借新会话那份");
  console.log("charter-session: 按 sessionId 取宪章 / /new 断点带会话 / 老记录归属最后一段");
};
await run();
