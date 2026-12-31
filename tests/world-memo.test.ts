// /api/world 整包缓存: 输入没变 → 复用 (at 不动); 带 since 且没变 → 只回 {unchanged}; 任何输入变了 → 重建且 etag 变。
// 重点是「不该命中时不命中」: seen 游标 (不占 seq) / 快照内容 / 视角 / 来源各自都要让缓存失效。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { gunzipSync } from "node:zlib";
import { createChatRoutes, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailStore, DetailRecord, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { stabilize } from "../src/shared/facts-stable.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import { applyOp, type RenderNames } from "../src/shared/room.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), H1 = H("U1");
const G = room("chat:wrG", [A, B, H1]);
say(G, { author: H1, kind: "say", text: "谁来搭把手", origin: "inbound" });

const now = Date.now();
const mkTicket = (id: string, src?: string): DetailRecord => ({ kind: "turn", id, createdAt: now - 1000, updatedAt: now, closed: true, ...(src ? { src } : {}),
  target: "chat:wrG#guide", sessionId: "s-" + id, userQuery: "hi", items: [{ t: "text", body: "hello", ts: now, final: true }] }) as TurnDetailRecord;
const tickets = [mkTicket("t1"), mkTicket("t-a", "daemon-a"), mkTicket("t-b", "daemon-b")];
const store = { get: (id: string) => tickets.find((t) => t.id === id), list: () => tickets } as unknown as DetailStore;

const wizard = (target: string, name: string, u: string) => ({
  target, name, uid: u, description: "描述", chat: "群G", cwd: "/w", model: "m", cli: "claude",
  busy: false, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "",
});
const NAMES: RenderNames = { nameOf: (w) => (w.kind === "human" ? "张三" : w.id === A.id ? "alice" : "bob"), roomLabel: (r) => r };
const mkFacts = (label: string): WorldFacts => ({
  wizards: [wizard("chat:wrG#guide", "alice", A.id), wizard("chat:wrG#worker", "bob", B.id)],
  rooms: buildRoomFacts([G], NAMES), plans: [], schedules: [], chatNames: { "chat:wrG": label },
  names: { [A.id]: "alice", [B.id]: "bob", U1: "张三" }, humanNames: { "human:U1": "张三" },
});
let facts = mkFacts("群G");
let factsCalls = 0;
// 来源 daemon-b 的快照与别人不同 (多 daemon 共 svr): 缓存按来源分区。
const factsB = mkFacts("B 的群名");
const rooms = { ids: () => [G.id], get: (id: string) => (id === G.id ? G : undefined) };
const routes = createChatRoutes(store, (src) => { factsCalls++; return src === "daemon-b" ? factsB : facts; }, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });

const get = (handler: SimpleHandler, query: string, gzip = false): Promise<any> => new Promise((resolve, reject) => {
  const hdr: Record<string, string> = {};
  const res = {
    statusCode: 200, headersSent: false,
    setHeader: (k: string, v: string) => { hdr[k.toLowerCase()] = v; }, removeHeader: (k: string) => { delete hdr[k.toLowerCase()]; },
    end: (body: string | Buffer) => { try { resolve({ ...JSON.parse((hdr["content-encoding"] === "gzip" ? gunzipSync(body as Buffer) : body).toString()), __gz: hdr["content-encoding"] === "gzip" }); } catch (e) { reject(e); } },
  } as unknown as ServerResponse;
  (res as unknown as { req: unknown }).req = { headers: gzip ? { "accept-encoding": "gzip" } : {} };
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});
const world = (q: string, gzip = false) => get(routes.world, q, gzip);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const run = async (): Promise<void> => {
  // 1. 首次: 全量, 带 etag
  const w1 = await world("id=t1&role=alice");
  assert.equal(w1.ok, true);
  assert.ok(w1.etag && typeof w1.etag === "string", "回包带 etag");
  assert.equal(w1.rooms.length, 1);
  // unreadBy: 每个 wizard 成员各自的未读数 (与 unread 同口径, 但不随查看 role 变) —— 聊天列表每一行按自己的成员取, 不用点开切视角。
  assert.deepEqual(w1.rooms[0].unreadBy, { [A.id]: 1, [B.id]: 1 }, "unreadBy: 张三说了一句, 两个 wizard 成员各 1 条未读");

  // 2. 输入没变: 整包复用 (at 不动 = 没有重建)
  await sleep(15);
  const w2 = await world("id=t1&role=alice");
  assert.equal(w2.at, w1.at, "命中缓存: at 不变");
  assert.equal(w2.etag, w1.etag);

  // 3. since = 当前 etag → 只回 unchanged, 没有 rooms / nodes
  const u = await world("id=t1&role=alice&since=" + encodeURIComponent(w1.etag));
  assert.deepEqual(u, { ok: true, unchanged: true, etag: w1.etag, __gz: false });
  // 旧前端不带 since → 仍是全量
  assert.equal((await world("id=t1&role=alice")).rooms.length, 1);
  // since 对不上 → 全量
  assert.equal((await world("id=t1&role=alice&since=nope")).rooms.length, 1);

  // 4. gzip 路径 (异步压缩): 与未压缩同一份内容; 压好的字节存回缓存, 第二次直接发
  const plain = await world("id=t1&role=alice");
  const z1 = await world("id=t1&role=alice", true);
  assert.equal(z1.__gz, true, "收 gzip 的客户端拿压缩体");
  const { __gz: _a, ...zBody } = z1; const { __gz: _b, ...pBody } = plain;
  assert.deepEqual(zBody, pBody, "压缩与否内容一致");
  assert.equal((await world("id=t1&role=alice", true)).etag, z1.etag, "压好的字节存回缓存, 再取一致");
  // 5. seen 游标不占 seq, 但会改 unread: 缓存必须失效
  const before = (await world("id=t1&role=alice")).rooms[0].unread;
  applyOp(G, { op: "seen", at: now, room: G.id, who: A, seq: G.seq });
  assert.ok(G.rev !== undefined && G.rev > 0, "applyOp 累计 rev");
  const w3 = await world("id=t1&role=alice");
  assert.notEqual(w3.etag, w1.etag, "seen 之后 etag 变 (unread 变了)");
  assert.ok(w3.rooms[0].unread <= before);
  assert.equal(w3.rooms[0].unreadBy[A.id], undefined, "alice 的 seen 推进后它自己的 unreadBy 项消失");
  assert.equal(w3.rooms[0].unreadBy[B.id], 1, "bob 的未读不受 alice 的 seen 影响");
  assert.equal((await world("id=t1&role=alice&since=" + encodeURIComponent(w1.etag))).unchanged, undefined, "旧 etag 不再判没变");

  // 6. 新消息 → 失效
  say(G, { author: H1, kind: "say", text: "再来一句", origin: "inbound" });
  const w4 = await world("id=t1&role=alice");
  assert.notEqual(w4.etag, w3.etag);

  // 7. 快照内容变了 (新对象, 内容不同) → 失效; 内容相同的新对象 (stabilize 之后) → 仍命中
  facts = mkFacts("改名了");
  const w5 = await world("id=t1&role=alice");
  assert.notEqual(w5.etag, w4.etag);
  assert.equal(w5.chatNames["chat:wrG"], "改名了");
  await sleep(15);
  facts = stabilize(facts, mkFacts("改名了"));
  const same = facts;
  facts = stabilize(same, mkFacts("改名了"));
  assert.equal(facts, same, "内容相同 → 沿用旧对象");
  const w6 = await world("id=t1&role=alice");
  assert.equal(w6.at, w5.at, "内容相同的新快照不触发重建");

  // 8. 视角 / 来源各有各的缓存, 互不串
  const wb = await world("id=t1&role=bob");
  assert.notEqual(wb.self, w6.self, "不同视角不复用");
  const wa = await world("id=t-a&role=alice");
  const wc = await world("id=t-b&role=alice");
  assert.equal(wa.chatNames["chat:wrG"], "改名了");
  assert.equal(wc.chatNames["chat:wrG"], "B 的群名", "来源 b 不拿 a 的缓存");
  assert.notEqual(wa.etag, wc.etag);
  // 缓存回来还是各自的视角
  assert.equal((await world("id=t1&role=alice")).self, w6.self);
  // 同一视角的不同写法 (名字 / target / 大小写) 共用一份: 键是 pickRole 解析后的 self, 不是原始 role 串
  const byTarget = await world("id=t1&role=" + encodeURIComponent("chat:wrG#guide"));
  const byFold = await world("id=t1&role=Alice");
  assert.equal(byTarget.self, w6.self);
  assert.equal(byTarget.at, w6.at, "role=<target> 命中 role=alice 的缓存");
  assert.equal(byFold.at, w6.at, "role=Alice 命中同一份");
  // 解析不出的 role 退回票据落点 = 与它同一视角, 也共用
  const lost = await world("id=t1&role=nobody");
  assert.equal(lost.self, "chat:wrG#guide");
  assert.equal(lost.at, w6.at, "退回落点的视角共用缓存");

  // 9. 分段省略: 内容变了但某些大块没变 → have 对得上的块不再传, same 点名; 对不上 / 认不得的照传
  const base = await world("id=t1&role=alice");
  assert.deepEqual(Object.keys(base.tags).sort(), ["names", "nodes", "plans", "rooms", "uidTargets"]);
  const haveAll = Object.entries(base.tags).map(([k, v]) => k + ":" + v).join(",");
  const same0 = await world("id=t1&role=alice&have=" + encodeURIComponent(haveAll));
  assert.deepEqual([...same0.same].sort(), ["names", "nodes", "plans", "rooms", "uidTargets"], "什么都没变: 五块都省");
  assert.equal(same0.rooms, undefined);
  assert.equal(same0.etag, base.etag);
  assert.equal(same0.chatNames["chat:wrG"], "改名了", "小字段永远带");
  // 只让 wizard 的活动时间变 (节点变, room / plans / names 不变)
  facts = { ...facts, wizards: facts.wizards.map((w, i) => (i === 0 ? { ...w, lastActivity: w.lastActivity + 5_000, summary: "又干了点活" } : w)) };
  const part = await world("id=t1&role=alice&have=" + encodeURIComponent(haveAll));
  assert.notEqual(part.etag, base.etag);
  assert.ok(part.nodes, "变了的块照传");
  assert.ok(!part.same.includes("nodes"));
  assert.deepEqual([...part.same].sort(), ["names", "plans", "rooms", "uidTargets"].filter((k) => base.tags[k] === part.tags[k]).sort());
  assert.ok(part.same.includes("rooms") && part.rooms === undefined, "room 没变就不重传");
  // 老前端 (不带 have) 与 have 对不上 / 带了不认识的键: 全量
  const full = await world("id=t1&role=alice");
  assert.ok(full.rooms && full.nodes && full.plans && full.uidTargets && full.names && full.same === undefined);
  const bad = await world("id=t1&role=alice&have=rooms:zzz,bogus:1,nodes");
  assert.ok(bad.rooms && bad.nodes && bad.same === undefined);
  // 压缩体的分档缓存: 同一变体二次取一致
  assert.equal((await world("id=t1&role=alice&have=" + encodeURIComponent(haveAll), true)).etag, part.etag);
  assert.equal((await world("id=t1&role=alice&have=" + encodeURIComponent(haveAll), true)).etag, part.etag);

  // 10. 计数: 一串命中的请求不会让前面的内容走样 (etag 对同一输入稳定)
  const e = (await world("id=t1&role=alice")).etag;
  for (let i = 0; i < 3; i++) assert.equal((await world("id=t1&role=alice")).etag, e);
  assert.ok(factsCalls > 0);
  console.log("world-memo ok");
};
run().catch((e) => { console.error(e); process.exit(1); });
