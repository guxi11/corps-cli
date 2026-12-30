// /api/room: 账本那条「🌱 新会话已就绪」回执行带上与该 wizard 的 /new cut mark 配对的 sessionCut
// (分界线 HTML + 新会话宪章摘要), 供 room 视图画分界线与宪章条; 不串到别的成员 / 别的 room。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailStore, DetailRecord, CharterRecord, MarkDetailRecord, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import { DAEMON, type RenderNames } from "../src/shared/room.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), H1 = H("U1");
const G = room("chat:wrG2", [A, B, H1], Date.now() - 60_000);
const now = Date.now();
const t0 = now - 30_000;
say(G, { author: H1, kind: "say", text: "开始聊", origin: "inbound" }, { now: t0 });
const rowA = say(G, { author: DAEMON, kind: "system", text: "🌱 新会话已就绪 · 📂 /w · m", origin: "daemon" }, { now: t0 + 10_000 });
const rowB = say(G, { author: DAEMON, kind: "system", text: "🌱 新会话已就绪 · 📂 /w", origin: "daemon" }, { now: t0 + 20_000 });
const rowOther = say(G, { author: DAEMON, kind: "system", text: "别的系统通知", origin: "daemon" }, { now: t0 + 15_000 });

const gu = "chat:wrG2#guide", bu = "chat:wrG2#worker";
const ticket: DetailRecord = { kind: "turn", id: "t-ticket", createdAt: now - 1000, updatedAt: now, closed: true,
  target: gu, sessionId: "s1", userQuery: "hi", items: [{ t: "text", body: "hello", ts: now, final: true }] } as TurnDetailRecord;
const mk = (id: string, target: string, sessionId: string, createdAt: number): MarkDetailRecord =>
  ({ kind: "mark", id, createdAt, target, sessionId, cut: "new" });
const markA = mk("mk-a", gu, "sid-new-a", rowA.at - 40);
const markB = mk("mk-b", bu, "sid-new-b", rowB.at - 40);
// 非本 room 成员的 mark 时刻更近, 也不能被配到本 room 的回执行上
const markOther = mk("mk-other", "chat:elsewhere#ghost", "sid-other", rowA.at - 5);
const chA: CharterRecord = { kind: "charter", id: "k-a", createdAt: rowA.at - 30, target: gu, sessionId: "sid-new-a", text: "# 宪章\n## 身份\n你是 alice。" };
const chB: CharterRecord = { kind: "charter", id: "k-b", createdAt: rowB.at - 30, target: bu, sessionId: "sid-new-b", text: "# 宪章\n## 身份\n你是 bob。" };
const records: DetailRecord[] = [ticket, markA, markB, markOther, chA, chB];
const store = { get: (id: string) => records.find((r) => r.id === id), list: () => records } as unknown as DetailStore;

const wizard = (target: string, name: string, u: string) => ({
  target, name, uid: u, description: "描述", chat: "群G", cwd: "/w", model: "deepseek-v4.1-flash", cli: "codebuddy",
  busy: false, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "",
});
const NAMES: RenderNames = {
  nameOf: (w) => w.kind === "human" ? "张三" : w.id === A.id ? "alice" : w.id === B.id ? "bob" : w.id,
  roomLabel: (r) => (r === G.id ? "群G2" : r),
};
const facts: WorldFacts = {
  wizards: [wizard(gu, "alice", A.id), wizard(bu, "bob", B.id)],
  rooms: buildRoomFacts([G], NAMES),
  plans: [], schedules: [], chatNames: { [G.id]: "群G2" },
  names: { [A.id]: "alice", [B.id]: "bob", U1: "张三" },
  humanNames: { "human:U1": "张三" },
};
const rooms = { ids: () => [G.id], get: (id: string) => (id === G.id ? G : undefined) };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
const get = (handler: SimpleHandler, query: string): Promise<any> => new Promise((resolve, reject) => {
  const res = { setHeader() {}, end: (body: string) => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } } } as unknown as ServerResponse;
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});

const run = async (): Promise<void> => {
  const r = await get(routes.room, "id=t-ticket&room=chat:wrG2");
  assert.equal(r.ok, true);
  const byId = new Map(r.msgs.map((m: { id: string }) => [m.id, m]));
  const a = byId.get(rowA.id) as any, b = byId.get(rowB.id) as any, other = byId.get(rowOther.id) as any;

  assert.ok(a.sessionCut, "A 的 /new 回执行带 sessionCut");
  assert.equal(a.sessionCut.id, markA.id, "按时刻就近配对, 且不受非本 room 成员 mark 干扰");
  assert.equal(a.sessionCut.target, gu);
  assert.equal(a.sessionCut.uid, A.id);
  assert.equal(a.sessionCut.sessionId, "sid-new-a");
  assert.equal(a.sessionCut.cut, "new");
  assert.equal(a.sessionCut.at, markA.createdAt, "断点时刻 (前端按它自己画分割线)");
  assert.equal(a.sessionCut.html, undefined, "不再由服务端拼 HTML —— cut 数据给前端画");
  assert.ok(a.sessionCut.charter && a.sessionCut.charter.tokens > 0, "新会话宪章摘要");

  assert.ok(b.sessionCut, "B 的 /new 回执行带自己的 sessionCut");
  assert.equal(b.sessionCut.id, markB.id);
  assert.equal(b.sessionCut.target, bu);
  assert.equal(b.sessionCut.sessionId, "sid-new-b");

  assert.equal(other.sessionCut, undefined, "其它系统行不挂断点");
  assert.equal(r.msgs[0].sessionCut, undefined, "普通消息不挂断点");
  assert.ok(r.msgs.every((m: any) => !m.sessionCut || (m.sessionCut.id !== markOther.id)), "非本 room 成员的 mark 不外泄");

  console.log("room-cut-mark: /api/room 把 /new mark 配给「新会话已就绪」回执行, 带分割线 HTML 与新会话宪章摘要");
};
await run();
