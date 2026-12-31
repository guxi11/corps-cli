// /api/duties 的进展树分页: 单页 ≤200 (treeLimit 封顶), treeOffset 翻页取余下的; keys= 按卡取详情要在整片森林里找
// (第 200 棵之后的卡也找得到 —— 前端翻过很多页后点卡 / 跳转靠它)。运行: npx tsx tests/duties-tree-page.test.ts
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailStore, DetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import type { RenderNames } from "../src/shared/room.js";
import { W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2));
const G = room("adhoc:many", [A, B]);
const N = 320;
for (let i = 0; i < N; i++) say(G, { author: A, kind: "ask", to: [B], text: "活" + i, origin: "tool" }, { now: Date.now() - (N - i) * 1000 });
const now = Date.now();
const store = { get: () => undefined, list: () => [] as DetailRecord[] } as unknown as DetailStore;
const NAMES: RenderNames = { nameOf: (w) => (w.id === A.id ? "alice" : "bob"), roomLabel: (r) => r };
const wizard = (target: string, name: string, u: string) => ({ target, name, uid: u, description: "", chat: "g", cwd: "/w", model: "m", cli: "claude", busy: false, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "" });
const facts: WorldFacts = {
  wizards: [wizard("chat:wrG#a", "alice", A.id), wizard("chat:wrG#b", "bob", B.id)], rooms: buildRoomFacts([G], NAMES),
  plans: [], schedules: [], chatNames: {}, names: { [A.id]: "alice", [B.id]: "bob" }, humanNames: {},
};
const routes = createChatRoutes(store, () => facts, undefined, { ids: () => [G.id], get: (id: string) => (id === G.id ? G : undefined) }, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
const get = (handler: SimpleHandler, query: string): Promise<any> => new Promise((resolve, reject) => {
  const res = { setHeader() {}, end: (b: string) => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } } } as unknown as ServerResponse;
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});
const keysOf = (r: any): string[] => r.tree.roots.map((n: any) => n.card.key);

const p1 = await get(routes.duties, "id=x&tree=1&limit=1&enrich=0&treeLimit=99999&treeOffset=0");
assert.equal(p1.tree.total, N, "total = 全部根数");
assert.equal(p1.tree.roots.length, 200, "单页封顶 200 (treeLimit=99999)");
const p2 = await get(routes.duties, "id=x&tree=1&limit=1&enrich=0&treeLimit=200&treeOffset=200");
assert.equal(p2.tree.roots.length, N - 200, "第二页是余下的");
const all = [...keysOf(p1), ...keysOf(p2)];
assert.equal(new Set(all).size, N, "两页不重不漏");

// keys=: 目标卡在第 200 棵之后 (第二页), 不带 treeLimit / 带 treeLimit=60 都得找得到 (回的是 details 精简地图)
const far = keysOf(p2)[50]!;   // 不取最末一张: 看板「开着」列 limit=1 恰是最老的那张, 会掩盖「树页内找不到」
for (const extra of ["", "&treeLimit=60", "&treeLimit=200"]) {
  const k = await get(routes.duties, "id=x&tree=1&limit=1&enrich=30&keys=" + encodeURIComponent(far) + extra);
  assert.ok(k.details && far in k.details, "keys 找得到第 200 棵之后的卡 (" + (extra || "无 treeLimit") + ")");
  assert.equal(k.tree, undefined, "keys 路径不回树");
}
console.log("duties-tree-page: 单页 ≤200 · offset 翻页不重不漏 · keys= 在整片森林里找 ok");
