// web 视图的登录闸与可见范围: 无登录一律拒绝; 可见粒度是 room —— 登录人所在的 room ∪ 他的 duty 链走过的 room, 整间可见, 范围外一概不存在
// (shared/view-scope.ts 纯函数 + shared/chat-http.ts 路由边界)。
//   链 = 人对 a 说话 → a 的回复 duty → a chat_ask b (for 着人的那句) → b 的 duty …, 顺 re / for 往下数; 链只用来找 room。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type Authn, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailRecord, DetailStore, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import { applyOp, DAEMON, roomHash, type RenderNames } from "../src/shared/room.js";
import { chainRooms, scopeFacts, scopeStates, viewScope, visibleTurnIds } from "../src/shared/view-scope.js";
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
const G2 = room("chat:wrH2", [C, H2, A]);
const s1 = say(G2, { author: H2, kind: "say", text: "SECRET-H2-ONLY", origin: "inbound" });
const sc = say(G2, { author: C, kind: "reply", text: "SECRET-C回话", re: [s1.id], origin: "tool" });
// 轮次夹具要的行 (一轮只认「回包里第一次出现这个行 id」的那一轮, 所以每个轮次各用自己的行)
const m1 = say(G, { author: A, kind: "reply", text: "混写1", re: [r1.id], origin: "tool" });
const m2 = say(G, { author: A, kind: "reply", text: "混写2", re: [x1.id], origin: "tool" });
const c1 = say(G, { author: A, kind: "reply", text: "跨写G", re: [r1.id], origin: "tool" });
const c2 = say(G2, { author: A, kind: "reply", text: "SECRET-跨写G2", re: [s1.id], origin: "tool" });
// 一条同时 re 两边的回复: 两边都可见, 祖先不连带
const both = say(G, { author: B, kind: "reply", text: "同时回两位", re: [r1.id, x1.id], origin: "tool" });

// 只有 U3 在的房间: 成员即可见 (即使没说过话); 退出后仍可见 (永久)
const GM = room("chat:wrGM", [A, H("U3")]);
say(GM, { author: A, kind: "say", text: "只有U3在的房间", origin: "tool" });
const ROOMS = [G, DM, G2, GM];
const ids = (s: { msgs: { id: string }[] } | undefined): string[] => (s?.msgs ?? []).map((m) => m.id);

// ── 纯函数: 链涉及的 room / 可见 room 集合 ────────────────────────────
const set = (xs: Iterable<string>): string[] => [...xs].sort();
assert.deepEqual(set(chainRooms(ROOMS, H1)), set([G.id, DM.id]), "H1 的链: 群 + for 血缘落进的 dm (他不在 dm 里)");
assert.deepEqual(set(chainRooms(ROOMS, H2)), set([G.id, DM.id, G2.id]));
const v1 = viewScope(ROOMS, H1), v2 = viewScope(ROOMS, H2);
assert.deepEqual(set(v1.rooms), set([G.id, DM.id]), "可见 room = 所在 room ∪ 链涉及的 room");
assert.ok(!v1.rooms.has(G2.id) && !v1.rooms.has(GM.id), "别人的 room 不出现");
assert.deepEqual(set(v2.rooms), set([G.id, DM.id, G2.id]));
for (const k of ["wizard:" + A.id, "wizard:" + B.id, "human:U1", "human:U2"]) assert.ok(v1.who.has(k), "可见 room 里的成员 / 作者都在: " + k);
assert.ok(!v1.who.has("wizard:" + C.id) && !v1.who.has("human:U3"), "只出现在范围外 room 的人不在");
assert.ok(v2.who.has("wizard:" + C.id));
// 链只用来找 room: 成员视角 —— wizard 被点名的 dm / 自己所在的群
assert.deepEqual(set(viewScope(ROOMS, B).rooms), set([G.id, DM.id]));
// 成员即可见, 没说过话也行; 退出后仍可见 (everMembers, 永久)
assert.deepEqual(set(viewScope(ROOMS, H("U3")).rooms), [GM.id]);
applyOp(GM, { op: "leave", at: 9_000, room: GM.id, who: H("U3"), by: DAEMON });
assert.ok(!GM.members.has("human:U3") && viewScope(ROOMS, H("U3")).rooms.has(GM.id), "退出后仍可见");
assert.equal(viewScope(ROOMS, H("NOBODY")).rooms.size, 0, "不是成员、也没有链的人什么都看不到");
// 范围内的 room 整间原样给 (含别人的行), 范围外不给
const shown = scopeStates(ROOMS, v1);
assert.deepEqual(shown.map((x) => x.id).sort(), set([G.id, DM.id]));
assert.equal(shown.find((x) => x.id === G.id), G, "整间可见: 不再按行裁剪");
assert.equal(ids(shown.find((x) => x.id === G.id)).length, G.msgs.length);
assert.deepEqual(visibleTurnIds([["t1", true], ["t1", true], ["t2", true], ["t2", false], ["t3", false]]), new Set(["t1"]), "轮写进了范围外的 room → 整轮不给");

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
const sf = scopeFacts(facts, { scope: v1, rooms: v1.rooms, turnTargets: new Set() });
assert.deepEqual(sf.wizards.map((w) => w.name).sort(), ["alice", "bob"], "范围外成员不在名册");
assert.equal(sf.schedules.length, 0, "日程不给");
assert.ok(!JSON.stringify(sf).includes("SECRET"), "名册 / 名字表 / 聊天名里没有链外的东西");
assert.ok("human:U2" in (sf.humanNames ?? {}) && !("human:U3" in (sf.humanNames ?? {})), "同房间的人在, 范围外的人不在");

// ── 路由边界 ─────────────────────────────────────────────────────────
const toolResult = (rowId: string, ts: number) => ({ t: "tool_result" as const, toolUseId: "u" + ts, body: JSON.stringify({ ok: true, id: rowId }), ts });
const turn = (id: string, target: string, rowIds: string[]): TurnDetailRecord => ({
  kind: "turn", id, createdAt: now - 3000, updatedAt: now, closed: true, target, sessionId: "s-" + id, userQuery: "q-" + id,
  items: [{ t: "tool_use", toolUseId: "u1", toolName: "chat_reply", toolInput: { text: "TOOLTXT-" + id }, ts: now - 2000 }, ...rowIds.map((r, i) => toolResult(r, now - 1000 + i))],
} as TurnDetailRecord);
const records: DetailRecord[] = [
  { kind: "chat", id: "tk", createdAt: now - 9000, target: "chat:wrG#a" } as DetailRecord,
  turn("tA-h1", "chat:wrG#a", [r3.id]),            // 只写了 H1 链上的行
  turn("tA-h2", "chat:wrG#a", [x2.id]),            // 写进群里回 H2 的行: 群对两位都可见 → 都给
  turn("tA-mix", "chat:wrG#a", [m1.id, m2.id]),
  turn("tB-h1", "chat:wrG#b", [r2.id]),
  turn("tC", "chat:wrH2#c", [sc.id]),
  turn("tCross", "chat:wrG#a", [c1.id, c2.id]),    // 一半写进 H1 可见的群, 一半写进范围外的 room → H1 不给, H2 给
];
const store = { get: (id: string) => records.find((r) => r.id === id), list: () => records } as unknown as DetailStore;
const rooms = { ids: () => ROOMS.map((r) => r.id), get: (id: string) => ROOMS.find((r) => r.id === id) };
const COOKIES: Record<string, string> = { h1: "U1", h2: "U2", u3: "U3", ghost: "NOBODY" };
const authn: Authn = (req) => { const c = /sess=(\w+)/.exec(String(req.headers.cookie ?? ""))?.[1]; const id = c ? COOKIES[c] : undefined; return id ? { who: { kind: "human", id } } : undefined; };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn });

const call = (handler: SimpleHandler, query: string, cookie?: string): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
  const res = { statusCode: 200, setHeader() {}, removeHeader() {}, end(b: string | Buffer) { try { resolve({ status: this.statusCode, body: JSON.parse(String(b)) }); } catch (e) { reject(e); } } } as unknown as ServerResponse;
  handler({ headers: cookie ? { cookie: "sess=" + cookie } : {} } as IncomingMessage, res, new URL("http://x/?" + query));
});

const run = async (): Promise<void> => {
  // 无登录: 每条数据路由一律 401 (票据有效也不行); 静态资源不受影响。
  const guarded: Array<[string, SimpleHandler, string]> = [
    ["world", routes.world, ""], ["room", routes.room, "&room=chat:wrG"], ["wizard", routes.wizard, "&role=alice"],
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
  {
    const land = await call(routes.world, "id=nope", "h1");
    assert.equal(land.status, 200, "已登录但票据无效 = 落地到登录人自己的页面 (票据只定位不授权)");
    assert.ok(land.body.ok, "落地照给世界 (按 h1 的可见范围裁)");
  }
  assert.deepEqual((await routes.canView({ headers: {} } as IncomingMessage, new URL("http://x/?id=tA-h1"))), { ok: false, status: 401, error: "需要先登录 (在 IM 单聊里发 /chat 获取登录码)" });

  // H1: 所在的群整间可见 (含 H2 的行); 链走过的 dm 整间可见; 范围外的 room 不存在
  const texts = (r: { body: { msgs: { text: string }[] } }): string[] => r.body.msgs.map((m) => m.text).sort();
  const rm = await call(routes.room, "id=tk&room=chat:wrG", "h1");
  assert.equal(rm.status, 200);
  assert.deepEqual(texts(rm), ["H1的需求", "H2的需求", "回H1", "回H2", "同时回两位", "无关群播", "混写1", "混写2", "跨写G"].sort(), "H1 是群成员: 整个账本可见");
  assert.ok(rm.body.members.some((m: { id: string }) => m.id === "U2"), "同房间的人在成员栏");
  const DMID = "dm:" + [A.id, B.id].sort().join("|");
  assert.deepEqual(texts(await call(routes.room, "id=tk&room=" + DMID, "h1")), ["B做完H1的", "B做完H2的", "H1链上的活", "H2链上的活"].sort(),
    "他不在的 dm, 因链走过而整间可见 (含别的链的行)");
  assert.equal((await call(routes.room, "id=tk&room=chat:wrH2", "h1")).status, 404, "范围外的 room 读不到");
  assert.equal((await call(routes.room, "id=tk&room=chat:wrH2", "h2")).status, 200);
  assert.equal((await call(routes.room, "id=tk&room=chat:wrG", "ghost")).status, 404, "不是成员也没有链的人看不到任何 room");
  assert.equal((await call(routes.room, "id=tk&room=chat:wrGM", "u3")).status, 200, "成员即使没说过话也可见");
  assert.equal((await call(routes.room, "id=tk&room=chat:wrGM", "h1")).status, 404);

  const w = await call(routes.world, "id=tk&role=alice", "h1");
  assert.equal(w.status, 200);
  assert.deepEqual(w.body.rooms.map((r: { id: string }) => r.id).sort(), [DMID, G.id].sort());
  const targets = w.body.nodes.map((n: { target: string }) => n.target);
  assert.ok(!targets.includes("chat:wrH2#c") && !targets.includes("human:U3"), "世界里没有只在范围外 room 出现的人 / 成员: " + targets.join());
  assert.ok(targets.includes("human:U1") && targets.includes("human:U2") && targets.includes("chat:wrG#a") && targets.includes("chat:wrG#b"), "可见 room 里出现的成员都在");
  assert.ok(!JSON.stringify(w.body).includes("SECRET"), "world 整包没有范围外的字");
  assert.ok(JSON.stringify((await call(routes.world, "id=tk&role=alice", "h2")).body).includes("SECRET-群"), "H2 的世界里有它");

  const sr = await call(routes.search, "id=tk&q=H2", "h1");
  assert.ok(sr.body.msgs.length > 0, "可见 room 里别人的话搜得到");
  const sec = (await call(routes.search, "id=tk&q=SECRET", "h1")).body;
  assert.equal(sec.msgs.length + sec.rooms.length, 0, "按范围外的字搜, 消息 / room / 成员都没有命中");
  assert.ok(!JSON.stringify({ ...sec, q: "" }).includes("SECRET"));
  assert.ok((await call(routes.search, "id=tk&q=SECRET", "h2")).body.msgs.length > 0, "H2 自己搜得到");

  const du = await call(routes.duties, "id=tk", "h1");
  assert.equal(du.status, 200);
  assert.ok(!JSON.stringify(du.body).includes("SECRET"), "看板没有范围外 room 的 duty");

  // 轮次 / 工具 / 宪章: 轮写进的 room 全部可见才给
  for (const t of ["tA-h1", "tA-h2", "tA-mix", "tB-h1"]) assert.equal((await call(routes.steps, "id=tk&turn=" + t, "h1")).status, 200, t + " 写进的 room 都可见 → 可见");
  for (const t of ["tC", "tCross"]) {
    assert.equal((await call(routes.steps, "id=tk&turn=" + t, "h1")).status, 404, t + " 写进了范围外的 room → 404");
    assert.equal((await call(routes.steps, "id=tk&turn=" + t, "h1")).status, 404);
    assert.equal((await call(routes.tool, "id=tk&turn=" + t + "&use=u1", "h1")).status, 404, t + " 工具详情不给");
    assert.equal((await call(routes.steps, "id=tk&turn=" + t, "h2")).status, 200, t + " H2 的范围里全有 → 给");
  }
  assert.equal((await call(routes.steps, "id=tk&turn=tA-h1", "ghost")).status, 404, "没有任何 room 的人没有任何轮次");
  assert.equal((await call(routes.tool, "id=tk&turn=tA-h1&use=u1", "h1")).status, 200);
  const ch = await call(routes.charter, "id=tk&role=chat:wrH2%23c", "h1");
  assert.ok(ch.body.none || ch.body.role !== "chat:wrH2#c", "范围外成员的宪章 / 视角不给 (退回登录人自己)");
  const wz = await call(routes.wizard, "id=tk&role=chat:wrH2%23c", "h1");
  assert.ok(!JSON.stringify(wz.body).includes("SECRET") && !/TOOLTXT-(tC|tCross)/.test(JSON.stringify(wz.body)), "按名指向范围外成员, 名片 / 消息 / 过程里也没有它");
  const wa = await call(routes.wizard, "id=tk&role=alice", "h1");
  assert.equal(wa.status, 200);
  assert.ok(!/TOOLTXT-(tC|tCross)|SECRET/.test(JSON.stringify(wa.body)), "可见成员的页面里没有范围外 room 的轮次 / 行");
  assert.ok(JSON.stringify(wa.body).includes("回H2"), "可见 room 的行在 (整 room 可见)");
  assert.equal((await call(routes.transcript, "id=tk&role=alice", "h1")).body.available, false, "整个会话 transcript 跨 room, 不给");
  const stats = await call(routes.stats, "id=tk&lanes=1", "h1");
  assert.equal(stats.status, 200);
  assert.equal(stats.body.lanes, undefined, "泳道逐个成员列全机活动, 不给");

  // 详情页闸
  assert.equal((await routes.canView({ headers: { cookie: "sess=h1" } } as IncomingMessage, new URL("http://x/?id=tA-h1"))).ok, true);
  const denied = await routes.canView({ headers: { cookie: "sess=h1" } } as IncomingMessage, new URL("http://x/?id=tC"));
  assert.equal(denied.ok, false);
  assert.equal(!denied.ok && denied.status, 403);
  // 没配 access 的部署 = 一律拒绝, 不是放行
  const closed = createChatRoutes(store, () => facts, undefined, rooms);
  assert.equal((await call(closed.room, "id=tk&room=chat:wrG", "h1")).status, 401);
  // 读不到账本 (svr 没有 room 目录) = 算不出范围, 不给
  const noLedger = createChatRoutes(store, () => facts, undefined, undefined, undefined, undefined, undefined, { authn });
  assert.equal((await call(noLedger.world, "id=tk", "h1")).status, 503);

  // monitor 判断 detail: 共享 monitor 的一轮输入 (唤醒注入 / room_read 回包) 跨 room, 非全权查看者只给自己可见 room 的部分。
  {
    const M = W(uid(9));
    const GMon = room("chat:wrMon", [A, H1, M]);
    applyOp(GMon, { op: "join", at: 9_000, room: GMon.id, who: M, ord: GMon.nextOrd, via: "invite", by: DAEMON, role: "monitor" });
    const hm = say(GMon, { author: H1, kind: "say", text: "H1在监控群的话", origin: "inbound", monitor: true, wake: [M] } as never);
    const mon = [GMon, G2];
    const monTurn: DetailRecord = {
      kind: "turn", id: "tMon", createdAt: now - 3000, updatedAt: now, closed: true, target: "chat:wrMon#monitor", sessionId: "s-mon",
      userQuery: [`【监控群】#${roomHash(GMon.id)} 群`, `[${hm.id.split(".")[1]}] U1: H1在监控群的话`, "", `【机密群】#${roomHash(G2.id)} 群`, "[1] U2: SECRET-唤醒窗口里的别房话"].join("\n"),
      items: [
        { t: "tool_use", toolUseId: "ua", toolName: "mcp__corps__room_activate", toolInput: { re: hm.id }, ts: now - 2500 },
        { t: "tool_use", toolUseId: "ub", toolName: "mcp__corps__room_read", toolInput: { room: G2.id }, ts: now - 2400 },
        { t: "tool_result", toolUseId: "ub", body: "SECRET-room_read回包", ts: now - 2300 },
        { t: "tool_use", toolUseId: "uc", toolName: "mcp__corps__room_read", toolInput: { room: GMon.id }, ts: now - 2200 },
        { t: "tool_result", toolUseId: "uc", body: "OWN-room_read回包", ts: now - 2100 },
        { t: "tool_use", toolUseId: "ud", toolName: "mcp__corps__wizard_roster", toolInput: {}, ts: now - 2000 },
        { t: "tool_result", toolUseId: "ud", body: "SECRET-名册回包", ts: now - 1900 },
        { t: "tool_use", toolUseId: "ue", toolName: "mcp__corps__room_read", toolInput: { query: "SECRET" }, ts: now - 1800 },
        { t: "tool_result", toolUseId: "ue", body: "SECRET-全局搜索回包", ts: now - 1700 },
      ],
    } as TurnDetailRecord;
    const mrecs: DetailRecord[] = [{ kind: "chat", id: "tkm", createdAt: now - 9000, target: "chat:wrMon#a" } as DetailRecord, monTurn];
    const mstore = { get: (id: string) => mrecs.find((r) => r.id === id), list: () => mrecs } as unknown as DetailStore;
    const mrooms = { ids: () => mon.map((r) => r.id), get: (id: string) => mon.find((r) => r.id === id) };
    const mroutes = createChatRoutes(mstore, () => facts, undefined, mrooms, undefined, undefined, undefined, { authn });
    const r = await call(mroutes.room, "id=tkm&room=chat:wrMon", "h1");
    assert.equal(r.status, 200);
    const round = r.body.monitorRounds.find((x: { id: string }) => x.id === hm.id);
    assert.ok(round, "monitor 判决轮在");
    assert.ok(round.wakeInput.includes("H1在监控群的话"), "可见 room 的唤醒原文保留");
    assert.ok(!JSON.stringify(r.body.monitorRounds).includes("SECRET"), "范围外 room 的唤醒原文 / room_read / 名册 / 全局搜索回包都不出现");
    assert.deepEqual(round.extraInputs.map((x: { text: string }) => x.text), ["OWN-room_read回包"], "只留读了可见 room 的 room_read 回包");
  }
  // monitor 判断 detail · 一次性判决 (oneshot): perceive 记录按 re 配对 —— prompt 进 wakeInput, 模型原文 / 结局进 oneshot; 记录的 room 不可见就整份不给。
  {
    const M = W(uid(9));
    const GMon = room("chat:wrMon", [A, H1, M]);
    applyOp(GMon, { op: "join", at: 9_000, room: GMon.id, who: M, ord: GMon.nextOrd, via: "invite", by: DAEMON, role: "monitor" });
    const h1 = say(GMon, { author: H1, kind: "say", text: "第一句", origin: "inbound", monitor: true, wake: [M] } as never);
    applyOp(GMon, { op: "perceive", at: now - 2000, room: GMon.id, duty: h1.id, to: [A], asker: H1, by: M, why: "A 管" });
    const h2 = say(GMon, { author: H1, kind: "say", text: "第二句", origin: "inbound", monitor: true, wake: [M] } as never);
    applyOp(GMon, { op: "perceive", at: now - 1000, room: GMon.id, duty: h2.id, to: [A], asker: H1, by: DAEMON, why: "交 host" });
    const recs: DetailRecord[] = [
      { kind: "chat", id: "tkp", createdAt: now - 9000, target: "chat:wrMon#a" } as DetailRecord,
      { kind: "perceive", id: "perceive:" + h1.id, createdAt: now - 2000, target: "chat:wrMon#monitor", room: GMon.id, re: h1.id, input: "PROMPT-第一句", output: '{"to":["A"]}', outcome: "verdict", ms: 7100, model: "sonnet/medium" },
      { kind: "perceive", id: "perceive:" + h2.id, createdAt: now - 1000, target: "chat:wrMon#monitor", room: G2.id, re: h2.id, input: "SECRET-PROMPT", outcome: "host", why: "超时", ms: 60000 },
    ];
    const pstore = { get: (id: string) => recs.find((r) => r.id === id), list: () => recs } as unknown as DetailStore;
    const prooms = { ids: () => [GMon.id, G2.id], get: (id: string) => [GMon, G2].find((r) => r.id === id) };
    const proutes = createChatRoutes(pstore, () => facts, undefined, prooms, undefined, undefined, undefined, { authn });
    const r = await call(proutes.room, "id=tkp&room=chat:wrMon", "h1");
    assert.equal(r.status, 200);
    const r1 = r.body.monitorRounds.find((x: { id: string }) => x.id === h1.id);
    assert.equal(r1.wakeInput, "PROMPT-第一句", "prompt 原文作这一轮输入");
    assert.deepEqual(r1.oneshot, { outcome: "verdict", ms: 7100, output: '{"to":["A"]}', model: "sonnet/medium" });
    const r2 = r.body.monitorRounds.find((x: { id: string }) => x.id === h2.id);
    assert.ok(r2 && !r2.wakeInput && !r2.oneshot, "记录落在不可见 room: 整份不给");
    assert.ok(!JSON.stringify(r.body.monitorRounds).includes("SECRET"));
  }
  // 可见范围按账本单独记住 (chat-http visibleMemo / deriveMemo): 账本没动就复用; 有人把 H1 拉进新 room → 下一次请求就看得到,
  // 退出账本 (room 不在了) → 下一次就看不到 —— 不等快照变, 也不因记忆而漏 / 多给。
  {
    const has = (b: { rooms?: { id: string }[] }, id: string): boolean => (b.rooms ?? []).some((r) => r.id === id);
    const before = await call(routes.world, "id=tk", "h1");
    const NR = room("chat:wrNew", [A, H1]);
    say(NR, { author: A, kind: "say", text: "新拉的群", origin: "tool" });
    ROOMS.push(NR);
    const after = await call(routes.world, "id=tk", "h1");
    assert.ok(!has(before.body, NR.id) && has(after.body, NR.id), "账本多了 H1 所在的 room: 立刻可见");
    assert.ok(!has((await call(routes.world, "id=tk", "h2")).body, NR.id), "H2 不在里面: 仍不可见");
    ROOMS.pop();
    assert.ok(!has((await call(routes.world, "id=tk", "h1")).body, NR.id), "room 没了: 立刻不再出现");
  }
  console.log("web-view-scope ok");
};
run().catch((e) => { console.error(e); process.exit(1); });
