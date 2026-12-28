// web 视图的登录闸与可见范围: 无登录一律拒绝; 登录人只看得到自己所在的 duty 链 (shared/view-scope.ts 纯函数 + shared/chat-http.ts 路由边界)。
//   链 = 人对 a 说话 → a 的回复 duty → a chat_ask b (for 着人的那句) → b 的 duty …, 顺 re / for 往下数。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type Authn, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailRecord, DetailStore, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import type { RenderNames } from "../src/shared/room.js";
import { chainScope, scopeFacts, scopeState, visibleTurnIds } from "../src/shared/view-scope.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), H1 = H("U1"), H2 = H("U2");

// ── 账本 ─────────────────────────────────────────────────────────────
const G = room("chat:wrG", [A, B, H1, H2]);
const r1 = say(G, { author: H1, kind: "say", text: "H1的需求", origin: "inbound" });
const x1 = say(G, { author: H2, kind: "say", text: "H2的需求", origin: "inbound" });
const r3 = say(G, { author: A, kind: "reply", text: "回H1", re: [r1.id], origin: "tool" });
const x2 = say(G, { author: A, kind: "reply", text: "回H2", re: [x1.id], origin: "tool" });
const z = say(G, { author: A, kind: "say", text: "无关群播", origin: "tool" });
const DM = room("dm:" + [A.id, B.id].sort().join("|"), [A, B]);
const k1 = say(DM, { author: A, kind: "ask", to: [B], text: "H1链上的活", for: r1.id, origin: "tool" });
const r2 = say(DM, { author: B, kind: "reply", text: "B做完H1的", re: [k1.id], origin: "tool" });
const k2 = say(DM, { author: A, kind: "ask", to: [B], text: "H2链上的活", for: x1.id, origin: "tool" });
const r4 = say(DM, { author: B, kind: "reply", text: "B做完H2的", re: [k2.id], origin: "tool" });
// 只有 H2 的 room: SECRET 成员 C 只在这里
const G2 = room("chat:wrH2", [C, H2]);
const s1 = say(G2, { author: H2, kind: "say", text: "SECRET-H2-ONLY", origin: "inbound" });
say(G2, { author: C, kind: "reply", text: "SECRET-C回话", re: [s1.id], origin: "tool" });
// 一条同时 re 两边的回复: 两边都可见, 祖先不连带
const both = say(G, { author: B, kind: "reply", text: "同时回两位", re: [r1.id, x1.id], origin: "tool" });

const ROOMS = [G, DM, G2];
const ids = (s: { msgs: { id: string }[] } | undefined): string[] => (s?.msgs ?? []).map((m) => m.id);

// ── 纯函数: 链集合 ───────────────────────────────────────────────────
const s1scope = chainScope(ROOMS, H1);
const s2scope = chainScope(ROOMS, H2);
assert.deepEqual([...(s1scope.rows.get(G.id) ?? [])].sort(), [r1.id, r3.id, both.id].sort(), "H1 在群里只有自己链上的行");
assert.deepEqual([...(s1scope.rows.get(DM.id) ?? [])].sort(), [k1.id, r2.id].sort(), "for 血缘跨 room: H1 的 ask 链落在 dm 里");
assert.equal(s1scope.rows.has(G2.id), false, "只出现在别人链上的 room 不出现");
assert.ok(!s1scope.who.has("wizard:" + C.id) && !s1scope.who.has("human:U2"), "链外成员 / 别的人不在可见成员里");
assert.ok(s1scope.who.has("wizard:" + A.id) && s1scope.who.has("wizard:" + B.id) && s1scope.who.has("human:U1"), "链上的成员 + 自己");
assert.deepEqual([...(s2scope.rows.get(G.id) ?? [])].sort(), [x1.id, x2.id, both.id].sort());
assert.ok(s2scope.rows.has(G2.id));
assert.ok(!s1scope.rows.get(G.id)!.has(z.id) && !s1scope.rows.get(G.id)!.has(x1.id), "没有 re / for 的群播与别人的话不在链上");
// 成员视角: 被点名 (to) 就在链上, 它的回复也是
const bScope = chainScope(ROOMS, B);
assert.ok(bScope.rows.get(DM.id)!.has(k1.id) && bScope.rows.get(DM.id)!.has(r2.id) && bScope.rows.get(DM.id)!.has(k2.id), "wizard 视角: 被点名的 ask + 自己的回复");
assert.ok(!bScope.rows.get(G.id)?.has(r1.id), "wizard 视角不向上溯源 (祖先不进链)");
assert.equal(chainScope(ROOMS, H("NOBODY")).rows.size, 0, "没说过话的人什么都看不到");

// ── 纯函数: 状态裁剪 ─────────────────────────────────────────────────
const gScoped = scopeState(G, s1scope)!;
assert.deepEqual(ids(gScoped).sort(), [r1.id, r3.id, both.id].sort());
assert.equal(gScoped.byId.has(x1.id), false);
assert.ok(![...gScoped.members.keys()].includes("human:U2"), "裁剪后的成员不含链外的人");
assert.equal(scopeState(G2, s1scope), undefined, "没有可见行的 room 整间不给");
assert.equal(gScoped.bindings.size, 0);
assert.deepEqual(visibleTurnIds([["t1", true], ["t1", true], ["t2", true], ["t2", false], ["t3", false]]), new Set(["t1"]), "轮里混着链外的行 → 整轮不给");

// ── 纯函数: 名册裁剪 ─────────────────────────────────────────────────
const now = Date.now();
const wizard = (target: string, name: string, u: string) => ({
  target, name, uid: u, description: "描述", chat: "群G", cwd: "/w", model: "m", cli: "codebuddy",
  busy: false, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "",
});
const NAMES: RenderNames = {
  nameOf: (w) => w.kind === "human" ? (w.id === "U1" ? "张一" : "李二") : w.id === A.id ? "alice" : w.id === B.id ? "bob" : "SECRET-C",
  roomLabel: (r) => r,
};
const facts: WorldFacts = {
  wizards: [wizard("chat:wrG#a", "alice", A.id), wizard("chat:wrG#b", "bob", B.id), wizard("chat:wrH2#c", "SECRET-C", C.id)],
  rooms: buildRoomFacts(ROOMS, NAMES),
  plans: [], schedules: [{ id: "sched1", owner: "chat:wrG#a", target: "chat:wrG#a", spec: "SECRET-SCHED" } as unknown as WorldFacts["schedules"][number]],
  chatNames: { "chat:wrG": "群G", "chat:wrH2": "SECRET-群" },
  names: { [A.id]: "alice", [B.id]: "bob", [C.id]: "SECRET-C", U1: "张一", U2: "李二" },
  humanNames: { "human:U1": "张一", "human:U2": "李二" },
};
const sf = scopeFacts(facts, { scope: s1scope, rooms: new Set([G.id, DM.id]), turnTargets: new Set() });
assert.deepEqual(sf.wizards.map((w) => w.name).sort(), ["alice", "bob"], "链外成员不在名册");
assert.equal(sf.schedules.length, 0, "日程不给");
assert.ok(!JSON.stringify(sf).includes("SECRET"), "名册 / 名字表 / 聊天名里没有链外的东西");
assert.ok(!("human:U2" in (sf.humanNames ?? {})));

// ── 路由边界 ─────────────────────────────────────────────────────────
const toolResult = (rowId: string, ts: number) => ({ t: "tool_result" as const, toolUseId: "u" + ts, body: JSON.stringify({ ok: true, id: rowId }), ts });
const turn = (id: string, target: string, rowIds: string[]): TurnDetailRecord => ({
  kind: "turn", id, createdAt: now - 3000, updatedAt: now, closed: true, target, sessionId: "s-" + id, userQuery: "q-" + id,
  items: [{ t: "tool_use", toolUseId: "u1", toolName: "chat_reply", toolInput: { text: "TOOLTXT-" + id }, ts: now - 2000 }, ...rowIds.map((r, i) => toolResult(r, now - 1000 + i))],
} as TurnDetailRecord);
const records: DetailRecord[] = [
  { kind: "chat", id: "tk", createdAt: now - 9000, target: "chat:wrG#a" } as DetailRecord,
  turn("tA-h1", "chat:wrG#a", [r3.id]),            // 只写了 H1 链上的行
  turn("tA-h2", "chat:wrG#a", [x2.id]),            // 只写了 H2 链上的行
  turn("tA-mix", "chat:wrG#a", [r3.id, x2.id]),    // 混着写 → 两边都不给
  turn("tB-h1", "chat:wrG#b", [r2.id]),
  turn("tC", "chat:wrH2#c", [s1.id]),
];
const store = { get: (id: string) => records.find((r) => r.id === id), list: () => records } as unknown as DetailStore;
const rooms = { ids: () => ROOMS.map((r) => r.id), get: (id: string) => ROOMS.find((r) => r.id === id) };
const COOKIES: Record<string, string> = { h1: "U1", h2: "U2", ghost: "NOBODY" };
const authn: Authn = (req) => { const c = /sess=(\w+)/.exec(String(req.headers.cookie ?? ""))?.[1]; const id = c ? COOKIES[c] : undefined; return id ? { who: { kind: "human", id } } : undefined; };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn });

const call = (handler: SimpleHandler, query: string, cookie?: string): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
  const res = { statusCode: 200, setHeader() {}, removeHeader() {}, end(b: string | Buffer) { try { resolve({ status: this.statusCode, body: JSON.parse(String(b)) }); } catch (e) { reject(e); } } } as unknown as ServerResponse;
  handler({ headers: cookie ? { cookie: "sess=" + cookie } : {} } as IncomingMessage, res, new URL("http://x/?" + query));
});

const run = async (): Promise<void> => {
  // 无登录: 每条数据路由一律 401 (票据有效也不行); 静态资源不受影响。
  const guarded: Array<[string, SimpleHandler, string]> = [
    ["world", routes.world, ""], ["room", routes.room, "&room=chat:wrG"], ["wizard", routes.wizard, "&role=alice"], ["turn", routes.turn, "&turn=tA-h1"],
    ["steps", routes.steps, "&turn=tA-h1"], ["tool", routes.tool, "&turn=tA-h1&use=u1"], ["transcript", routes.transcript, "&role=alice"], ["charter", routes.charter, "&role=alice"],
    ["search", routes.search, "&q=H1"], ["duties", routes.duties, ""], ["stats", routes.stats, ""],
  ];
  for (const [name, h, q] of guarded) {
    const r = await call(h, "id=tk" + q);
    assert.equal(r.status, 401, name + " 无凭证 → 401");
    assert.equal(r.body.login, true, name + " 回 login:true 让前端弹登录框");
    const bad = await call(h, "id=tk" + q, "nope");
    assert.equal(bad.status, 401, name + " 会话无效 → 401");
  }
  assert.equal((await call(routes.world, "id=nope", "h1")).status, 404, "已登录但票据无效 = 404 (票据仍是定位的前提)");
  assert.deepEqual((await routes.canView({ headers: {} } as IncomingMessage, new URL("http://x/?id=tA-h1"))), { ok: false, status: 401, error: "需要先登录 (在 IM 单聊里发 /chat 获取登录码)" });

  // H1: 只看得到自己链上的
  const rm = await call(routes.room, "id=tk&room=chat:wrG", "h1");
  assert.equal(rm.status, 200);
  assert.deepEqual(rm.body.msgs.map((m: { text: string }) => m.text).sort(), ["H1的需求", "回H1", "同时回两位"].sort(), "群里只有 H1 链上的行");
  assert.ok(!rm.body.members.some((m: { id: string }) => m.id === "U2"), "成员栏没有链外的人");
  assert.deepEqual((await call(routes.room, "id=tk&room=dm:" + [A.id, B.id].sort().join("|"), "h1")).body.msgs.map((m: { text: string }) => m.text).sort(),
    ["B做完H1的", "H1链上的活"].sort(), "dm 里人看不见的过程, 属于他发起的链就可见");
  assert.equal((await call(routes.room, "id=tk&room=chat:wrH2", "h1")).status, 404, "链外的 room 读不到");
  assert.equal((await call(routes.room, "id=tk&room=chat:wrG", "ghost")).status, 404, "没有任何链的人看不到任何 room");

  const w = await call(routes.world, "id=tk&role=alice", "h1");
  assert.equal(w.status, 200);
  assert.deepEqual(w.body.rooms.map((r: { id: string }) => r.id).sort(), [DM.id, G.id].sort());
  const targets = w.body.nodes.map((n: { target: string }) => n.target);
  assert.ok(!targets.includes("human:U2") && !targets.includes("chat:wrH2#c"), "世界里没有链外的人 / 成员: " + targets.join());
  assert.ok(targets.includes("human:U1") && targets.includes("chat:wrG#a") && targets.includes("chat:wrG#b"));
  assert.ok(!JSON.stringify(w.body).includes("SECRET"), "world 整包没有链外的字");

  const sr = await call(routes.search, "id=tk&q=H2", "h1");
  assert.equal(sr.body.msgs.length, 0, "搜索里没有别人链上的话");
  const sec = (await call(routes.search, "id=tk&q=SECRET", "h1")).body;
  assert.equal(sec.msgs.length + sec.rooms.length, 0, "按链外的字搜, 消息 / room / 成员都没有命中");
  assert.ok(!JSON.stringify({ ...sec, q: "" }).includes("SECRET"));
  assert.ok((await call(routes.search, "id=tk&q=H2", "h2")).body.msgs.length > 0, "H2 自己搜得到");

  const du = await call(routes.duties, "id=tk", "h1");
  assert.equal(du.status, 200);
  assert.ok(!JSON.stringify(du.body).includes("H2链上的活") && !JSON.stringify(du.body).includes("SECRET"), "看板没有别人链上的 duty");

  // 轮次 / 工具 / 宪章
  assert.equal((await call(routes.turn, "id=tk&turn=tA-h1", "h1")).status, 200, "链上的轮次可见");
  assert.equal((await call(routes.turn, "id=tk&turn=tB-h1", "h1")).status, 200);
  for (const t of ["tA-h2", "tA-mix", "tC"]) {
    assert.equal((await call(routes.turn, "id=tk&turn=" + t, "h1")).status, 404, t + " 不在 H1 的链上 → 404");
    assert.equal((await call(routes.steps, "id=tk&turn=" + t, "h1")).status, 404);
    assert.equal((await call(routes.tool, "id=tk&turn=" + t + "&use=u1", "h1")).status, 404, t + " 工具详情不给");
  }
  assert.equal((await call(routes.turn, "id=tk&turn=tA-h2", "h2")).status, 200, "H2 看得到它自己链上的轮次");
  assert.equal((await call(routes.turn, "id=tk&turn=tA-mix", "h2")).status, 404, "混着写的轮两边都不给");
  assert.equal((await call(routes.tool, "id=tk&turn=tA-h1&use=u1", "h1")).status, 200);
  const ch = await call(routes.charter, "id=tk&role=chat:wrH2%23c", "h1");
  assert.ok(ch.body.none || ch.body.role !== "chat:wrH2#c", "链外成员的宪章 / 视角不给 (退回登录人自己)");
  const wz = await call(routes.wizard, "id=tk&role=chat:wrH2%23c", "h1");
  assert.ok(!JSON.stringify(wz.body).includes("SECRET") && !/TOOLTXT-(tA-h2|tA-mix|tC)/.test(JSON.stringify(wz.body)), "按名指向链外成员, 名片 / 消息 / 过程里也没有它");
  const wa = await call(routes.wizard, "id=tk&role=alice", "h1");
  assert.equal(wa.status, 200);
  assert.ok(!/TOOLTXT-(tA-h2|tA-mix|tC)|H2的需求|回H2|无关群播|SECRET/.test(JSON.stringify(wa.body)), "可见成员的页面里也只有 H1 链上的轮次 / 行");
  assert.ok(JSON.stringify(wa.body).includes("回H1"), "自己链上的行在");
  assert.equal((await call(routes.transcript, "id=tk&role=alice", "h1")).body.available, false, "整个会话 transcript 跨链, 不给");
  const stats = await call(routes.stats, "id=tk&lanes=1", "h1");
  assert.equal(stats.status, 200);
  assert.equal(stats.body.lanes, undefined, "泳道逐个成员列全机活动, 不给");

  // 详情页闸
  assert.equal((await routes.canView({ headers: { cookie: "sess=h1" } } as IncomingMessage, new URL("http://x/?id=tA-h1"))).ok, true);
  const denied = await routes.canView({ headers: { cookie: "sess=h1" } } as IncomingMessage, new URL("http://x/?id=tA-h2"));
  assert.equal(denied.ok, false);
  assert.equal(!denied.ok && denied.status, 403);
  // 没配 access 的部署 = 一律拒绝, 不是放行
  const closed = createChatRoutes(store, () => facts, undefined, rooms);
  assert.equal((await call(closed.room, "id=tk&room=chat:wrG", "h1")).status, 401);
  // 读不到账本 (svr 没有 room 目录) = 算不出范围, 不给
  const noLedger = createChatRoutes(store, () => facts, undefined, undefined, undefined, undefined, undefined, { authn });
  assert.equal((await call(noLedger.world, "id=tk", "h1")).status, 503);
  console.log("web-view-scope ok");
};
run().catch((e) => { console.error(e); process.exit(1); });
