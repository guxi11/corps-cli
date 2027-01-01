// rolepage 的 DOM 验收: 侧栏列表 / 右栏 / 过程框等交互 (关系图已删)。
//
// 起一个本地 http 服务 (fixture 的 /api/* + 真实的 web/chat.js), 用 playwright 打开 /role。
// 不碰线上 daemon / svr, 不改仓库依赖:
// playwright 不在 node_modules 里就跳过 (跑法: NODE_PATH=<任意装了 playwright 的 node_modules> node tests/room-graph.dom.mjs)。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { demoChannelWorld } from "./fixture-channel-world.mjs";
import { idbDel, idbFirst, until } from "./support/web-idb.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** playwright 不是本仓库的依赖 (rolepage 的运行环境用不到它): 本机装了就直接用, 否则跳过。
 *  装了但在别处时给 WZ_PLAYWRIGHT_DIR=<那份 node_modules>。 */
const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) {
  console.log("room-graph.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
// 与线上同一份脚本: chat-render 的 chatScript() = 注入的 WZ (发言头原子 + 档位 emoji) + web/chat.js —— chat.js 取默认头像 / 图例 emoji 要靠 WZ.tierEmoji,
// 单读 web/chat.js 会缺它。chatScript 是 TS, 借 tsx 跑一次拿正文 (tsx 与 playwright 同是 devDependency)。
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

// ── fixture 负载 (与 tests/room-view-api.test.ts 同形) ─────────────────
const A = "w" + "1".padStart(12, "0"), B = "w" + "2".padStart(12, "0");
const G = "chat:wrG", DM = "dm:" + [A, B].sort().join("|");
const who = (kind, id) => ({ kind, id });
// 服务端下发的 room 分类 (shared/room-class.ts) 的夹具版: 旧 kind 值 → { kind(语义), transport, kindLabel, kindShort }。
const SEM = {
  "wecom-group": { kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群" },
  "wecom-dm": { kind: "direct", transport: "wecom", kindLabel: "企微单聊", kindShort: "单聊" },
  "topic-post": { kind: "thread", transport: "wecom", kindLabel: "帖子", kindShort: "帖子" },
  channel: { kind: "container", transport: "wecom", kindLabel: "频道", kindShort: "群" },
  dm: { kind: "dm", kindLabel: "成员两人会话", kindShort: "room" },
  adhoc: { kind: "adhoc", kindLabel: "临时多人 room", kindShort: "room" },
};
const roomFact = (id, kind, members, host, at = T0 + 5000) => ({ id, ...SEM[kind], title: "", bound: id === G, host, members, openDuties: 0, last: { seq: 1, at } });
// 时间用「刚才」; 下面另一间 3 天前的 room 也在列表里 (不再有时间窗筛选)。
const T0 = Date.now() - 60_000;
const msgs = [
  { id: "aa000001.1", seq: 1, at: T0 + 1000, room: G, author: who("human", "U1"), authorName: "张三", ord: 3, speak: "human", kind: "say", text: "谁来搭把手", origin: "inbound", wakeTo: [who("wizard", A)] },
  { id: "aa000001.2", seq: 2, at: T0 + 2000, room: G, author: who("wizard", A), authorName: "alice", ord: 1, speak: "member", kind: "reply", text: "我来", to: undefined, re: ["aa000001.1"], status: "done", origin: "tool", turn: "t1" },
  { id: "aa000001.3", seq: 3, at: T0 + 3000, room: G, author: who("wizard", A), authorName: "alice", ord: 1, speak: "member", kind: "ask", text: "查一下配置", to: [who("wizard", B)], origin: "tool", turn: "t1" },
  { id: "aa000001.4", seq: 4, at: T0 + 4000, room: G, author: who("wizard", B), authorName: "bob", ord: 2, speak: "member", kind: "reply", text: "查完了", re: ["aa000001.3"], status: "done", origin: "tool", turn: "t2" },
  { id: "bb000002.1", seq: 1, at: T0 + 5000, room: DM, author: who("wizard", B), authorName: "bob", ord: 2, speak: "member", kind: "say", text: "私聊一句", origin: "tool", turn: "t2" },
];
const HM = "user:U1";
const OLD = "chat:wrOld";   // 3 天前有动静: 时间筛选已去掉 (128a4cb8), 不再按窗口剔除, 列表里照常画
const ROOMS = [
  roomFact(G, "wecom-group", [
    { who: who("wizard", A), name: "alice", via: "founder", since: 1, ord: 1, host: true },
    { who: who("wizard", B), name: "bob", via: "invite", since: 2, ord: 2, host: false },
    { who: who("human", "U1"), name: "张三", via: "inbound", since: 3, ord: 3, host: false },
  ], who("wizard", A)),
  { ...roomFact(DM, "dm", [
    { who: who("wizard", A), name: "alice", via: "founder", since: 4, ord: 1, host: true },
    { who: who("wizard", B), name: "bob", via: "invite", since: 5, ord: 2, host: false },
  ], who("wizard", A)), firstAsk: "私聊一句" },
  roomFact(OLD, "wecom-group", [
    { who: who("human", "U2"), name: "李四", via: "inbound", since: 6, ord: 1, host: false },
  ], undefined, T0 - 3 * 86400000),
];
// 对话列表的顶层来自 duty 树: 用例要在列表里看到某些 room, 给 globalThis.__tree = treeOf([room id…]) (每个 room 一棵单卡树, 处理人 alice, 未收口)。
const treeOf = (ids) => ids.map((id) => ({ card: { key: "k:" + id, msg: "k." + id, room: id, holder: who("wizard", A), holderName: "alice", title: "t " + id, openedAt: T0, blocker: "running" }, children: [], summary: "running", descendants: 0, closed: 0 }));
// 成员「全部 rooms」标题项数 = 名册里 ta 在座的 room 数 (夹具基线 + 后补进 ROOMS 的 HM / adhoc:three / DM2 + 用例的 __extraRooms; 组合视图的 memberAllRooms 同口径), 别写死 2。
const memberRoomCount = (uid) => [...ROOMS, ...(globalThis.__extraRooms || [])].filter((r) => (r.members || []).some((m) => m.who && m.who.id === uid)).length;
const LAST_AT = { [A]: T0 + 3000, [B]: T0 + 4000, U1: T0 + 1000 };   // 每成员最近发言 (服务端 lastSaidAt)
const memberViews = ROOMS[0].members.map((m) => ({ id: m.who.id, kind: m.who.kind, name: m.name, label: m.name, via: m.via, ord: m.ord, since: m.since, host: m.host, lastAt: LAST_AT[m.who.id] }));
// 待交代: alice 问 bob 的一条 (服务端 dutyFacts: holderName / summary 为只读展示字段)
const DUTIES = [{ key: "aa000001.3@wizard:" + B, msg: "aa000001.3", seq: 3, kind: "ask", at: T0 + 3000, asker: who("wizard", A), askerName: "alice", holder: who("wizard", B), holderName: "bob", slot: "wizard:" + B, summary: "查一下配置", title: "查一下配置", last: { status: "progress", seq: 4 } }];
const WORLD = {
  ok: true, at: Date.now(), base: G, self: "chat:wrG#guide",
  rooms: ROOMS,   // 用例想加 room / 节点: 给 globalThis.__extraRooms / __extraNodes (见 /api/world), 不动这份基线
  uidTargets: { [A]: "chat:wrG#guide", [B]: "chat:wrG#worker" },
  nodes: [
    { target: "chat:wrG#guide", kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群G", cwd: "/w/wezard", busy: false, alive: true, lastTs: T0 + 4000, rels: [] },
    { target: "chat:wrG#worker", kind: "wizard", uid: B, name: "bob", label: "bob", base: G, tag: "worker", chat: "群G", busy: false, alive: true, cacheCold: true, lastTs: T0 + 5000, rels: [] },
    { target: "human:U1", kind: "human", name: "张三", label: "👤", base: "", tag: "", chat: "", busy: false, alive: false, lastTs: T0 + 1000, rels: [] },
  ],
  plans: [], schedules: [],
  chatNames: { [G]: "群G", [OLD]: "老群" }, names: { [A]: "alice", [B]: "bob", U1: "张三", U2: "李四" }, humanNames: { "human:U1": "张三", "human:U2": "李四" },
  degraded: false,
};
// 服务端 wireMsg 给的 reQuote (见 tests/re-quote.test.ts): .4 答 .3 (第一条) + .1 + 一条查不到的。
const reQuoteOf = (m) => m.id === "aa000001.4" ? [
  { id: "aa000001.3", author: who("wizard", A), authorName: "alice", snippet: "查一下配置", at: T0 + 3000, room: G },
  { id: "aa000001.1", author: who("human", "U1"), authorName: "张三", snippet: "谁来搭把手", at: T0 + 1000, room: G },
  { id: "zz000000.404", missing: true },
] : undefined;
const ROOM = { ok: true, at: Date.now(), room: ROOMS[0], label: "群G", members: memberViews, duties: DUTIES, createdAt: T0, msgs: msgs.filter((m) => m.room === G).map((m) => (reQuoteOf(m) ? { ...m, reQuote: reQuoteOf(m) } : m)), total: 4,
  // 过程块 (与消息解耦, 前端只画当前 member 的): alice 的 t1 在它那句之前, bob 的 t2 在 alice 的视角下不画。
  procs: [{ turn: "t1", who: A, at: T0 + 1500, to: T0 + 2000, line: "3 步 · 读 1 · 改 1 · 跑 1" }, { turn: "t2", who: B, at: T0 + 3500, to: T0 + 4000, line: "1 步 · 读 1" }] };
// 搜索的服务端口径在 room-view-api.test.ts 验; 这里只验前端: 面板画得出三组、点一条消息能落到那一行。
const SEARCH = (q) => ({
  ok: true, q,
  rooms: q.includes("群") ? [{ id: G, ...SEM["wecom-group"], name: "群G", group: true, preview: "bob: 查完了", lastAt: T0 + 4000, members: 3 }] : [],
  members: [],
  msgs: q.includes("配置") ? [{ id: "aa000001.3", room: G, roomName: "群G", roomKind: "wecom-group", group: true, author: who("wizard", A), authorName: "alice", toNames: ["bob"], at: T0 + 3000, snippet: "查一下配置", hits: 1 }] : [],
  msgTotal: q.includes("配置") ? 1 : 0,
});
const wizardOf = (role, card) => {
  // 人的名片 (role-view.ts: human:<userid> 解析到它自己, kind human): 没有 uid / session / 宪章。
  if (/^human:/.test(role)) {
    const nm = role === "human:U2" ? "李四" : "张三";
    return { ok: true, at: Date.now(), role: { id: role, kind: "human", name: nm, label: "👤", description: "", clones: [], spawns: [], alive: false, busy: false },
      uid: "", ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, ...(card ? {} : { all: false, msgs: [], total: 0, rooms: ROOMS }) };
  }
  const isBob = /worker|bob/.test(role), isSam = /#sam$/.test(role);   // sam: 窄屏标题用例的长名成员
  const id = isSam ? "chat:wrG#sam" : isBob ? "chat:wrG#worker" : "chat:wrG#guide";
  const name = isSam ? "SamDavis0" : isBob ? "bob" : "alice";
  const full = { ok: true, at: Date.now(), role: { id, kind: "wizard", name, label: name, description: name + " 的职责", cwd: "/w/" + name, model: "m", bornAt: 1, chat: "群G", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
    uid: isSam ? "w" + "7".padStart(12, "0") : isBob ? B : A, ledger: true, sessions: [{ sessionId: "s1", start: T0, end: 0, turns: 2, lastTs: T0 + 4000 }], session: "all", all: false,
    msgs: (globalThis.__wizMsgs || msgs.concat(globalThis.__wizExtraMsgs || [])).map((m) => ({ ...m, roomLabel: m.room === G ? "群G" : DM })), total: (globalThis.__wizMsgs || msgs.concat(globalThis.__wizExtraMsgs || [])).length, rooms: ROOMS, plans: [], schedules: [], stats: globalThis.__stats,
    ...(globalThis.__wizStream ? { stream: globalThis.__wizStream } : {}),
    charter: { tokens: 1234, at: T0 },
    ...(globalThis.__doing ? { doing: globalThis.__doing } : {}),
    ...(globalThis.__landing ? { landingRoom: globalThis.__landing } : {}),
    ...(globalThis.__debts ? { debts: globalThis.__debts } : {}),
    ...(globalThis.__graph ? { graph: globalThis.__graph } : {}) };
  if (!card) return full;
  // card=1: 只回名片 (与 shared/chat-http.ts 一致: 不带 msgs / total / rooms / stream)。
  const { msgs: _m, total: _t, rooms: _r, all: _a, stream: _s, ...rest } = full;
  return rest;
};

const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send0 = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  // 慢回包 (globalThis.__delay ms): 模拟远端 svr, 请求在路上的那段时间里用户还在滚。
  const send = u.pathname === "/api/room" && globalThis.__delay ? (type, body) => { globalThis.__reqs = (globalThis.__reqs || 0) + 1; setTimeout(() => send0(type, body), globalThis.__delay); } : send0;
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") {
    // 名册缺席 (svr 刚重启): 回包 degraded, 名字全是 id。
    if (globalThis.__degrade) return send("application/json", JSON.stringify({ ...WORLD, degraded: true, names: {}, chatNames: {}, nodes: WORLD.nodes.map((n) => ({ ...n, name: n.target })) }));
    // __channels / __world: 频道框用例 (见「频道框」一节) 补 channels 与名字表。
    return send("application/json", JSON.stringify({ ...WORLD, rooms: [...WORLD.rooms.map((r) => (globalThis.__ball && r.id === G ? { ...r, ball: globalThis.__ball, openDuties: 3 } : globalThis.__webMerged && r.id === G ? { ...r, merged: Object.keys(globalThis.__webMerged) } : r)), ...(globalThis.__extraRooms || [])], webMerged: globalThis.__webMerged || {}, nodes: [...WORLD.nodes, ...(globalThis.__extraNodes || [])],
      channels: globalThis.__channels || [],
      ...(globalThis.__world ? { uidTargets: { ...WORLD.uidTargets, ...globalThis.__world.uidTargets }, chatNames: { ...WORLD.chatNames, ...globalThis.__world.chatNames }, names: { ...WORLD.names, ...globalThis.__world.names }, humanNames: { ...WORLD.humanNames, ...globalThis.__world.humanNames } } : {}) }));
  }
  if (u.pathname === "/api/room") {
    // __roomOnly = { members, msgs }: 整间 room 换成这套成员 / 消息 (current member 兜底用例: 纯人 room)。
    if (globalThis.__roomOnly) return send("application/json", JSON.stringify({ ...ROOM, at: Date.now(), members: globalThis.__roomOnly.members, msgs: globalThis.__roomOnly.msgs, duties: [] }));
    // 滚动测试: 一百多条消息, 每次回包最后一条的正文都变 (模拟进行中的一轮 / 新消息), 逼 detail 每 4s 真重渲染一次。
    if (globalThis.__bulk) {
      const base = msgs.filter((m) => m.room === G)[0];
      const many = Array.from({ length: 120 }, (_, i) => ({ ...base, id: "bb" + String(i).padStart(6, "0") + ".1", seq: 100 + i, text: "第 " + i + " 条消息 ".repeat(8) + (i === 119 ? " v" + (globalThis.__bulk++) : "") }));
      return send("application/json", JSON.stringify({ ...ROOM, at: Date.now(), msgs: many, total: 120 }));
    }
    // 用例想让某些成员「窗口外才发过言」: globalThis.__staleMembers = [成员 id …] (lastAt 改成 3 天前)
    if (globalThis.__staleMembers) return send("application/json", JSON.stringify({ ...ROOM, members: ROOM.members.map((m) => globalThis.__staleMembers.includes(m.id) ? { ...m, lastAt: T0 - 3 * 86400000 } : m) }));
    // 用例要群公告: globalThis.__notice = 文字 (服务端把它放在 room 快照里)。
    if (globalThis.__notice) return send("application/json", JSON.stringify({ ...ROOM, room: { ...ROOM.room, notice: globalThis.__notice } }));
    // P4e: __live = 线程底部「正在」指示的数据 (room 快照里的 live[])。
    if (globalThis.__live) return send("application/json", JSON.stringify({ ...ROOM, at: Date.now(), live: globalThis.__live }));
    // P4c: __extraMsgs = 追加到群 G 的消息行 (自带 duties / reQuote / status)。
    if (globalThis.__extraMsgs) return send("application/json", JSON.stringify({ ...ROOM, msgs: [...ROOM.msgs, ...globalThis.__extraMsgs] }));
    // P4a: __duties = 追加的开着的 duty (带 title / ball); __closedMarks = 挂在某条消息上的关账标 {msgId: [CloseMark]}。
    // 跳转滚动用例: __scrollMsgs = 长消息流 (room G); __scrollGraph = 给这间 room 的依赖树 (点卡跳回本 room)。
    if (globalThis.__scrollMsgs) return send("application/json", JSON.stringify({ ...ROOM, at: Date.now(), msgs: globalThis.__scrollMsgs, total: globalThis.__scrollMsgs.length, ...(globalThis.__scrollGraph ? { graph: globalThis.__scrollGraph, duties: DUTIES } : {}) }));
    // __roomGraph = 服务端 /api/room 的 graph (room 模式右栏的依赖树数据); 不给 = 老 daemon (前端用 duties 事实合成)。
    if (globalThis.__roomGraph) return send("application/json", JSON.stringify({ ...ROOM, graph: globalThis.__roomGraph, duties: [...DUTIES, ...(globalThis.__duties || [])],
      msgs: ROOM.msgs.map((m) => ({ ...m, ...((globalThis.__closedMarks || {})[m.id] ? { closed: globalThis.__closedMarks[m.id] } : {}), ...((globalThis.__dutyMarks || {})[m.id] ? { duties: globalThis.__dutyMarks[m.id] } : {}) })) }));
    if (globalThis.__duties || globalThis.__closedMarks || globalThis.__dutyMarks) return send("application/json", JSON.stringify({ ...ROOM, duties: [...DUTIES, ...(globalThis.__duties || [])],
      msgs: ROOM.msgs.map((m) => ({ ...m, ...((globalThis.__closedMarks || {})[m.id] ? { closed: globalThis.__closedMarks[m.id] } : {}), ...((globalThis.__dutyMarks || {})[m.id] ? { duties: globalThis.__dutyMarks[m.id] } : {}) })) }));
    return send("application/json", JSON.stringify(ROOM));
  }
  if (u.pathname === "/api/wizard" && u.searchParams.get("card") === "1" && globalThis.__cardDelay) { globalThis.__cardReqs = (globalThis.__cardReqs || 0) + 1; return setTimeout(() => send0("application/json", JSON.stringify(wizardOf(u.searchParams.get("role") || "", true))), globalThis.__cardDelay); }
  if (u.pathname === "/api/wizard" && u.searchParams.get("card") !== "1" && globalThis.__wizDelay) return setTimeout(() => send0("application/json", JSON.stringify(wizardOf(u.searchParams.get("role") || ""))), globalThis.__wizDelay);
  if (u.pathname === "/api/wizard") {
    const w = wizardOf(u.searchParams.get("role") || "", u.searchParams.get("card") === "1");
    // __landRows: 已落账的人话行 (发话后「轮询到真行」)
    return send("application/json", JSON.stringify(w.msgs && globalThis.__landRows ? { ...w, msgs: [...w.msgs, ...globalThis.__landRows] } : w));
  }
  // P3: 过程在右栏, 数据是结构化的 /api/steps (一步一行); 步骤正文仍走 /api/tool 懒加载。
  // treeRooms= (按 room 补树): __treeByRooms(rooms) 给那几间对话的根; __treeRoomsAsked 记下前端问过哪些 room。
  if (u.pathname === "/api/duties" && u.searchParams.get("treeRooms") && globalThis.__treeByRooms) {
    const rs = u.searchParams.get("treeRooms").split(",");
    globalThis.__treeRoomsAsked = (globalThis.__treeRoomsAsked || []).concat([rs]);
    const roots = globalThis.__treeByRooms(rs);
    return send("application/json", JSON.stringify({ ok: true, tree: { roots, total: globalThis.__treeTotal ?? roots.length }, columns: [], loaded: 0, archived: 0 }));
  }
  if (u.pathname === "/api/duties" && globalThis.__tree) return send("application/json", JSON.stringify({ ok: true, tree: { roots: globalThis.__tree, total: globalThis.__treeTotal ?? globalThis.__tree.length }, columns: [], loaded: 0, archived: 0 }));
  if (u.pathname === "/api/steps" && globalThis.__stepsFn) { globalThis.__stepsCalls = (globalThis.__stepsCalls || 0) + 1; return send("application/json", JSON.stringify(globalThis.__stepsFn(u.searchParams.get("turn") || ""))); }
  if (u.pathname === "/api/steps") return send("application/json", JSON.stringify({ ok: true, turn: u.searchParams.get("turn") || "", line: "3 步 · 读 1 · 改 1 · 跑 1", live: false, steps: [
    { id: "u1", kind: "read", name: "Read", target: "chat.js", state: "ok", ms: 400 },
    { id: "u2", kind: "edit", name: "Edit", target: "chat.css", state: "ok", ms: 1200 },
    { id: "u3", kind: "run", name: "Bash", target: "npm run build", state: "fail", ms: 3100 },
  ] }));
  // 登录态: 用例设 globalThis.__webMe 才登录 (默认 404 = 只读部署)。线上 /api/web/me 的 who 只有 {id, name, transport}, 没有 kind —— 夹具照这个形状给。
  if (u.pathname === "/api/web/me") {
    if (globalThis.__webAnon) return send("application/json", JSON.stringify({ ok: false }));   // 登录页可用但没会话 = anon
    if (!globalThis.__webMe) { res.statusCode = 404; return res.end("no"); }
    return send("application/json", JSON.stringify({ ok: true, who: globalThis.__webMe, rooms: globalThis.__webRooms || [], anyAgent: true, perMinute: 6 }));
  }
  // 发话: 记下请求体 (用例断言落点 room / to), 回一个真行 id; 用例设 __landRow 后 /api/wizard 就带上这一行 (模拟轮询把回显换成真行)。
  // 退出: 记一次请求, 之后 /api/web/me 回 anon (模拟会话被清)。
  if (u.pathname === "/api/web/logout" && req.method === "POST") {
    globalThis.__logouts = (globalThis.__logouts || 0) + 1; globalThis.__webMe = null; globalThis.__webAnon = true;
    return send("application/json", JSON.stringify({ ok: true }));
  }
  if (u.pathname === "/api/web/say" && req.method === "POST") {
    let raw = ""; req.on("data", (c) => { raw += c; });
    req.on("end", () => { const b = JSON.parse(raw || "{}"); (globalThis.__says = globalThis.__says || []).push(b); send0("application/json", JSON.stringify({ ok: true, id: "zz" + globalThis.__says.length + ".1" })); });
    return;
  }
  if (u.pathname === "/api/tool") return send("application/json", JSON.stringify({ ok: true, html: "tool" }));
  if (u.pathname === "/api/search") return send("application/json", JSON.stringify(SEARCH(u.searchParams.get("q") || "")));
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

// 本机的 Chrome 就够 (不为了这一条验收去下载 playwright 配对的 Chromium)。
// 无桌面机器缺的系统库: scripts/shot-setup.sh 解在 ~/.cache/corps-shot-libs, 存在就挂进 LD_LIBRARY_PATH (与 shot.mjs 同口径)。
const shotLibsOf = (brand) => join(process.env.HOME ?? "", ".cache", `${brand}-shot-libs`, "root", "usr", "lib", "x86_64-linux-gnu");
const shotLibs = ["corps", "wezard"].map(shotLibsOf).find(existsSync) ?? shotLibsOf("corps");
const launchOpts = existsSync(shotLibs)
  ? { env: { ...process.env, LD_LIBRARY_PATH: [shotLibs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") }, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }
  : {};
const browser = await chromium.launch({ channel: "chrome", ...launchOpts }).catch(() => chromium.launch(launchOpts));
// 右栏 (成员 / 它欠的) 在 < 1600 的桌面默认收起 (没人动过它时); 其余断言都要看到面板, 所以新页面一律先固定成展开态 —— 「默认收起」本身由 globalThis.__cxDefault 打开后单独断言。
const newPage0 = browser.newPage.bind(browser);
browser.newPage = async (o) => {
  const pg = await newPage0(o);
  if (!globalThis.__cxDefault) await pg.addInitScript(() => { try { localStorage.setItem("corps.role.ctxCollapsed", "0"); } catch (e) { /* 无 localStorage */ } });
  return pg;
};
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e) + (process.env.WZ_STACK ? "\n" + e.stack : "")));
  // 只有票据 (消息尾部 ✦ 链接) 时开这一轮的主人, 不是一张随机 room。
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  // 左栏 = 列表 (顶行 = 标题 + 添加入口 + 搜索; 筛选行右端 = 统计); 没有关系图 / 时间筛选器。
  await page.waitForSelector(".rv-list .ci", { timeout: 5000 });
  await page.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
  // .sbox / .c-new 有 border-color .12s 过渡: 等它落到透明再量「默认无边框」
  await page.waitForFunction(() => { const e = document.querySelector("#sbox"); return e && getComputedStyle(e).borderTopColor === "rgba(0, 0, 0, 0)"; }, null, { timeout: 2000 });
  const list = await page.evaluate(() => ({
    heads: [...document.querySelectorAll(".rv-list h2")].map((h) => [...h.querySelectorAll(":scope > span:not(.sp)")].map((x) => x.textContent).join("")),
    items: [...document.querySelectorAll(".rv-list .ci")].map((b) => b.getAttribute("data-room")),
    names: [...document.querySelectorAll(".rv-list .ci .t .nm")].map((t) => t.textContent.trim()),
    sbox: !!document.querySelector("#sbox"),
    sboxIcon: !!document.querySelector("#sbox .ic svg"),
    sboxKbd: document.querySelectorAll("#sbox kbd").length,
    sboxText: (document.querySelector("#sbox") || {}).textContent || "",
    sboxBorder: getComputedStyle(document.querySelector("#sbox")).borderTopColor,
    addBorder: (() => { const a = document.querySelector("#side-head .c-new"); return a ? getComputedStyle(a).borderTopColor : ""; })(),
    addLeftOfSearch: (() => { const a = document.querySelector("#side-head .c-new"), b = document.querySelector("#sbox"); return !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)); })(),
    addHiddenAnon: (() => { const a = document.querySelector("#side-head .c-new"); return !a || a.hidden; })(),
    navRow: document.querySelectorAll(".nav-row, .nav-seg").length,
    statsInLf: !!document.querySelector('.lf .lf-seg + .nav-tool[data-nav="graph"] + .nav-tool[data-nav="stats"]'),
    tools: [...document.querySelectorAll(".lf [data-nav]")].map((b) => b.getAttribute("data-nav") + ":" + b.getAttribute("aria-pressed") + ":" + !!b.title + ":" + b.textContent),
    win: document.querySelectorAll(".sp[data-dd=win]").length,
    lordAv: [...document.querySelectorAll(".rv-list .ci.top > .av.lord")].map((e) => e.textContent),
    mosaic: document.querySelectorAll(".rv-list .ci .av.mosaic").length,
    filters: [...document.querySelectorAll(".lf-seg button")].map((b) => b.getAttribute("data-lf") + ":" + b.textContent.trim()),
    lfMode: !!document.querySelector(".lf-mode"),
    chipBound: /已绑定企微/.test((document.querySelector("#rb-who") || {}).textContent || ""),
  }));
  // 对话列表只有一种结构 = 领主树 (没有分组标题); 筛选 = 按状态 (全部 / 进行中 / 卡住 / 已完成), 没有「树」开关; 没有时间筛选器: 3 天前的 OLD 也在列表里。
  assert.deepEqual(list.heads, [], "没有分组标题: " + JSON.stringify(list));
  assert.deepEqual(list.items, [G, OLD], "顶层 = 有人参与的 room (不再被时间窗裁掉): " + JSON.stringify(list.items));
  assert.deepEqual(list.filters.map((x) => x.split(":")[0]), ["all", "run", "stuck", "completed"], "按状态筛选四项: " + JSON.stringify(list.filters));
  assert.equal(list.lfMode, false, "没有「树」开关");
  assert.deepEqual(list.lordAv, ["wezard", "老群"], "顶层头像 = 领地 (领主工作目录) 全名: " + JSON.stringify(list.lordAv));
  assert.equal(list.names[0], "群G", "显示名 = 聊天名");
  assert.equal(list.sbox, true, "顶行有搜索入口");
  assert.equal(list.sboxIcon, true, "搜索入口显示图标而不是「搜索」二字");
  assert.equal(list.sboxKbd, 0, "搜索按钮不再带快捷键说明 (改到点开后的输入框里)");
  assert.ok(!/搜索/.test(list.sboxText), "搜索二字已换成图标: " + JSON.stringify(list.sboxText));
  assert.equal(list.sboxBorder, "rgba(0, 0, 0, 0)", "搜索按钮默认无边框: " + list.sboxBorder);
  assert.equal(list.addBorder, "rgba(0, 0, 0, 0)", "添加入口默认无边框: " + list.addBorder);
  assert.equal(list.addLeftOfSearch, true, "「创建军团」添加入口在搜索左侧 (side-head 内)");
  assert.equal(list.addHiddenAnon, true, "未登录时添加入口隐藏");
  assert.equal(list.navRow, 0, "「对话 | 关系图」整行已去掉");
  assert.equal(list.statsInLf, true, "统计按钮在筛选行右端 (原时间筛选器的位置)");
  assert.deepEqual(list.tools, ["graph:false:true:", "stats:false:true:", "me:false:true:"], "(关系图按钮 graph 在统计左侧; e6ee06bf 起多一枚「我」面板按钮 me) 关系图 / 统计是简化后的图标面板按钮 (aria-pressed, 有 title 无文字)");
  assert.equal(list.win, 0, "时间筛选器已移除");
  assert.equal(list.mosaic, 0, "顶层头像不再是成员拼块");
  assert.equal(list.chipBound, false, "名片上不再有「已绑定企微」chip");

  // room 视图另开: 用 ?room= 明说。
  await page.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await page.waitForSelector(".rv-msg", { timeout: 5000 });
  const counts = await page.evaluate(() => ({
    msgs: document.querySelectorAll(".rv-msg").length,
    title: (document.querySelector(".rv-ttl") || {}).textContent || "",
    // 成员列在整页最右 (chat detail 右边), chat detail 里不再有成员条。
    gside: !(document.querySelector("#gside") || {}).hidden,
    members: document.querySelectorAll("#gside .gs-mem").length,
    gsideRight: (() => {
      const g = document.querySelector("#gside"), m = document.querySelector(".main");
      return !!g && !!m && g.getBoundingClientRect().left >= m.getBoundingClientRect().right - 1 && g === g.parentElement.lastElementChild;
    })(),
    // host 标记在名字右边
    hostStar: (() => {
      const b = document.querySelector("#gside .gs-mem.host"), nm = b && b.querySelector(".nm"), st = b && b.querySelector(".gs-host");
      return !!nm && !!st && !nm.textContent.includes("⭐") && st.getBoundingClientRect().left >= nm.getBoundingClientRect().right - 1;
    })(),
    membar: !!document.querySelector("#membar"),
    headActs: (document.querySelector("#ch-acts") || {}).textContent || "",
  }));
  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  assert.equal(counts.msgs, 4, "room 历史 4 条");
  assert.match(counts.title, /群G/);
  assert.equal(counts.gside, true, "点开 room: 成员列出现");
  assert.equal(counts.gsideRight, true, "成员列在整页最右, chat detail 右边");
  assert.equal(counts.hostStar, true, "host 标记在名字右边");
  assert.equal(counts.members, 3, "成员列 = alice / bob / 张三");
  assert.equal(counts.membar, false, "chat detail 上不再挂成员条");
  assert.ok(counts.headActs.indexOf("刷新") < 0, "右上角不再有刷新: " + counts.headActs);

  // 成员栏: 每成员一行 (状态着色的多边形 · 名字 · host / lead / 视角图标 · 待交代 · 最近发言); 人在前, wizard 按 host → 忙 → 最近发言; 头一行 = 成员 N · 待交代 M。
  await page.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });   // 宽屏隐藏窄屏「成员」入口靠 chat.css
  const gs = await page.evaluate(() => {
    const items = [...document.querySelectorAll("#gside .gs-item")].map((it) => ({
      nm: it.querySelector(".nm").textContent, hostTip: (it.querySelector(".gs-host") || {}).title || "", hostTxt: (it.querySelector(".gs-host") || {}).textContent || "", hostCap: it.querySelectorAll(".gs-host svg.rv-captain").length, hostLord: it.querySelectorAll(".gs-host svg.rv-lord").length,
      human: !!it.querySelector(".gs-mem.human"), roleTxt: (it.querySelector(".gs-role") || {}).textContent || "",
      // P1: 成员栏第二行是状态词 (.gs-sw, 带状态色点); 冷是叠在它上面的 class, 全文说明在按钮的 title 里。人只写「人」, 不算状态。
      st: it.querySelector(".gs-sw.human") ? "" : ((it.querySelector(".gs-sw") || {}).textContent || "") + " " + ((it.querySelector(".gs-mem") || {}).title || ""), stCls: ((it.querySelector(".gs-sw") || {}).getAttribute?.("class")) || "", ago: (it.querySelector(".gs-ago") || {}).textContent || "",
      due: (it.querySelector(".gs-due") || {}).textContent || "", oneLine: it.querySelector(".gs-row").getBoundingClientRect().height < 60, grp: it.classList.contains("grp"),
    }));
    return { items, head: (document.querySelector("#gside .gs-head") || {}).textContent || "", headTip: ((document.querySelector("#gside .gs-hl") || {}).title) || "",
      noMeta: !document.querySelector("#gside .gs-meta"), openBtn: getComputedStyle(document.querySelector("#gs-open")).display, noNotice: !document.querySelector("#gs-notice") };
  });
  const by = (n) => gs.items.find((x) => x.nm === n);
  assert.deepEqual(gs.items.map((x) => x.nm), ["张三", "alice", "bob"], "排序: 人在前, wizard 里 host 在前: " + JSON.stringify(gs.items));
  assert.ok(gs.items.every((x) => x.oneLine), "每成员默认两行 (名字 / 状态词) 以内, 不因按钮折高: " + JSON.stringify(gs.items));
  assert.deepEqual(gs.items.map((x) => x.grp), [false, true, false], "人与 wizard 之间一条分组线");
  assert.equal(by("alice").hostTxt, "", "host 用皇冠图标, 不写字"); assert.equal(by("alice").hostLord, 1, "host 的角标是皇冠 svg"); assert.equal(by("alice").hostCap, 0, "host 不再戴队长帽"); assert.match(by("alice").hostTip, /host:/); assert.equal(by("bob").hostLord, 0); assert.equal(by("bob").hostTip, "");
  assert.ok(by("张三").human && by("张三").st === "", "人没有状态词"); assert.ok(!gs.items.some((x) => x.roleTxt === "成员"), "不再写「成员」这种默认值");
  assert.match(by("alice").st, /空闲/, "alice 活着没在跑 = 空闲"); assert.match(by("bob").st, /空闲.*缓存已冷/, "bob 空闲且缓存冷");
  assert.match(by("alice").stCls, /st-idle/); assert.match(by("bob").stCls, /st-idle cold/, "冷是叠加在 idle 上的 class, 不再是独立的 st-stale");
  assert.match(by("bob").ago, /分钟前|刚刚/, "最近发言在行尾: " + by("bob").ago);
  assert.match(by("bob").due, /^进行中\s*1$/, "P4a: 成员行的 pill 读 duty 状态表 (进行中 N), 不再是「待交代」: " + by("bob").due); assert.equal(by("alice").due, "");
  assert.ok(!/房间/.test(gs.head), "房间模式不再画「房间」标题行: " + gs.head); assert.equal(gs.headTip, "", "不再有标题行 tooltip");
  const secs = await page.evaluate(() => [...document.querySelectorAll("#gside .cx-sh")].map((h) => h.textContent.replace(/\s+/g, " ").trim()));
  assert.deepEqual(secs.slice(0, 2), ["成员 3", "依赖全部 1进行中 1"], "成员段在依赖树 (同成员名片那一棵) 之上 (594095cb), 依赖筛选 = 全部 / 进行中 带件数 (6dad1435): " + JSON.stringify(secs));
  assert.ok(gs.noMeta, "没有离开成员的 duty 时不另起 meta 行"); assert.ok(gs.noNotice, "没有群公告就不显示");
  assert.equal(gs.openBtn, "none", "宽屏不显示「成员」抽屉入口");
  const card0 = await page.evaluate(() => { const c = document.querySelector('#gside .du-card[data-du-card="aa000001.3"]'); return c ? { t: c.querySelector(".du-t").textContent, who: c.querySelector(".du-hd").textContent.replace(/\s+/g, " "), w: c.querySelector(".du-w").textContent, st: c.querySelector(".du-pill").getAttribute("data-du") } : null; });
  assert.deepEqual(card0, { t: "查一下配置", who: "bob：查一下配置", w: "进行中", st: "doing" }, "P4a: 事项卡 = 处理人：标题 · 状态词 (与成员名片同一种卡): " + JSON.stringify(card0));
  await page.click('#gside .gs-due');
  assert.equal(await page.evaluate(() => document.querySelector('#gside .du-card[data-du-card="aa000001.3"]').classList.contains("flash")), true, "点成员行的 pill = 在事项里找到并高亮它的卡");

  // 群公告: 成员栏顶部 📌 一段字, 默认最多两行 (超出省略), 点开展开全文, 再点收起; 空的不显示 (上面已断言)。
  globalThis.__notice = "本周重点: 把成员栏重做成一行一人。".repeat(8);
  await page.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await page.waitForSelector("#gside .gs-notice", { timeout: 5000 });
  await page.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
  const nh = () => page.evaluate(() => { const e = document.querySelector("#gs-notice"), t = e.querySelector(".gs-nt"); return { h: e.getBoundingClientRect().height, lh: parseFloat(getComputedStyle(t).lineHeight), top: e.parentElement === document.querySelector("#cx-body").lastElementChild && e.parentElement.classList.contains("cx-foot"), txt: e.textContent, on: e.getAttribute("aria-expanded") }; });
  const n0 = await nh();
  assert.ok(n0.top && n0.txt.startsWith("📌"), "P4a: 公告移到面板底部 (§4.4: 公告与绑定在底部), 以 📌 开头: " + JSON.stringify(n0));
  assert.ok(n0.h < n0.lh * 2 + 20, "默认最多两行: " + JSON.stringify(n0));
  await page.click("#gs-notice");
  const n1 = await nh();
  assert.ok(n1.h > n0.h + n0.lh && n1.on === "true", "点开展开全文: " + JSON.stringify([n0.h, n1.h]));
  await page.click("#gs-notice");
  assert.ok((await nh()).h <= n0.h + 1, "再点收起");
  delete globalThis.__notice;
  await page.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await page.waitForSelector("#gside .gs-item", { timeout: 5000 });

  // quote: 答的那条画成引用块 (发话人 + 摘要), 头部不再有「答」和裸 id; 多个 re 只画第一条, 其余收成 +N; 点击落到原消息并高亮。
  const qt = await page.evaluate(() => {
    const art = document.querySelector('.rv-msg[data-id="aa000001.4"]');
    return { q: art.querySelector(".rv-bub .rv-quote .rq-it .rq-tx")?.textContent, who: art.querySelector(".rq-who")?.textContent, items: art.querySelectorAll(".rv-quote .rq-it").length, more: art.querySelector(".rq-more")?.textContent, head: (art.querySelector(".rv-hd") || art.querySelector(".rv-mh")).textContent, restHidden: art.querySelector(".rq-rest").hidden };
  });
  assert.equal(qt.q, "查一下配置"); assert.equal(qt.who, "alice");
  assert.equal(qt.more, "等 3 条", "多 re 并进 chip 尾部「等 N 条」(N = 引用总数): " + JSON.stringify(qt));
  assert.ok(!/答/.test(qt.head) && !/↩/.test(qt.head), "头部没有「答」与裸 id: " + qt.head);
  await page.click('.rv-msg[data-id="aa000001.4"] .rq-more');
  assert.equal(await page.evaluate(() => document.querySelector('.rv-msg[data-id="aa000001.4"] .rq-rest').hidden), false, "点 +N 展开其余");
  assert.equal(await page.evaluate(() => document.querySelectorAll('.rv-msg[data-id="aa000001.4"] .rq-rest .rq-gone').length), 1, "查不到的降级成「较早的消息」");
  await page.click('.rv-msg[data-id="aa000001.4"] .rv-quote .rq-it');
  await page.waitForFunction(() => document.querySelector('.rv-msg[data-id="aa000001.3"]').classList.contains("hit"), null, { timeout: 3000 });

  // P3: 过程与消息解耦 —— 当前 member 的过程是消息之间独立的一块 (.rv-wproc), 点开在块里摊开这一段的步骤 (右栏不变); 同一块再点 = 收起。
  await page.click(".rv-wproc .rv-tproc-bar");
  await page.waitForSelector(".rv-wproc .rv-inproc .px-step", { timeout: 5000 });
  const po = await page.evaluate(() => { const blk = document.querySelector(".rv-wproc"), b = blk.querySelector(".rv-tproc-bar"), host = blk.querySelector(".rv-inproc"); return { open: blk.classList.contains("open"), exp: b.getAttribute("aria-expanded"), inMsg: !!blk.closest(".rv-msg"), chips: document.querySelectorAll(".rv-msg .rv-open, .rv-msg .rv-dg").length, box: !!document.querySelector(".rv-box"), steps: host.querySelectorAll(".px-step").length, fail: host.querySelectorAll(".px-step.st-fail").length, appProc: document.querySelector("#app").classList.contains("proc-open"), gsProc: /ctx-proc/.test(document.querySelector("#gside").className), cxProc: !!document.querySelector("#cx-body .px-step") }; });
  assert.ok(po.open && po.exp === "true", "打开后块带 open + aria-expanded: " + JSON.stringify(po));
  assert.ok(!po.inMsg && po.chips === 0, "过程块不在气泡里, 气泡上没有过程入口: " + JSON.stringify(po));
  assert.equal(po.box, false, "没有旧的过程框 (.rv-box 已删)");
  assert.equal(po.steps, 3, "内联清单一步一行: " + JSON.stringify(po));
  assert.equal(po.fail, 1, "失败步标红 (.st-fail)");
  assert.ok(!po.appProc && !po.gsProc && !po.cxProc, "过程只在 chat detail 里: 右栏没有过程模式: " + JSON.stringify(po));
  await page.click(".rv-wproc .rv-inproc .px-step.k-edit .px-row");
  await page.waitForSelector(".rv-wproc .rv-inproc .px-step.k-edit .px-body:not([hidden])", { timeout: 5000 });
  await page.click(".rv-wproc .rv-tproc-bar");   // 再点同一块 = 收起
  await page.waitForFunction(() => !document.querySelector(".rv-inproc"), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.querySelector(".rv-wproc").classList.contains("open")), false, "收起后恢复常态");
  await page.click(".rv-wproc .rv-tproc-bar");
  await page.waitForSelector(".rv-wproc .rv-inproc .px-step", { timeout: 5000 });

  // 换到 bob 视角 (成员全部记录): 名片 / 标题 / 成员模式 (关系图已删, 这里直接走深链)。
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#worker") + "&room=", { waitUntil: "load" });
  await page.waitForSelector("#rb-who .job", { timeout: 5000 });
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "bob", null, { timeout: 5000 });
  // 左栏顶上必须是「这个人」: 名字 / 状态 / 职责 / 宪章入口 —— room 图不是名片的替代品。(P4a: 名片一行, 职责 / 宪章入口在展开态)
  await page.waitForSelector("#rb-who .job", { timeout: 5000 });
  const card = await page.evaluate(() => ({
    name: ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim(),
    job: ((document.querySelector("#rb-who .job") || {}).textContent || "").trim(),
    charter: ((document.querySelector('#rb-who [data-rb="charter"]') || {}).textContent || "").trim(),
    title: document.title,
  }));
  assert.equal(card.name, "bob", "左栏顶上是选中的 wizard: " + JSON.stringify(card));
  assert.match(card.job, /bob 的职责/);
  assert.match(card.charter, /1\.2k/, "宪章入口带体量: " + card.charter);
  assert.match(card.title, /^bob：群G、私聊一句 · room graph fixture$/, "页签标题 = 「成员：room 名… · 页面基准标题」(组合视图 15bd3a40: 取消选中 room 后看成员全部记录 = 成员 + 自动补全的全部 rooms; 85e87318 起基准是服务端注入的 title, 夹具里是 room graph fixture)");
  const side = await page.evaluate(() => ({
    gside: !(document.querySelector("#gside") || {}).hidden,
    mode: ((document.querySelector("#gside") || {}).className || ""),
    memPanel: !!document.querySelector("#cx-body .cx-sec"),
    // session 下拉在 aa5843a 从 #rv-session 挪进名片的 #rb-sp (旧断言一直红着, 这次一并改过来)。
    sess: !!document.querySelector("#rb-who #rb-sp"),
    charterBtn: !!document.querySelector("#ch-acts #rv-charter"),
    btns: document.querySelectorAll("#ch-acts button:not(.gs-open)").length,
    ttl: (document.querySelector(".rv-ttl") || {}).textContent,
  }));
  assert.match(side.ttl, /^bob：/, "未选中 room (只有 member): 标题 =「成员名：自动补全的全部 room」: " + side.ttl);
  assert.equal(side.btns, 0, "右栏头没有「只看与我相关 / 全部消息」「取消选中」按钮");
  // P3: 看 wizard 时右栏壳进「成员」模式 (名片占位), 不再整列收起。
  assert.ok(side.gside && /ctx-member/.test(side.mode) && side.memPanel, "看 wizard 时右栏是成员模式 (名片占位): " + JSON.stringify(side));
  assert.equal(side.sess, true, "全部会话 (session 切换) 在左上名片里");
  assert.equal(side.charterBtn, false, "宪章不再占右栏头");

  // 从群 link 深链打开: role= 带着目标 —— 打开的就是它, 不是第一个 room。
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#guide"), { waitUntil: "load" });
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice", null, { timeout: 5000 });
  await page.waitForSelector(".rv-msg", { timeout: 5000 }); // 名片先于消息渲染 (消息走 /api/wizard 异步), 不等就读到 0 行
  const deep = await page.evaluate(() => ({ name: ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim(), rows: document.querySelectorAll(".rv-msg").length }));
  assert.equal(deep.name, "alice", "深链选中的就是 role=");
  assert.ok(deep.rows > 0, "深链打开有消息");

  // 切回列表, 再用搜索: 输入 → 三组结果 → 点消息 → 打开那个 room 并落到那一行。
  await page.waitForSelector(".rv-list .ci", { timeout: 5000 });
  await page.click("#sbox");
  await page.waitForSelector(".sk:not([hidden]) .sk-it", { timeout: 5000 });
  assert.match(await page.getAttribute("#sk-q", "placeholder"), /K\)$/, "点开后的输入框里展示搜索快捷键");
  const recentN = await page.evaluate(() => document.querySelectorAll(".sk-it.conv").length);
  assert.equal(recentN, 3, "空查询列最近的 room (搜索不按时间窗裁: fixture 三间都在)");
  await page.fill("#sk-q", "配置");
  await page.waitForSelector(".sk-it.msg", { timeout: 5000 });
  const hit = await page.evaluate(() => ({ sn: document.querySelector(".sk-it.msg .sn").innerHTML, where: document.querySelector(".sk-it.msg .where").textContent }));
  assert.match(hit.sn, /<mark>配置<\/mark>/, "命中词高亮");
  assert.match(hit.where, /群聊 · 群G/);
  await page.click(".sk-it.msg");
  await page.waitForSelector('.rv-msg.hit[data-id="aa000001.3"]', { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.querySelector(".sk").hidden), true, "选中后面板收起");

  // ══ 视角模型: role = 视角 (永远只有一个人), room = 可选的选中态; 点 room 只换选中, 点人才换 role ══
  const TA = "chat:wrG#guide", TB = "chat:wrG#worker", enc = encodeURIComponent;
  const q = () => new URL(page.url()).searchParams;
  const cardName = () => page.evaluate(() => ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim());
  const meAuthors = () => page.evaluate(() => [...document.querySelectorAll("#thread-in .rv-msg.me")].map((m) => m.getAttribute("data-id")));
  const ciOn = () => page.evaluate(() => [...document.querySelectorAll(".rv-list .ci.on")].map((e) => e.getAttribute("data-room")));
  // 头 = 选中 room 时是 room 名, 未选中时是「<role 名> 的全部聊天记录」; 再没有「✕ 取消选中」/「只看与我相关」按钮。
  const ttlIs = (t) => page.waitForFunction((x) => (document.querySelector(".rv-ttl") || {}).textContent === x, t, { timeout: 5000 });
  // 80d6204f 起 detail 标题优先用「选中的列表条目」的 title (成员：话题); 没有对应条目才回落到「<role 名> 的全部聊天记录」—— 两种都算「在看这位成员的全部记录」。
  const ttlRole = (nm) => page.waitForFunction(([n]) => { const t = (document.querySelector(".rv-ttl") || {}).textContent || ""; return t === n + " 的全部聊天记录" || t.startsWith(n + "："); }, [nm], { timeout: 5000 });
  const goListView = async () => { await page.waitForSelector(".rv-list .ci", { timeout: 5000 }); };

  // a. ?role=A&room=G: 名片是 A (wizard, 不是 room); 列表高亮 G; detail 是 G, A 说的行靠右 (.me); 头上有取消按钮, 标题行写「A 的视角」。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg", { timeout: 5000 });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });
  assert.equal(await cardName(), "alice", "选中 room 时名片仍是 role (wizard 名), 不是 room");
  assert.deepEqual(await ciOn(), [G], "列表高亮选中的 room");
  assert.deepEqual(await meAuthors(), ["aa000001.2", "aa000001.3"], "A 说的两行靠右 (.me)");
  const a1 = await page.evaluate(() => ({ ttl: document.querySelector(".rv-ttl").textContent, sub: !!document.querySelector(".rv-sub"),
    ttlAcc: document.querySelectorAll("#ch-who .rv-ttl .ci-ap .ci-api").length,
    clr: (() => { const x = document.querySelector("#ch-who #rv-clr"); if (!x) return null; const r = x.getBoundingClientRect(); return { title: x.title, w: r.width, h: r.height }; })(), btns: document.querySelectorAll("#ch-acts button:not(.gs-open)").length,
    sess: !!document.querySelector("#rb-who #rb-sp .sp"), me: (document.querySelector("#gside .gs-mem.me .nm") || {}).textContent }));
  assert.equal(a1.ttl, "群G", "标题 = room 名");
  assert.equal(a1.ttlAcc, 0, "chat detail 的 room 名里不再内嵌接入点图标 (b015e94d): " + JSON.stringify(a1));
  // P1: 去向 `→ x` 只在有歧义时画; 人在群里直接说的话 (无 to / re), 唤醒的是 host/默认收件人 —— 不画收件人, 头只有「名字 · 时间」。
  const hh = await page.evaluate(() => { const m = document.querySelector('#thread-in .rv-msg[data-id="aa000001.1"]'); return { au: m && m.querySelector(".rv-hd .rv-au") ? m.querySelector(".rv-hd .rv-au").textContent : "", to: m ? [...m.querySelectorAll(".rv-hd .rv-to .rv-tag")].map((e) => e.textContent) : ["?"] }; });
  assert.deepEqual(hh.to, [], "默认收件人不画 (wakeTo 单收件人 = 默认): " + JSON.stringify(hh));
  assert.ok(hh.au, "头行有发话人: " + JSON.stringify(hh));
  // P2: 副行 = 成员头像叠 + 人数 · 进行中 · 传输标 · 「以 X 身份」(视角只写这一处); 去掉了 × 与 👁 标签。
  assert.equal(a1.sub, true, "头有副行 (.rv-sub)");
  assert.equal(a1.btns, 0, "#ch-acts 里没有取消选中按钮");
  // 「‹ 全部记录」按钮已删 (人 2026-12-29): 头右侧不再有它。
  assert.equal(await page.evaluate(() => !!document.querySelector("#ch-acts #rv-all")), false, "头右侧没有「全部记录」按钮");
  const hd = await page.evaluate(() => ({ as: ((document.querySelector("#ch-who .rv-as") || {}).textContent || "").trim(), mem: ((document.querySelector("#ch-who .rv-mem") || {}).textContent || "").trim(), tp: !!document.querySelector("#ch-who .rv-tp"), ord: [...document.querySelectorAll("#ch-who .rv-trow > *")].map((e) => e.classList.contains("rv-ttl") ? "ttl" : "?"), noOld: !document.querySelector("#rv-clr") && !document.querySelector(".rv-pov-tag") }));
  assert.equal(hd.as, "", "§7: 副行不再写「以 X 身份」(身份只在右上角登录态一处): " + JSON.stringify(hd));
  assert.match(hd.mem, /\d+ 人/, "副行有成员人数: " + JSON.stringify(hd));
  assert.ok(hd.tp, "副行有传输徽标");
  assert.deepEqual(hd.ord, ["ttl"], "标题行只有标题: " + JSON.stringify(hd));
  assert.ok(hd.noOld, "没有 × (#rv-clr) 与 👁 视角标");
  assert.equal(a1.me, "alice", "成员列里当前视角那行带 .me");
  assert.equal(q().get("role"), TA); assert.equal(q().get("room"), G);
  // a'. 已选中的 chat item 再点同一目标 = 不响应、不刷新: 点话题段保持原样 (不重新拉数据, 正文 DOM 节点原样, 不取消选中)。
  await page.evaluate(() => { window.__keepRv = document.querySelector("#thread-in .rv-msg"); });
  // 26567649 起「按点击目标区分」: 选中的是 room → 再点话题段 (同一目标) 不响应; 点行的其余部分 = 这位成员, 是另一个去处, 不在此断言「不响应」。
  await page.click('.rv-list .ci.on [data-pick="room"]');
  await ttlIs("群G");
  const a2 = await page.evaluate(() => ({ clr: !!document.querySelector("#rv-clr"), pov: !!document.querySelector(".rv-pov-tag"), on: document.querySelectorAll(".rv-list .ci.on").length, same: document.querySelector("#thread-in .rv-msg") === window.__keepRv, loading: !!document.querySelector("#thread-in .rv-loading"), card: ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim() }));
  assert.deepEqual(a2, { clr: false, pov: false, on: 1, same: true, loading: false, card: "alice" }, "再点选中的 chat item: 不响应不刷新, 仍选中 room G: " + JSON.stringify(a2));
  assert.equal(q().get("room"), G); assert.equal(q().get("role"), TA);
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });

  // b. (关系图已删: 不再有图节点 / 成员边 / 点图选中这些入口)
  // b2. 选中 room 时右栏顶是「房间名片」(room 名 · 种类 · 人数), 成员名片收在后台; 顶部不再有冗余的「视角 … 名片」条; 视角成员在成员列里带 .me 与「名片」入口; 点成员区的「名片」清 room 选中、露出成员名片。
  const rc = await page.evaluate(() => ({ cls: document.querySelector("#rolebar").className, nm: ((document.querySelector("#rb-room .rb-roomid .nm") || {}).textContent || "").trim(),
    kind: ((document.querySelector("#rb-room .rb-model") || {}).textContent || "").trim(), facts: ((document.querySelector("#rb-room .facts") || {}).textContent || "").replace(/\s+/g, " "),
    pov: document.querySelector("#rb-pov") ? 1 : null, cardAcc: document.querySelectorAll("#rb-room .rb-roomid .nm .ci-ap .ci-api").length, me: [...document.querySelectorAll("#gside .gs-mem.me .nm")].map((e) => e.textContent), mode: document.querySelector("#gside").className }));
  assert.ok(/rb-room/.test(rc.cls) && /ctx-room/.test(rc.mode), "选中 room: 右栏壳是房间模式、名片区带 rb-room: " + JSON.stringify(rc));
  assert.equal(rc.nm, "群G", "房间名片写 room 名: " + JSON.stringify(rc));
  assert.equal(rc.cardAcc, 0, "房间名片的名字里不再内嵌接入点图标 (b015e94d): " + JSON.stringify(rc));
  assert.ok(rc.kind && !/\d+ 人/.test(rc.facts), "房间名片有种类词、不再显示人数: " + JSON.stringify(rc));
  assert.equal(rc.pov, null, "房间名片顶部不再渲染视角栏 (#rb-pov)"); assert.deepEqual(rc.me, ["alice"], "视角成员在成员列里被标出 (.me)");
  const cardIc = await page.evaluate(() => ({ hostAv: document.querySelectorAll("#rb-room .facts .av-x.av-w").length, hostCr: document.querySelectorAll("#rb-room .facts .rb-host-cr svg.rv-lord").length, hostAllCr: document.querySelectorAll("#rb-room .facts .rb-host svg.rv-lord").length, hostTxt: ((document.querySelector("#rb-room .facts .rb-host") || {}).textContent || "").replace(/\s+/g, " ").trim(), factsAp: document.querySelectorAll("#rb-room .facts .rb-ap").length, brainAp: [...document.querySelectorAll("#rb-room .rb-brain .rb-ap")].map((e) => ({ text: e.textContent.trim(), tip: e.getAttribute("title") || "", icons: e.querySelectorAll(".ci-api").length, badges: [...e.querySelectorAll(".rb-ap-b")].map((b) => ({ text: b.textContent.trim(), cls: b.className })) })), brain: ((document.querySelector("#rb-room .rb-brain") || {}).textContent || "").replace(/\s+/g, " ").trim(), facts: document.querySelector("#rb-room .facts").textContent }));
  assert.equal(cardIc.hostAv, 0, "房间名片的 host 用皇冠替换成员栏头像 emoji: " + JSON.stringify(cardIc));
  assert.equal(cardIc.hostCr, 1, "房间名片 host 前用皇冠图标: " + JSON.stringify(cardIc));
  assert.equal(cardIc.hostAllCr, 1, "房间名片 host 只出现一个皇冠: " + JSON.stringify(cardIc));
  assert.equal(cardIc.hostTxt, "host alice", "host 项保留 host 名: " + JSON.stringify(cardIc));
  assert.equal(cardIc.factsAp, 0, "接入点 badge 不再放在 facts 行: " + JSON.stringify(cardIc));
  assert.equal(cardIc.brainAp.length, 1, "接入点 badge 移到种类行 (.rb-brain): " + JSON.stringify(cardIc));
  assert.ok(/群聊 · 企微群/.test(cardIc.brain) && /企微$/.test(cardIc.brain), "种类行包含种类词与接入点内容: " + JSON.stringify(cardIc));
  assert.equal(cardIc.brainAp[0].icons, 0, "接入点项不再重复接入点图标: " + JSON.stringify(cardIc.brainAp[0]));
  assert.deepEqual(cardIc.brainAp[0].badges.map((b) => b.text), ["企微"], "接入点 badge 只留内容, 不带「接入点」字样: " + JSON.stringify(cardIc.brainAp[0]));
  assert.equal(cardIc.brainAp[0].badges[0].cls, "rb-ap-b", "接入点 badge 带灰底文字样式类: " + JSON.stringify(cardIc.brainAp[0]));
  assert.ok(/接入点:/.test(cardIc.brainAp[0].tip), "接入点说明项带 tooltip: " + JSON.stringify(cardIc.brainAp[0]));
  assert.ok(/🐣/.test(cardIc.facts) && !/🕐/.test(cardIc.facts), "时间项前缀换成 🐣: " + JSON.stringify(cardIc));
  assert.equal(await page.evaluate(() => document.querySelectorAll("#gside .gs-mem .gs-card, #gside .gs-item .web-talk").length), 0, "成员条目不再有「名片」「对话」按钮");
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });

  // c. 在 room G 里点成员 B → 切到 B 的全部记录视图 (离开 room), 标题 = bob：群G (页面标题与 html title 一致)。
  assert.equal(await page.evaluate(() => document.querySelectorAll("#gside .gs-pov").length), 0, "成员行不再有 👁「当前视角」标记");
  await goListView();
  await page.click('#gside .gs-mem[data-node="' + TB + '"]');
  await page.waitForFunction(() => /bob/.test((document.querySelector(".rv-ttl") || {}).textContent || "") && /群G/.test((document.querySelector(".rv-ttl") || {}).textContent || ""), null, { timeout: 5000 });
  assert.equal(q().get("room"), "", "点成员: 离开 room 进该成员全部记录");
  assert.equal(q().get("role"), TB, "点成员: current member 换成 bob (URL role)");
  await page.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg.room-hl").length >= 2, null, { timeout: 5000 });
  const cRooms = await page.evaluate(() => ({
    tags: document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length,
    rooms: [...new Set([...document.querySelectorAll("#thread-in .rv-msg.room-hl")].map((e) => e.getAttribute("data-hl-room")))],
    mrooms: new URL(location.href).searchParams.get("mrooms"),
  }));
  assert.ok(cRooms.tags >= 2 && cRooms.rooms.length >= 2 && !cRooms.mrooms, "room 里点成员 = 只有 member: 自动补全全部 rooms 高亮 (不再带来源 room): " + JSON.stringify(cRooms));
  const ttlTxt = await page.evaluate(() => (document.querySelector(".rv-ttl") || {}).textContent || "");
  assert.match(ttlTxt.replace(/\s+/g, ""), /bob[：:]群G/, "页面标题 = 成员名：room 名: " + ttlTxt);
  assert.match(await page.title(), /bob[：:]群G.*room graph fixture/, "html title 与页面标题一致 (夹具壳的基准 <title> 是 room graph fixture, 真页面是服务端注入的 Corps v<版本>): " + (await page.title()));
  await page.waitForFunction(() => [...document.querySelectorAll("#thread-in .rv-msg.me")].map((m) => m.getAttribute("data-id")).join() === "aa000001.4,bb000002.1", null, { timeout: 5000 });   // bob 的全部记录: 群G 里他的回复 + 私聊那句 (都是他说的, 都靠右)
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });
  // 非成员: detail 里点一个不在 G 里的名字 (消息里的 data-node 同一条路径) → 选中清空, 看它的全部记录。
  await page.evaluate(([id, name]) => {
    const el = document.createElement("span"); el.className = "rv-au"; el.setAttribute("data-node", id); el.id = "probe-nonmember"; el.textContent = name;
    document.querySelector("#thread-in").appendChild(el);
  }, ["chat:wrNobody#x", "路人"]);
  await page.click("#probe-nonmember");
  await ttlRole("alice");
  assert.equal(q().get("room"), "", "点非成员: room 选中清空"); assert.deepEqual(await ciOn(), [G], "看 alice 的全部记录: 只有 alice 为领主的顶层高亮 (无 room 选中)");
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });

  // c2. 换 role 后新名片在路上 (card=1 慢 2.5s): 名片不能还是旧人 —— 占位用新 role 的名字, 回包后才是完整名片。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });
  globalThis.__cardDelay = 2500;
  await page.click('#gside .gs-mem[data-node="' + TB + '"]');
  await page.waitForTimeout(600);
  const slow = await page.evaluate(() => ({ name: ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim(), job: !!document.querySelector("#rb-who .job"), jobText: ((document.querySelector("#rb-who .job") || {}).textContent || "").trim(), sub: (document.querySelector(".rv-sub") || {}).textContent || "" }));
  assert.equal(slow.name, "bob", "新名片在路上时不画旧人 (alice), 先用新 role 的名字占位: " + JSON.stringify(slow));
  // 页面级 current member 起 (6745c140) 换人时消息流与名片同一趟取回, 慢的 card=1 补充请求不再卡住名片: 画出来的职责只能是新人 bob 自己的, 绝不是旧人 alice 的。
  assert.ok(!slow.job || slow.jobText === "bob 的职责", "名片上若有职责, 只能是新人的 (不是旧人的): " + JSON.stringify(slow));
  assert.ok(!/身份/.test(slow.sub), "§7: 副行没有「以 X 身份」: " + slow.sub);
  assert.ok(!/视角|👁/.test(slow.sub), "副行不再有「视角」/👁 字样: " + slow.sub);
  await page.waitForFunction(() => document.querySelector("#rb-who .rb-one"), null, { timeout: 6000 });
  assert.equal(await cardName(), "bob", "名片回包后是完整的新人");
  globalThis.__cardDelay = 0;
  // 选中 room 时 world 每 6s 一拍, 名片只在过了 30s 才跟着刷 (card=1 服务端不便宜): 8s 内不会再发 card 请求。
  globalThis.__cardDelay = 1; globalThis.__cardReqs = 0;
  await page.waitForTimeout(8000);
  assert.equal(globalThis.__cardReqs, 0, "名片不随每拍 world 刷: " + globalThis.__cardReqs);
  globalThis.__cardDelay = 0;

  // c2. 名片结构: 模型 / effort / 聪明度在名字下一行; facts 拆「关系行 / 环境行」, ctx 在环境行; 用量卡只剩累计消耗; 职责与「欠的」标题同前缀时不画。
  globalThis.__stats = { model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", ctxWindow: 1000000, effort: "high", turns: 3, usage: { ctx: 92000, calls: 8, tools: 10, cost: 0.33, input: 18, output: 1600, cacheRead: 589000, cacheWrite: 80000 } };
  globalThis.__debts = { owes: [{ msg: "aa000009.1", room: G, roomLabel: "群G", title: "alice 的职责: 先把名片结构理一遍", other: "bob", otherWho: { kind: "wizard", id: B }, kind: "ask", at: T0 }], owesTotal: 1, owed: [], owedTotal: 0 };
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });   // room= 空: 成员模式 (不落到某个 room, 用量卡才画)
  await page.waitForFunction(() => document.querySelector("#rb-who .rb-brain .rb-model") && document.querySelector("#cx-usage .u-card"), null, { timeout: 5000 });
  const brainCard = await page.evaluate(() => ({
    brain: (document.querySelector("#rb-who .rb-brain") || {}).textContent.replace(/\s+/g, " ").trim(),
    inL: !!document.querySelector("#rb-who .l > .rb-brain"),
    rel: !!document.querySelector("#rb-who .facts.rel"), env: !!document.querySelector("#rb-who .facts.env"),
    ctxInEnv: /92k/.test((document.querySelector("#rb-who .facts.env") || {}).textContent || ""), ctxInHead: ((document.querySelector("#rb-who .l > .rb-ctx") || {}).textContent || "").replace(/\s+/g, " ").trim(), barPct: (document.querySelector("#rb-who .rb-ctx-bar b") || { style: {} }).style.width,
    cwdInEnv: /\/w\/alice/.test((document.querySelector("#rb-who .facts.env") || {}).textContent || ""), homeInRel: /主群/.test((document.querySelector("#rb-who .facts.rel") || {}).textContent || ""),
    job: !!document.querySelector("#rb-who .job"),
    usage: { top: ((document.querySelector("#cx-usage .u-top") || {}).textContent || "").trim(), model: !!document.querySelector("#cx-usage .u-ef"), ctx: !!document.querySelector("#cx-usage .kv-ctx"), cost: !!document.querySelector("#cx-usage .kv-cost") },
  }));
  assert.match(brainCard.brain, /Sonnet 5\.5.*high/, "模型 + effort 在名片头: " + JSON.stringify(brainCard));
  assert.equal(brainCard.inL, true, "brain 行挂在名字列下面");
  assert.deepEqual([brainCard.rel, brainCard.env, brainCard.homeInRel, brainCard.cwdInEnv, brainCard.ctxInEnv], [true, true, true, true, false], "关系行 / 环境行拆开, 环境行不再重复 ctx: " + JSON.stringify(brainCard));
  assert.match(brainCard.ctxInHead, /上下文.*92k \/ 1M · 9%/, "ctx 在名片头 (数值 / 窗口 · 比例): " + JSON.stringify(brainCard));
  assert.equal(brainCard.barPct, "9%", "ctx 占用条宽度 = 比例");
  assert.equal(brainCard.job, false, "职责与「欠的」标题同前缀 → 不画: " + JSON.stringify(brainCard));
  assert.deepEqual(brainCard.usage, { top: "累计用量", model: false, ctx: false, cost: true }, "用量卡只留累计消耗 (无模型 / effort / ctx): " + JSON.stringify(brainCard.usage));
  globalThis.__debts = undefined;
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });   // room= 空: 成员模式 (不落到某个 room, 用量卡才画)
  await page.waitForFunction(() => document.querySelector("#rb-who .rb-brain .rb-model") && document.querySelector("#cx-usage .u-card"), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => (document.querySelector("#rb-who .job") || {}).title), "alice 的职责", "没有同文的账 → 职责单行画出, 悬停 title = 全文");
  globalThis.__stats = undefined;

  // d. 旧链接: ?room=G (无 role) → 名片是 wizard (落点 alice 是成员), 选中 G; ?role=<dm id> → 选中该 dm, 名片是 wizard。
  await page.goto(base + "/role?id=t-ticket&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg", { timeout: 5000 });
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice", null, { timeout: 5000 });
  assert.deepEqual(await ciOn(), [G], "旧链接 ?room=G: 选中 G");
  assert.equal(q().get("role"), TA, "role 补进 URL");
  await page.goto(base + "/role?id=t-ticket&role=" + enc(DM), { waitUntil: "load" });
  await page.waitForFunction((id) => new URLSearchParams(location.search).get("room") === id, DM, { timeout: 5000 });   // 只有 wizard 的 dm 不是对话顶层, 列表里没有它的行: 看地址栏
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice", null, { timeout: 5000 });
  assert.equal(await cardName(), "alice", "?role=<dm id>: 名片是 wizard 不是 room");
  assert.equal(q().get("room"), DM); assert.equal(q().get("role"), TA, "dm 的成员里落点 alice 在 → 用它");
  // 落点 role 不是该 room 的成员 → 用 host: OLD 里只有一个人 (李四, human) 没有 wizard —— 退到第一个 human 成员。
  await page.goto(base + "/role?id=t-ticket&room=" + enc(OLD), { waitUntil: "load" });
  await page.waitForFunction(() => /^human:/.test(new URL(location.href).searchParams.get("role") || ""), null, { timeout: 5000 });
  assert.equal(q().get("role"), "human:U2", "没有 wizard 成员时用第一个 human 成员: " + page.url());
  assert.equal(q().get("room"), OLD);

  // e. 无 room 参数 + 票据 landingRoom=G 且 role 是成员 → 选中 G (detail link); room= 空 → 不选; 落点 room 不存在 / role 非成员 → 不选。
  globalThis.__landing = G;
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
  await page.waitForFunction((id) => document.querySelector('.rv-list .ci.on[data-room="' + id + '"]'), G, { timeout: 5000 });
  assert.equal(await cardName(), "alice"); assert.equal(q().get("room"), G, "落点只在 boot 用一次, 之后 URL 带 room");
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  await page.waitForFunction((id) => document.querySelector('.rv-list .ci.on[data-room="' + id + '"]'), G, { timeout: 5000 });
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
  await ttlRole("alice");
  assert.equal(q().get("room"), "", "room= 空: 明确不选, 不被落点重新选中");
  assert.ok((await ciOn()).includes(G), "无 room 选中; 顶层只按领主分身 (alice) 高亮");
  globalThis.__landing = "chat:wrGone";   // 不存在的 room: 不选
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
  await ttlRole("alice");
  assert.equal(q().get("room"), "", "落点 room 不存在: 不选");
  globalThis.__landing = "";

  // f. popstate: detail 里点进别人 → history.back() 恢复原 role + room。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });
  await page.click('#thread-in .rv-msg[data-id="aa000001.4"] .rv-au');   // bob 的名字 (在 detail 里点, 压返回栈)
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "bob", null, { timeout: 5000 });
  assert.equal(q().get("role"), TB); assert.equal(q().get("room"), G);
  await page.goBack();
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice", null, { timeout: 5000 });
  assert.equal(q().get("role"), TA, "返回: 视角回到 alice"); assert.equal(q().get("room"), G, "返回: room 选中仍是 G");
  // 名片先换、消息流随后才按新视角重画: 等它重画完再断言 (直接读会偶发读到 bob 视角下的靠右行)。
  await page.waitForFunction(() => [...document.querySelectorAll("#thread-in .rv-msg.me")].map((m) => m.getAttribute("data-id")).join() === "aa000001.2,aa000001.3", null, { timeout: 5000 });
  assert.deepEqual(await meAuthors(), ["aa000001.2", "aa000001.3"]);
  await goListView();

  // 补两间 room 再看图:
  //  · HM = alice + 人 (张三): 有 human 成员, 仍画 room 节点, 不收成直连线;
  //  · DM2 = alice + C: C 不在 world.nodes 里 (活跃过滤会筛掉的那种), 成员也得补进图, 两 wizard 的 dm 画成直连线。
  const C = "w" + "3".padStart(12, "0");
  const HM = "user:U1", DM2 = "dm:" + [A, C].sort().join("|");
  ROOMS.push(
    { ...roomFact(HM, "wecom-dm", [
      { who: who("wizard", A), name: "alice", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", A), T0 + 6000), unread: 1 },
    // carol 只在这间三人 room 里 (多人 room 的成员随 room 一起展示): 否则她只靠 DM2 一间两人 dm 连着, 不会出现在图上 (见下面「LeoLane 形态」)。
    { ...roomFact("adhoc:three", "adhoc", [
      { who: who("wizard", A), name: "alice", via: "founder", since: 11, ord: 1, host: true },
      { who: who("wizard", B), name: "bob", via: "invite", since: 12, ord: 2, host: false },
      { who: who("wizard", C), name: "carol", via: "invite", since: 13, ord: 3, host: false },
    ], who("wizard", A), T0 + 6500), unread: 1 },   // 未读角标的验证对象: 落点 room (HM) 页面一开就被记作已读 (f04121a3 起未读 = 查看者游标之后的新消息), 所以不拿它验
    roomFact(DM2, "dm", [
      { who: who("wizard", A), name: "alice", via: "founder", since: 9, ord: 1, host: true },
      { who: who("wizard", C), name: "carol", via: "invite", since: 10, ord: 3, host: false },
    ], who("wizard", A), T0 + 7000),
  );
  WORLD.names[C] = "carol";

  // detail 的定时刷新不能把滚动位置拽走: 滚到中间, 每 4s 回包都有变化, 等 >10s scrollTop 纹丝不动 (含「用户正滚动时延后」)。
  globalThis.__bulk = 1;
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length >= 100, null, { timeout: 8000 });
  await page.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length >= 100, null, { timeout: 8000 });
  const mid = await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2); return t.scrollTop; });
  // 「scroll to bottom」: 滚到中间 (离底 > 80px) 就浮出来, 点它平滑滚到底后收起; 它在 .thread 外一层, 不进滚动内容。
  await page.waitForFunction(() => !document.querySelector("#to-bottom").hidden, null, { timeout: 3000 });
  assert.equal(await page.evaluate(() => document.querySelector("#to-bottom").parentElement.id), "" , "按钮不在 #thread 内");
  assert.equal(await page.evaluate(() => !!document.querySelector("#thread #to-bottom")), false);
  await page.click("#to-bottom");
  await page.waitForFunction(() => { const t = document.querySelector("#thread"); return t.scrollHeight - t.scrollTop - t.clientHeight <= 80 && document.querySelector("#to-bottom").hidden; }, null, { timeout: 5000 });
  await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2); });
  await page.waitForTimeout(10500);
  const mid2 = await page.evaluate(() => ({ top: document.querySelector("#thread").scrollTop, n: window.__ticks }));
  assert.ok(Math.abs(mid2.top - mid) <= 2, "定时刷新后滚动位置不变: " + mid + " → " + mid2.top);
  // 请求在路上时用户又滚了一段: 回包渲染后停在用户滚到的位置, 不被拽回发请求前的位置。
  globalThis.__delay = 1500; globalThis.__reqs = 0;
  await page.waitForFunction(() => true);
  const r0 = globalThis.__reqs;
  await page.waitForFunction(() => document.querySelector("#thread").scrollTop >= 0);
  while (globalThis.__reqs === r0) await new Promise((r) => setTimeout(r, 50));   // 一发刷新请求已出发、回包还要 1.5s
  const moved = await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = t.scrollTop + 400; return t.scrollTop; });
  await page.waitForTimeout(2600);
  const after = await page.evaluate(() => document.querySelector("#thread").scrollTop);
  assert.ok(Math.abs(after - moved) <= 2, "在途请求回来后不把滚动拽回旧位置: " + moved + " → " + after);
  globalThis.__delay = 0;
  globalThis.__bulk = 0;

  // 侧栏拖拽调宽: 单一列表宽度 (localStorage wz.sbw.list); 双击恢复默认。
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
  const sw0 = await page.evaluate(() => ({ side: document.querySelector(".side").getBoundingClientRect().width }));
  assert.ok(Math.abs(sw0.side - 350) < 3, "列表视角默认 25% 宽 (1400 * 0.25): " + sw0.side);
  const hb = await (await page.$(".sb-rs")).boundingBox();
  await page.mouse.move(hb.x + hb.width / 2, hb.y + 200);
  await page.mouse.down();
  await page.mouse.move(hb.x + hb.width / 2 + 120, hb.y + 200, { steps: 4 });
  await page.mouse.up();
  const sw1 = await page.evaluate(() => ({ side: document.querySelector(".side").getBoundingClientRect().width, key: localStorage.getItem("wz.sbw.list"), graph: localStorage.getItem("wz.sbw.graph") }));
  assert.ok(Math.abs(sw1.side - (sw0.side + 120)) < 3 && Number(sw1.key) === Math.round(sw1.side) && sw1.graph === null, "拖动后侧栏宽度被记住 (单一 list 键): " + JSON.stringify(sw1));
  await page.dblclick(".sb-rs");
  const sw2 = await page.evaluate(() => ({ side: document.querySelector(".side").getBoundingClientRect().width, key: localStorage.getItem("wz.sbw.list") }));
  assert.ok(Math.abs(sw2.side - sw0.side) < 3 && sw2.key === null, "双击恢复默认并清掉记录: " + JSON.stringify(sw2));
  // 移动端 (≤760px): 列表 / 图与 chat detail 二选一; 深链进来有 ‹ 返回列表, 从 chat item 点 member / room 进 detail 也有 (单栏下 ‹ 是回列表的唯一显式入口; tbBackOff 只对宽屏三栏生效)。
  await page.setViewportSize({ width: 400, height: 760 });
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  // 深链进来直接是 detail (窄屏 .reading); 先点 ‹ 回到列表 / 图那一页。
  await page.click("#tb-back");
  await page.waitForSelector(".rv-list .ci", { timeout: 5000 });
  await page.waitForSelector(".rv-list .ci", { timeout: 5000 });
  const vis = (sel) => page.evaluate((q) => { const e = document.querySelector(q); return !!e && getComputedStyle(e).display !== "none"; }, sel);
  assert.equal(await vis(".side"), true, "窄屏默认看到列表");
  assert.equal(await vis(".main"), false, "窄屏默认不显示 detail");
  await page.click(".rv-list .ci .av");   // 点行身 (member 入口)
  await page.waitForSelector(".rv-msg", { timeout: 5000 });
  await ttlRole("alice");
  assert.equal(await vis(".main"), true, "点进聊天后窄屏能看到 chat detail");
  assert.equal(await vis(".side"), false, "进入 detail 后列表收起");
  assert.equal(await vis("#tb-back"), true, "点 chat item 的 member 进 detail: 窄屏单栏, 返回键常显 (M-13)");
  await page.goBack();
  await page.waitForFunction(() => !document.querySelector("#app").classList.contains("reading"), null, { timeout: 5000 });
  await page.waitForSelector('.rv-list .ci[data-room="' + G + '"] .nm', { timeout: 5000 });
  await page.click('.rv-list .ci[data-room="' + G + '"] .nm');   // 点话题 (room 入口); 指名 G: 列表按最近消息排, 第一行是后补进来的 user:U1
  await page.waitForSelector(".rv-msg", { timeout: 5000 });
  await ttlIs("群G");
  assert.equal(await vis("#tb-back"), true, "点 chat item 的 room 进 detail: 窄屏单栏, 返回键常显 (M-13)");
  await page.goBack();
  await page.waitForFunction(() => !document.querySelector("#app").classList.contains("reading"), null, { timeout: 5000 });
  assert.equal(await vis(".side"), true, "系统返回: 回列表");
  assert.equal(await vis(".main"), false);

  // 手机: room detail 点返回 (popstate 的 list 格) 后, URL 要跟着当前选中走, 不是压栈时的旧 URL。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
  await ttlRole("alice");
  await page.click("#tb-back");   // history.back → 回列表
  await page.waitForFunction(() => !document.querySelector("#app").classList.contains("reading"), null, { timeout: 5000 });
  // 顶层现在点开的是领主分身的全部记录, 不再是 room: 要选中 room 走 URL / 图 / 消息里的 room 标。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await ttlIs("群G");
  assert.equal(q().get("room"), G);
  await page.goBack();   // 系统返回: 回列表, 选中 (列表高亮) 仍是 G
  await page.waitForFunction(() => !document.querySelector("#app").classList.contains("reading"), null, { timeout: 5000 });
  assert.deepEqual(await ciOn(), [G], "返回列表后选中态没变");
  assert.equal(q().get("room"), G, "URL 与选中态一致 (复制 / 刷新不丢选中): " + page.url());
  // 手机上再点选中的行: 不响应不刷新 —— 直接回 detail 显示已加载的 room (仍选中, 不取消)。
  await page.click('.rv-list .ci[data-room="' + G + '"]');
  await ttlIs("群G");
  assert.equal(await page.evaluate(() => document.querySelector("#app").classList.contains("reading")), true, "点选中项: 进入 detail");
  assert.equal(q().get("room"), G, "仍选中 room: URL room= 不变");
  assert.deepEqual(await ciOn(), [G], "列表高亮仍是 G");

  // 手机: 成员栏默认收着; detail 头右侧「成员 N」入口 (有待交代带红点) 点开 = 同一份成员栏铺成底部抽屉, ✕ 收回, 点待交代条目 = 关抽屉并落到那条消息。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await ttlIs("群G");
  await page.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
  const gsVis = () => page.evaluate(() => { const g = document.querySelector("#gside"); return !g.hidden && getComputedStyle(g).display !== "none"; });
  assert.equal(await gsVis(), false, "手机: 成员栏默认不占位");
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector("#gs-open")).display !== "none" && !!document.querySelector("#gs-open .gs-pip")), true, "手机: 有「成员」入口, 有待交代带红点");
  await page.click("#gs-open");
  assert.equal(await gsVis(), true, "点入口: 抽屉出来");
  await page.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });; await page.waitForTimeout(350);   // 夹具外壳不带 chat.css, 几何断言要贴上; 等滑入动画 (.18s) 走完
  const sheet = await page.evaluate(() => { const r = document.querySelector("#gside").getBoundingClientRect(), x = document.querySelector("#gs-x").getBoundingClientRect(), sc = document.querySelector("#gs-scrim"), sr = sc.getBoundingClientRect(); return { bottom: Math.round(r.bottom), vh: innerHeight, right: Math.round(r.right), left: Math.round(r.left), w: Math.round(r.width), vw: innerWidth, items: document.querySelectorAll("#gside .gs-item").length, xw: Math.round(x.width), xh: Math.round(x.height), xTopRight: x.right > r.right - 12 && x.top < r.top + 12, scrim: !sc.hidden && getComputedStyle(sc).display !== "none" && sr.width === innerWidth }; });
  assert.ok(sheet.bottom === sheet.vh && sheet.right === sheet.vw && sheet.left > 0 && sheet.w < sheet.vw && sheet.items === 3, "抽屉靠右贴底、左边留一条遮罩, 成员都在: " + JSON.stringify(sheet));
  assert.ok(sheet.scrim && sheet.xw >= 44 && sheet.xh >= 44 && sheet.xTopRight, "遮罩盖满全屏; ✕ 在抽屉右上角且触控区 ≥ 44px: " + JSON.stringify(sheet));
  await page.click("#gside .du-card .du-main");
  await page.waitForFunction(() => !document.querySelector("#gside").classList.contains("sheet") && document.querySelector('.rv-msg[data-id="aa000001.3"].hit'), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.querySelector("#gs-scrim").hidden), true, "关抽屉: 遮罩一起收");
  const closed = () => page.waitForFunction(() => !document.querySelector("#gside").classList.contains("sheet") && document.querySelector("#gs-scrim").hidden, null, { timeout: 5000 });
  const urlBefore = await page.evaluate(() => location.href);
  // 四种关法 (✕ / 点遮罩 / Esc / 系统返回): 都只关抽屉, 页面不被带出聊天 (URL 不变, 仍在 detail)
  for (const how of ["x", "scrim", "esc", "back"]) {
    await page.click("#gs-open");
    assert.equal(await gsVis(), true, how + ": 抽屉开");
    if (how === "x") await page.click("#gs-x");
    else if (how === "scrim") await page.mouse.click(8, 400);
    else if (how === "esc") await page.keyboard.press("Escape");
    else await page.goBack();
    await closed();
    assert.equal(await gsVis(), false, how + ": 抽屉收回");
    assert.equal(await page.evaluate(() => location.href), urlBefore, how + ": 页面没被带出聊天 (URL 不变)");
    assert.equal(await page.evaluate(() => document.querySelector("#app").classList.contains("reading")), true, how + ": 仍在 detail");
  }
  // 右滑关闭: 触摸序列 (横向 > 70px 且横分量明显大于竖分量)
  await page.click("#gs-open");
  await page.evaluate(() => {
    const g = document.querySelector("#gside"), mk = (type, x, y) => g.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === "touchend" ? [] : [new Touch({ identifier: 1, target: g, clientX: x, clientY: y })] }));
    mk("touchstart", 100, 300); mk("touchmove", 130, 304); mk("touchmove", 200, 310); mk("touchend", 200, 310);
  });
  await closed();
  assert.equal(await page.evaluate(() => location.href), urlBefore, "右滑关: 页面没被带出聊天");

  // ── 热修 1: 侧栏固定控件在 DOM 里恒只有一个节点 (统计按钮 / 筛选 tabs / 搜索 / 添加入口) ──
  {
    const pg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    const navN = () => pg.evaluate(() => ({
      rows: document.querySelectorAll(".nav-row").length, segs: document.querySelectorAll(".nav-seg").length,
      stats: document.querySelectorAll('.lf [data-nav="stats"]').length, filters: document.querySelectorAll(".lf-seg [data-lf]").length,
      win: document.querySelectorAll(".sp[data-dd=win]").length, sbox: document.querySelectorAll("#sbox").length,
      add: document.querySelectorAll("#side-head .c-new").length,
    }));
    const one = async (why) => assert.deepEqual(await navN(), { rows: 0, segs: 0, stats: 1, filters: 4, win: 0, sbox: 1, add: 1 }, "侧栏固定控件各恒 1 份 (无导航分段 / 无时间筛选器): " + why);
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
    await pg.waitForSelector(".rv-list .ci", { timeout: 5000 });
    await one("初始 (列表)");
    await pg.click('.lf [data-nav="stats"]');
    await pg.waitForTimeout(500);
    await one("打开统计面板");
    await pg.click('.lf [data-nav="stats"]');
    await pg.waitForTimeout(500);
    await one("关闭统计面板");
    await pg.waitForTimeout(4800);   // 过一次定时轮询
    await one("过一次轮询");
    await pg.close();
  }
  // ── current member (视角主体): room 视图下已登录也一样 —— 主体 (视角成员) 自己的话靠右, 登录人 (user) 与别的成员回左。 ──
  {
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" };
    const pg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
    await pg.waitForSelector("#thread-in .rv-msg", { timeout: 5000 });
    await pg.waitForFunction(() => document.querySelector("#thread-in .rv-msg.me"), null, { timeout: 5000 });
    const sides = await pg.evaluate(() => [...document.querySelectorAll("#thread-in .rv-msg[data-id]")].map((m) => [m.getAttribute("data-id"), m.classList.contains("me")]));
    assert.deepEqual(sides.filter((x) => x[1]).map((x) => x[0]), ["aa000001.2", "aa000001.3"], "已登录: 视角成员 alice 的话靠右, 登录人 (U1) 与 bob 回左: " + JSON.stringify(sides));
    await pg.close();
    globalThis.__webMe = null;
  }

  // ── 视角主体 4 种取法 × (气泡左右 + 输入区对齐 + 无「发给」) ──
  {
    const WR = "web:U1|" + A;
    const enc2 = encodeURIComponent;
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" };
    // 先量几何要真样式: 每页都贴 chat.css, 宽 2000 让 640px 上限生效
    const probe = async (url, wait) => {
      const pg = await browser.newPage({ viewport: { width: 2000, height: 800 } });
      await pg.goto(base + url, { waitUntil: "load" });
      await pg.waitForSelector("#thread-in .rv-msg[data-id]", { timeout: 5000 });
      await pg.waitForFunction(() => document.querySelector(".wc-form") && !document.querySelector(".wc-form").hidden, null, { timeout: 5000 });
      await pg.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
      const r = await pg.evaluate(() => {
        const c = document.querySelector("#web-composer").getBoundingClientRect(), f = document.querySelector(".wc-form").getBoundingClientRect();
        return { me: [...document.querySelectorAll("#thread-in .rv-msg.wb[data-id]")].filter((m) => m.classList.contains("me")).map((m) => m.getAttribute("data-id")),
          all: [...document.querySelectorAll("#thread-in .rv-msg.wb[data-id]")].map((m) => m.getAttribute("data-id")),
          left: Math.round(f.left - c.left), right: Math.round(c.right - f.right), txt: document.querySelector("#web-composer").textContent };
      });
      await pg.close();
      assert.ok(!/发给/.test(r.txt), url + " 输入区没有「发给」文案: " + r.txt);
      return r;
    };
    // 1) 成员视图 (没选 room): 主体 = D.role
    globalThis.__webRooms = [G];
    let r = await probe("/role?id=t-ticket&role=" + enc2(TA) + "&room=");
    assert.deepEqual(r.me, msgs.filter((m) => m.author.id === A).map((m) => m.id), "成员视图: 主体 alice 的行靠右"); assert.ok(r.right > r.left + 50, "成员视图输入区靠左: " + JSON.stringify(r));
    // 2) room 视图, D.role 是该 room 的成员 (非 host 的 bob): 主体 = bob, 不是 host alice
    r = await probe("/role?id=t-ticket&role=" + enc2(TB) + "&room=" + enc2(G));
    assert.deepEqual(r.me, ["aa000001.4"], "room 视图 D.role=bob (成员): 只有 bob 的话靠右: " + JSON.stringify(r)); assert.ok(r.right > r.left + 50, "输入区靠左: " + JSON.stringify(r));
    // 3) room 视图, D.role 不是该 room 成员 (人 / 别处的 wizard) → 退 host alice
    r = await probe("/role?id=t-ticket&role=" + enc2("human:U2") + "&room=" + enc2(G));
    assert.deepEqual(r.me, ["aa000001.2", "aa000001.3"], "D.role 非成员: 退 host (alice) 靠右: " + JSON.stringify(r)); assert.ok(r.right > r.left + 50, "输入区靠左: " + JSON.stringify(r));
    // 3b) 没有 host 时退第一个 wizard 成员 (ord 最小的 bob 在前)
    globalThis.__roomOnly = { members: [{ id: B, kind: "wizard", name: "bob", label: "bob", via: "founder", ord: 1, since: 1, host: false }, { id: A, kind: "wizard", name: "alice", label: "alice", via: "invite", ord: 2, since: 2, host: false }, { id: "U1", kind: "human", name: "张三", label: "张三", via: "inbound", ord: 3, since: 3, host: false }],
      msgs: msgs.filter((m) => m.room === G) };
    r = await probe("/role?id=t-ticket&role=" + enc2("human:U2") + "&room=" + enc2(G));
    assert.deepEqual(r.me, ["aa000001.4"], "没有 host: 退第一个 wizard 成员 (bob): " + JSON.stringify(r)); assert.ok(r.right > r.left + 50, "输入区靠左: " + JSON.stringify(r));
    // 4) 纯人 room (没有 wizard): 无主体, 旧布局 —— 已登录 = 登录人 (U1) 靠右, 其余靠左, 输入区整宽不靠左, 仍无「发给」
    const HR = "chat:wrHumans";
    globalThis.__webRooms = [HR];
    globalThis.__roomOnly = { members: [{ id: "U2", kind: "human", name: "李四", label: "李四", via: "inbound", ord: 1, since: 1, host: false }, { id: "U1", kind: "human", name: "张三", label: "张三", via: "inbound", ord: 2, since: 2, host: false }],
      msgs: [{ id: "hh000001.1", seq: 1, at: T0 + 1000, room: HR, roomLabel: "人群", author: who("human", "U2"), authorName: "李四", ord: 1, speak: "human", kind: "say", text: "有人吗", origin: "inbound" },
        { id: "hh000001.2", seq: 2, at: T0 + 2000, room: HR, roomLabel: "人群", author: who("human", "U1"), authorName: "张三", ord: 2, speak: "human", kind: "say", text: "在", origin: "inbound" }] };
    //    D.role 不是本 room 的成员 (人 / 别处的 wizard): 没有 wizard 可退, 才是真的无主体 → 旧布局
    r = await probe("/role?id=t-ticket&role=" + enc2("human:U9") + "&room=" + enc2(HR));
    assert.deepEqual(r.me, ["hh000001.2"], "纯人 room 无主体: 保持旧布局, 登录人靠右: " + JSON.stringify(r));
    assert.ok(Math.abs(r.right - r.left) <= 2, "纯人 room 输入区不靠左 (整宽): " + JSON.stringify(r));
    //    D.role 是本 room 的人类成员: 页面级 current member 含人 (6745c140), 靠右的是 ta 自己 (李四); 登录人成了 ta 视角里的来客 → 输入区靠左 (同 wizard 主体)
    r = await probe("/role?id=t-ticket&role=" + enc2("human:U2") + "&room=" + enc2(HR));
    assert.deepEqual(r.me, ["hh000001.1"], "D.role=人类成员 U2: 以 ta 为 current member, ta 的话靠右: " + JSON.stringify(r));
    assert.ok(r.right > r.left + 50, "有 current member (含人): 输入区靠左: " + JSON.stringify(r));
    globalThis.__roomOnly = undefined; globalThis.__webMe = null; globalThis.__webRooms = undefined;
  }

  // ── profile avatar (登录后住在左栏顶行右端; 窄屏读 detail 时左栏收起, 同一份退回 detail 顶栏): 登录态 = 一枚人头像按钮, 点开浮层 (人名 · 退出); 无「以 X 身份」/ 裸「退出」文字 ──
  {
    const enc = encodeURIComponent, TA = "chat:wrG#guide";
    for (const [label, vp] of [["桌面", { width: 1440, height: 900 }], ["窄屏", { width: 390, height: 844 }]]) {
      globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webAnon = false; globalThis.__logouts = 0;
      const pg = await browser.newPage({ viewport: vp });
      await pg.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
      await pg.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
      // 账号头像两处都有节点 (侧栏顶行 / detail 顶栏, 随宽度只露一处, 8d8d2d43 起): 等的是当前宽度该露的那处, 不是 DOM 里的第一个。
      const slotSel = vp.width > 760 ? ".web-sess.in-side" : ".web-sess.in-head";
      await pg.waitForSelector(slotSel + " .web-avatar", { state: "visible", timeout: 5000 });
      const st = () => pg.evaluate((sel) => {
        const sl = document.querySelector(sel), b = sl.querySelector(".web-avatar"), pop = sl.querySelector(".web-pop");
        const r = pop.hidden ? null : pop.getBoundingClientRect(), br = b.getBoundingClientRect(), box = sl.parentElement.getBoundingClientRect();
        return { txt: pop.hidden ? sl.innerText.trim() : "", expanded: b.getAttribute("aria-expanded"), haspopup: b.getAttribute("aria-haspopup"), tag: b.tagName,
          av: (b.querySelector(".av-h") || {}).textContent, hue: /\bh\d\b/.test((b.querySelector(".av-h") || {}).className || ""),
          open: !pop.hidden, popTxt: pop.textContent.replace(/\s+/g, " ").trim(), logout: !!pop.querySelector(".web-logout"),
          below: r ? r.top >= br.bottom : null, rightAligned: r ? Math.abs(r.right - br.right) <= 2 : null, inView: r ? r.left >= 0 && r.right <= innerWidth : null,
          headOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          slot: sl.closest("#side-head") ? "side" : sl.closest("#chathead") ? "head" : "", inBox: br.right <= box.right + 1 && br.top >= box.top - 1 && br.bottom <= box.bottom + 1,
          inComposer: !!document.querySelector(".web-composer .web-sess"), focus: document.activeElement === b };
      }, slotSel);
      let r = await st();
      assert.ok(r.tag === "BUTTON" && r.av === "张" && r.hue && r.haspopup === "true" && r.expanded === "false", label + ": avatar 是 button (首字 + hue 底色, aria-haspopup / expanded=false): " + JSON.stringify(r));
      assert.ok(!/以\s*张三|身份|退出/.test(r.txt) && r.txt === "张", label + ": 没有「以 … 身份」/ 裸「退出」文字: " + JSON.stringify(r.txt));
      assert.ok(!r.open && !r.headOverflow && r.slot === (vp.width > 760 ? "side" : "head") && r.inBox && !r.inComposer, label + ": 默认浮层关、avatar 在侧栏顶行右端 (窄屏读 detail 时在顶栏)、输入区里没有: " + JSON.stringify(r));
      // 输入框: 气泡 (圆角、轮廓在气泡上、输入区上方无分割线); 没输入不显示「发送」, 有输入 (非纯空白) 才出现; 超过 max-height 才滚动。
      const cv = await pg.evaluate(() => {
        const ta = document.querySelector(".wc-bub textarea"), sb = document.querySelector(".wc-send"), type = (v) => { ta.value = v; ta.dispatchEvent(new Event("input", { bubbles: true })); return !sb.hidden && sb.offsetWidth > 0; };
        const before = !sb.hidden, mid = type("你好"), blank = type("   "), many = type(Array(30).fill("行").join("\n")), ov = getComputedStyle(ta).overflowY, h = ta.offsetHeight;
        type("一行"); const one = getComputedStyle(ta).overflowY, oneScroll = ta.scrollHeight > ta.clientHeight; type("");
        return { before, mid, blank, many, ov, h, one, oneScroll, noSess: !document.querySelector(".web-composer .web-sess"), rad: parseFloat(getComputedStyle(document.querySelector(".wc-bub")).borderTopLeftRadius), line: getComputedStyle(document.querySelector(".web-composer")).borderTopWidth, taBorder: getComputedStyle(ta).borderTopWidth, destRow: !!document.querySelector(".wc-form > .wc-dest") };
      });
      assert.ok(!cv.before && cv.mid && !cv.blank && cv.many, label + ": 没输入 / 纯空白不显示发送, 有输入才出现: " + JSON.stringify(cv));
      assert.ok(cv.ov === "auto" && cv.h <= 150 && cv.one === "hidden" && !cv.oneScroll, label + ": 超过 max-height 才出滚动条, 单行没有滚动条: " + JSON.stringify(cv));
      assert.ok(cv.noSess && cv.rad >= 16 && cv.line === "0px" && cv.taBorder === "0px" && !cv.destRow, label + ": 输入区没有 avatar、气泡圆角、上方无分割线、没有独占一行的落点行: " + JSON.stringify(cv));
      await pg.click(slotSel + " .web-avatar");
      r = await st();
      assert.ok(r.open && r.expanded === "true" && r.logout && /张三/.test(r.popTxt) && /退出/.test(r.popTxt), label + ": 点 avatar 出浮层 (人名 + 退出): " + JSON.stringify(r));
      assert.ok(r.rightAligned && r.below && r.inView && !r.headOverflow, label + ": 浮层锚在 avatar 下方、右对齐、不出屏: " + JSON.stringify(r));
      await pg.mouse.click(vp.width / 2, vp.height - 40);   // 点外部 (页面底部)
      r = await st();
      assert.ok(!r.open && r.expanded === "false", label + ": 点浮层外部关闭: " + JSON.stringify(r));
      await pg.click(slotSel + " .web-avatar");
      assert.ok((await st()).open, label + ": 再点开");
      await pg.click(slotSel + " .web-avatar");
      assert.ok(!(await st()).open, label + ": 再点 avatar = 收起");
      await pg.click(slotSel + " .web-avatar");
      await pg.keyboard.press("Escape");
      r = await st();
      assert.ok(!r.open && r.expanded === "false" && r.focus, label + ": Esc 关闭, 焦点回 avatar: " + JSON.stringify(r));
      await pg.focus(slotSel + " .web-avatar"); await pg.keyboard.press("Enter");
      assert.ok((await st()).open, label + ": 键盘 Enter 可开");
      await pg.click(slotSel + " .web-pop .web-logout");
      await pg.waitForSelector(slotSel + " .web-login", { state: "visible", timeout: 5000 });
      assert.equal(await pg.evaluate(() => document.querySelectorAll(".web-sess .web-avatar").length === 0), true, label + ": 退出后 avatar 消失, 回「输入凭据」");
      assert.equal(globalThis.__logouts, 1, label + ": 点退出发了一次 POST /api/web/logout");
      await pg.close();
    }
    globalThis.__webMe = null; globalThis.__webAnon = false; globalThis.__logouts = 0;
  }

  // ── P3b: 成员视图 (无 room) 底部输入框 + 落点行 ──
  {
    const WR = (uid) => "web:U1|" + uid;   // 登录人 U1 与成员的 web 1:1 (webEnc("U1") = "U1")
    const mvOpen = async (pg, role, vp) => {
      await pg.goto(base + "/role?id=t-ticket&role=" + enc(role) + "&room=", { waitUntil: "load" });
      await pg.waitForSelector("#thread-in .rv-msg", { timeout: 5000 });
    };
    const dest = (pg) => pg.evaluate(() => ({
      composer: !!document.querySelector("#web-composer") && !document.querySelector("#web-composer").hidden,
      form: !!document.querySelector(".wc-form") && !document.querySelector(".wc-form").hidden,
      dest: ((document.querySelector(".wc-dest") || {}).hidden ? "" : (document.querySelector(".wc-dest") || {}).textContent || "").replace(/\s+/g, " ").trim(),
      note: ((document.querySelector(".wc-note") || {}).hidden ? "" : (document.querySelector(".wc-note") || {}).textContent || "").trim(),
      echoes: [...document.querySelectorAll(".web-echo")].map((e) => [e.classList.contains("me"), e.querySelector(".rv-tx").textContent.trim(), e.textContent.includes("→")]),
    }));
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" };
    globalThis.__webRooms = [G];   // 登录人在群 G 有写权; alice 在座, bob 也在座
    globalThis.__says = []; globalThis.__landRows = undefined;
    const pg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await mvOpen(pg, TA);
    await pg.waitForFunction(() => document.querySelector(".wc-form") && !document.querySelector(".wc-form").hidden, null, { timeout: 5000 });
    let d = await dest(pg);
    assert.ok(d.composer && d.form, "登录态成员视图有输入框: " + JSON.stringify(d));
    assert.match(d.dest, /^你和它的对话/, "落点行只写 room (不再有「发给 xx」): " + d.dest);
    assert.ok(!/发给/.test(d.dest) && !(await pg.evaluate(() => document.querySelector("#web-composer").textContent.includes("发给"))), "成员视图输入区没有「发给」文案");
    // 视角翻转: 成员 alice 自己的行靠右 (.me), 与它对话的人 / 其它成员回左; 输入区收窄靠左
    const mvSides = await pg.evaluate(() => [...document.querySelectorAll("#thread-in .rv-msg.wb[data-id]")].map((m) => [m.getAttribute("data-id"), m.classList.contains("me")]));
    const aliceRows = msgs.filter((m) => m.author.kind === "wizard" && m.author.id === A).map((m) => m.id);
    assert.ok(mvSides.length > 0, "成员视图有账本行");
    mvSides.forEach(([id, me]) => assert.equal(me, aliceRows.includes(id), "成员视图: 只有 alice 自己的行靠右 " + id));
    // 夹具外壳不带 chat.css: 量几何要另开一页把真样式贴上 (不影响本页后面的无样式断言)
    const pgs = await browser.newPage({ viewport: { width: 2000, height: 800 } });
    await mvOpen(pgs, TA);
    await pgs.waitForFunction(() => document.querySelector(".wc-form") && !document.querySelector(".wc-form").hidden, null, { timeout: 5000 });
    await pgs.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    const geo = await pgs.evaluate(() => {
      const c = document.querySelector("#web-composer").getBoundingClientRect(), f = document.querySelector(".wc-form").getBoundingClientRect();
      return { left: Math.round(f.left - c.left), right: Math.round(c.right - f.right), mv: document.querySelector("#web-composer").classList.contains("mv"), w: Math.round(c.width) };
    });
    assert.ok(geo.right > geo.left + 50, "输入区靠左 (右侧留白明显大于左侧): " + JSON.stringify(geo));
    await pgs.close();
    assert.equal(await pg.evaluate(() => document.querySelectorAll(".wc-dsel").length), 1, "有其它候选 room → 可展开");
    // 发到默认 web 1:1: 请求打到 web:U1|<alice uid>, 不带 to; 回显靠右、不画「→」
    const ta = pg.locator("#web-composer textarea");
    await ta.fill("你好 alice"); await ta.press("Enter");
    await pg.waitForFunction(() => document.querySelector(".web-echo"), null, { timeout: 3000 });
    assert.equal(globalThis.__says.length, 1, "发出了一次");
    assert.equal(globalThis.__says[0].room, WR(A), "默认落点 = 登录人与成员的 web 1:1: " + JSON.stringify(globalThis.__says[0]));
    assert.equal(globalThis.__says[0].to, undefined, "默认 1:1 不带 to");
    d = await dest(pg);
    assert.deepEqual(d.echoes, [[false, "你好 alice", false]], "成员视图回显在左 (人是客体) 且不画 →: " + JSON.stringify(d.echoes));
    // 账本里出现真行 (轮询到): 回显撤掉, 真行只一份且靠右
    globalThis.__landRows = [{ id: "zz1.1", seq: 1, at: Date.now(), room: WR(A), roomLabel: "web", author: who("human", "U1"), authorName: "张三", ord: 2, speak: "human", kind: "say", text: "你好 alice", origin: "inbound", via: "web" }];
    await pg.waitForFunction(() => !document.querySelector(".web-echo") && document.querySelector('.rv-msg[data-id="zz1.1"]'), null, { timeout: 9000 });
    assert.equal(await pg.evaluate(() => document.querySelectorAll('.rv-msg[data-id="zz1.1"]').length), 1, "真行不重复");
    assert.equal(await pg.evaluate(() => document.querySelector('.rv-msg[data-id="zz1.1"]').classList.contains("me")), false, "成员视图真行 (登录人说的) 在左");
    // 过一次轮询: 输入内容 / 焦点 / 落点都在
    await ta.fill("没发完的草稿"); await ta.focus();
    await pg.waitForTimeout(4800);
    const keep = await pg.evaluate(() => ({ v: document.querySelector("#web-composer textarea").value, f: document.activeElement === document.querySelector("#web-composer textarea") }));
    assert.deepEqual(keep, { v: "没发完的草稿", f: true }, "轮询不丢草稿 / 焦点: " + JSON.stringify(keep));
    // 切落点: 展开 → 选群 G → 落点行变 → 草稿还在 → 发出去打到 G 且点名 alice
    await pg.click(".wc-dsel");
    assert.equal(await pg.evaluate(() => getComputedStyle(document.querySelector(".wc-dlist")).display), "block", "展开了候选列表");
    const opts = await pg.evaluate(() => [...document.querySelectorAll(".wc-dopt")].map((o) => o.getAttribute("data-room")));
    assert.deepEqual(opts, [WR(A), G], "候选 = 默认 1:1 + 登录人有写权且 alice 在座的 room (dm 没写权不在): " + JSON.stringify(opts));
    await pg.click('.wc-dopt[data-room="' + G + '"]');
    d = await dest(pg);
    assert.match(d.dest, /^群G/, "落点切到群 G: " + d.dest);
    assert.equal(await pg.evaluate(() => document.querySelector("#web-composer textarea").value), "没发完的草稿", "切落点不丢字");
    await pg.waitForTimeout(4800);   // 轮询之后落点还是 G
    assert.match((await dest(pg)).dest, /^群G/, "过一次轮询落点仍是 G");
    await ta.press("Enter");
    await pg.waitForFunction(() => document.querySelectorAll(".web-echo").length >= 1, null, { timeout: 3000 });
    await pg.waitForTimeout(300);
    assert.equal(globalThis.__says.length, 2);
    assert.deepEqual([globalThis.__says[1].room, globalThis.__says[1].to], [G, A], "切落点后打到新 room, 点名 alice (与在群里直接 @ 它一致): " + JSON.stringify(globalThis.__says[1]));
    // 换成员: 落点复位到「你和它的对话」
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=", { waitUntil: "load" });
    await pg.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "bob", null, { timeout: 5000 });
    await pg.waitForFunction(() => /^你和它的对话/.test(((document.querySelector(".wc-dest") || {}).textContent || "").trim()) && document.querySelector("#rb-who .nm").textContent.trim() === "bob", null, { timeout: 5000 });
    assert.match((await dest(pg)).dest, /^你和它的对话/, "换成员 → 落点复位");
    await pg.close();
    // 没登录: 提示「输入凭据」, 没有输入框
    globalThis.__webMe = null; globalThis.__webRooms = undefined;
    const pa = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await mvOpen(pa, TA);
    await pa.waitForTimeout(400);
    const anon = await dest(pa);
    assert.equal(anon.form, false, "未登录: 没有输入框");
    assert.equal(await pa.evaluate(() => !!document.querySelector("#web-composer textarea") && document.querySelector("#web-composer textarea").offsetParent !== null), false, "输入框不可见");
    await pa.close();
    // 窄屏: 输入框整块在屏内, 不被底部状态条盖住
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webRooms = [G];
    const pm = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await pm.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
    await pm.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });   // 夹具外壳不带 chat.css: 几何 / 遮挡断言要贴真样式才有意义
    await pm.waitForFunction(() => document.querySelector(".wc-form") && !document.querySelector(".wc-form").hidden, null, { timeout: 5000 });
    const vis = await pm.evaluate(() => {
      const r = document.querySelector("#web-composer").getBoundingClientRect(), ta = document.querySelector("#web-composer textarea").getBoundingClientRect();
      const hit = document.elementFromPoint(ta.left + ta.width / 2, ta.top + ta.height / 2);
      return { bottom: Math.round(r.bottom), vh: innerHeight, hitInComposer: !!(hit && hit.closest("#web-composer")) };
    });
    assert.ok(vis.bottom <= vis.vh && vis.hitInComposer, "窄屏输入框在屏内且没被别的东西盖住: " + JSON.stringify(vis));
    await pm.close();
    globalThis.__webMe = null; globalThis.__webRooms = undefined; globalThis.__says = []; globalThis.__landRows = undefined;
  }


  // ── 欠 / 被欠 + 返回 + 「对谁说 / 私聊」(人 2026-12-28) ──
  {
    const at = Date.now() - 20 * 60000;
    globalThis.__debts = { owes: [{ msg: "aa000001.1", room: G, roomLabel: "群G", title: "做点事", other: "bob", otherWho: { kind: "wizard", id: B }, kind: "ask", at }], owesTotal: 1, owed: [], owedTotal: 0 };
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webRooms = [G]; globalThis.__says = [];
    const pg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
    await pg.waitForSelector(".gside .du-card", { timeout: 5000 });
    // 同一份欠 / 被欠只写一处: 右栏「成员」面板有, 左上名片 (user profile) 没有
    assert.equal(await pg.evaluate(() => document.querySelectorAll("#rb-who .du-card, #rb-who .wz-row").length), 0, "名片里没有欠 / 被欠");
    const it = await pg.evaluate(() => { const r = document.querySelector(".gside .du-card"); return { hd: r.querySelector(".du-hd").textContent, who: r.querySelector(".du-wh").textContent, node: r.querySelector("button.du-wh").getAttribute("data-node"), age: r.querySelector(".du-age").textContent, rm: !!r.querySelector(".du-rm") }; });
    assert.equal(it.hd, "bob：做点事", "member 名在事项前面, 冒号分隔: " + JSON.stringify(it)); assert.equal(it.who, "bob"); assert.ok(it.node, "对象名可点: " + JSON.stringify(it)); assert.match(it.age, /分钟/); assert.equal(it.rm, false, "不展示 room / workspace 名");
    // member 名与事项内容是 inline 流动 (同一行接续, 不是左右分块): 真样式下量名字与标题首行的位置。
    await pg.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    const lay = await pg.evaluate(() => {
      const r = document.querySelector(".gside .du-card"), nm = r.querySelector(".du-hd .du-wh"), t = r.querySelector(".du-t");
      const a = nm.getBoundingClientRect(), range = document.createRange(); range.selectNodeContents(t);
      const b = range.getClientRects()[0];
      return { sameLine: Math.abs(b.top - a.top) <= 4 && b.left >= a.right, mainTag: r.querySelector(".du-main").tagName };
    });
    assert.ok(lay.sameLine && lay.mainTag === "SPAN", "member 名与事项内容 inline 同一行 (不左右分块): " + JSON.stringify(lay));
    // 点账 → 那一行已在当前 chat detail (成员的全部记录) 里: 不切视角、不压返回栈, 直接定位 + 高亮
    await pg.click(".gside .du-card .du-main");
    await pg.waitForFunction(() => { const r = document.querySelector('.rv-msg[data-id="aa000001.1"]'); return r && r.classList.contains("hit"); }, null, { timeout: 5000 });
    assert.equal(await pg.evaluate(() => !!document.querySelector("#tb-jb")), false, "记录已在当前 chat detail: 点账不切视角, 顶栏不出返回");
    assert.match(await pg.evaluate(() => document.querySelector(".rv-ttl").textContent), /^alice：/, "仍留在成员的全部记录视图 (组合视图起标题 = 成员：自动补全的 rooms, 不再写「的全部聊天记录」)");
    // 点对象名 → 换到 ta 的视角, 也有返回
    await pg.click(".gside .du-card button.du-wh");
    await pg.waitForFunction(() => document.querySelector("#tb-jb") && /bob/.test(document.querySelector(".rv-ttl").textContent), null, { timeout: 5000 });
    await pg.close();

    // 能直接发话的 room 里有多位 wizard → 「对谁说」(host 缺省, 可改选, 点名 to); 头右侧不再有「全部记录」按钮
    const pr = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await pr.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
    await pr.waitForFunction(() => document.querySelector(".wc-bar") && !document.querySelector(".wc-bar").hidden, null, { timeout: 5000 });
    assert.equal(await pr.evaluate(() => !!document.querySelector("#rv-all")), false, "头右侧没有「全部记录」按钮");
    const bar = await pr.evaluate(() => ({ lab: document.querySelector(".wc-lab").textContent, opts: [...document.querySelectorAll(".wc-topt")].map((o) => o.getAttribute("data-val") + ":" + o.querySelector(".wc-tott").textContent), note: document.querySelector(".wc-note").textContent }));
    assert.equal(bar.lab, "对谁说");
    assert.ok(bar.opts[0].startsWith(":") && /host/.test(bar.opts[0]) && bar.opts.length >= 2, "缺省 = host, 另有成员可选: " + JSON.stringify(bar));
    await pr.click(".wc-to");
    await pr.waitForSelector(".wc-pick.open .wc-topt", { timeout: 3000 });
    const picked = await pr.evaluate(() => document.querySelectorAll(".wc-pick.open .wc-topt")[1].getAttribute("data-val"));
    await pr.click(".wc-pick.open .wc-topt:nth-child(2)");
    assert.equal(await pr.evaluate(() => !!document.querySelector(".wc-pick.open")), false, "选完收起下拉");
    await pr.locator("#web-composer textarea").fill("点名说一句"); await pr.locator("#web-composer textarea").press("Enter");
    await pr.waitForFunction(() => document.querySelectorAll(".web-echo").length >= 1, null, { timeout: 3000 });
    assert.deepEqual([globalThis.__says[0].room, globalThis.__says[0].to], [G, picked], "选了成员 → say 带 to: " + JSON.stringify(globalThis.__says[0]));
    await pr.close();

    // 不能直接发话的 room (没放行): 不再写「不开放」, 有 wizard 就是「私聊」(host 缺省), 发进 web 1:1
    globalThis.__webRooms = []; globalThis.__says = [];
    const pp = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await pp.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
    await pp.waitForFunction(() => document.querySelector(".wc-bar") && !document.querySelector(".wc-bar").hidden, null, { timeout: 5000 });
    assert.equal(await pp.evaluate(() => document.querySelector(".wc-lab").textContent), "私聊");
    assert.equal(await pp.evaluate(() => /不开放/.test(document.querySelector("#web-composer").textContent)), false, "不再出现「不开放 web 发话」");
    await pp.close();
    globalThis.__debts = undefined; globalThis.__webMe = null; globalThis.__webRooms = undefined; globalThis.__says = [];
  }

  // ── 依赖图里的 duty 当前 chat detail 里已有那一行: 点卡直接定位, 不切视角 (顶栏不出返回) ──
  {
    const dutyNode = { id: "aa000001.3@x", msg: "aa000001.3", room: G, roomLabel: "群G", title: "查一下配置", kind: "ask", at: T0 + 3000, open: true, holder: "bob", holderWho: who("wizard", B), asker: "alice", askerWho: who("wizard", A), focus: true };
    globalThis.__graph = { total: 1, after: [], nodes: [dutyNode] };
    const jp = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await jp.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
    await jp.waitForSelector('.gside .du-card[data-du-card="aa000001.3"]', { timeout: 5000 });
    await jp.waitForSelector('.rv-msg[data-id="aa000001.3"]', { timeout: 5000 });
    await jp.click('.gside .du-card[data-du-card="aa000001.3"] .du-main');
    await jp.waitForFunction(() => { const r = document.querySelector('.rv-msg[data-id="aa000001.3"]'); return r && r.classList.contains("hit"); }, null, { timeout: 5000 });
    assert.equal(await jp.evaluate(() => !!document.querySelector("#tb-jb")), false, "记录已在当前 chat detail: 点依赖图的 duty 不切视角, 顶栏不出返回");
    assert.match(await jp.evaluate(() => document.querySelector(".rv-ttl").textContent), /^alice：/, "仍留在成员的全部记录视图 (组合视图起标题 = 成员：自动补全的 rooms, 不再写「的全部聊天记录」)");
    await jp.close();
    globalThis.__graph = undefined;
  }

  // 6E) 行带 unreadBy: 列表每一行按自己的成员 (领主 / 成员 wizard) 取未读 —— 页面一打开就显示, 不必先点开那一行切视角。
  //     未读是查看者游标 (f04121a3), 首次见到某间 room 才用 unreadBy 反推起点。
  const mem3 = (ids) => ids.map((id, i) => ({ who: who("wizard", id), name: "m" + i, via: "invite", since: 50 + i, ord: i + 1, host: i === 0 }));
  const oldAt = Date.now() - 3 * 86400000;
  const unreadMine = { ...roomFact("adhoc:unmine", "adhoc", mem3([A, B, C]), who("wizard", A), oldAt), last: { seq: 9, at: oldAt }, unread: 2 };
  const dutyRoom = { ...roomFact("adhoc:duty3", "adhoc", mem3([A, B, C]), who("wizard", A)), openDuties: 3, unread: 0 };
  const unreadRecent = { ...unreadMine, last: { seq: 9, at: Date.now() - 60_000 } };
  // 视角是 alice: 这间 room 里 alice 的未读是 0、成员 bob 有 4 条 —— 行的持有人是 bob, 角标显示 4 (不点它、不切视角)。
  const unreadBob = { ...roomFact("adhoc:bobunread", "adhoc", mem3([A, B, C]), who("wizard", B), Date.now() - 60_000), last: { seq: 9, at: Date.now() - 60_000 }, unread: 0, unreadBy: { [B]: 4 } };
  globalThis.__extraRooms = [unreadRecent, dutyRoom, unreadBob]; globalThis.__extraNodes = [];
  globalThis.__tree = treeOf(["adhoc:duty3", "adhoc:unmine", HM]).concat([{
    card: { key: "k:adhoc:bobunread", msg: "k.bobunread", room: "adhoc:bobunread", holder: who("wizard", B), holderName: "bob", title: "bob 的对话", openedAt: T0, blocker: "running" },
    children: [], summary: "running", descendants: 0, closed: 0,
  }]);
  const pgD = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  // 未读 = last.seq − 查看者游标 (f04121a3), 游标存 localStorage、整个 context 共用: 这一页要验「首次见到这些 room 的未读」, 先清游标。
  await pgD.addInitScript(() => { localStorage.removeItem("corps.role.seenSeq.v2"); });
  // 落在 chat:wrG (不在这几行里): 成员页 (room= 空) 会把第一行 role 匹配的行当「选中行」, 选中行角标恒为 0 (b6ba7cc0), 第一行 adhoc:unmine 就验不到了。
  await pgD.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await pgD.waitForSelector(".rv-list .ci", { timeout: 5000 });
  await pgD.waitForTimeout(300);
  const badges = await pgD.evaluate(() => ({
    nums: Object.fromEntries([...document.querySelectorAll(".rv-list .ci")].map((b) => [b.getAttribute("data-room"), (b.querySelector(".ub") || {}).textContent || ""])),
    chip: !!document.querySelector('.rv-list .ci[data-room="adhoc:duty3"] .l2 > :not(.pv)'),
    unTip: (document.querySelector('.rv-list .ci[data-room="adhoc:unmine"] .ub') || {}).title,
    unTipBob: (document.querySelector('.rv-list .ci[data-room="adhoc:bobunread"] .ub') || {}).title,
  }));
  assert.equal(badges.nums["adhoc:unmine"], "2", "列表角标 = 未读数: " + JSON.stringify(badges));
  assert.equal(badges.nums["adhoc:bobunread"], "4", "unreadBy: 行按自己的成员 bob 取未读, 视角还是 alice、没点这一行就显示: " + JSON.stringify(badges));
  assert.match(badges.unTipBob, /未读 4 条/, "unreadBy 角标悬停: " + badges.unTipBob);
  assert.equal(badges.nums["adhoc:duty3"], "", "只有未决 duty、没有未读 → 列表不再画角标");
  assert.equal(badges.chip, false, "第二行末尾不再挂状态 (有未收口的账也不挂): " + JSON.stringify(badges));
  assert.match(badges.unTip, /未读 2 条/, "角标悬停: " + badges.unTip);
  // 查看者未读: 点该行 (openMember 路径) 立即消角标, 刷新后仍消 (seenSeq 按查看者落 localStorage)。
  await pgD.click('.rv-list .ci[data-room="adhoc:unmine"]');
  await pgD.waitForFunction(() => !document.querySelector('.rv-list .ci[data-room="adhoc:unmine"] .ub'), null, { timeout: 3000 });
  await pgD.reload({ waitUntil: "load" });
  await pgD.waitForSelector(".rv-list .ci", { timeout: 5000 });
  await pgD.waitForTimeout(300);
  const afterReload = await pgD.evaluate(() => (document.querySelector('.rv-list .ci[data-room="adhoc:unmine"] .ub') || {}).textContent || "");
  assert.equal(afterReload, "", "点击后刷新该行不再亮红点: " + afterReload);
  await pgD.close();
  globalThis.__extraRooms = []; globalThis.__extraNodes = []; globalThis.__tree = undefined;
  globalThis.__extraRooms = []; globalThis.__extraNodes = []; globalThis.__tree = undefined;


  // ── 频道 / 帖子列表头像: 没有领主的频道 = 标题全名色块; 帖子的 host 是 alice (领主, 领地 /w/wezard) = 领地全名 ──
  {
    const CH = "chat:CiCMchan", P = "chat:opkPost1", MU = "w" + "9".padStart(12, "0");
    globalThis.__extraRooms = [
      { ...roomFact(CH, "channel", [], undefined), monitor: { who: who("wizard", MU), name: "mon" }, channel: { id: "CiCMchan", name: "研发频道" } },
      { ...roomFact(P, "topic-post", [{ who: who("wizard", A), name: "alice", via: "founder", since: 1, ord: 1, host: true }], who("wizard", A)), monitor: { who: who("wizard", MU), name: "mon" }, channel: { id: "CiCMchan", name: "研发频道" }, rootPost: "p1" },
    ];
    globalThis.__channels = [{ id: "CiCMchan", name: "研发频道" }];
    globalThis.__extraNodes = [{ target: "chat:CiCMchan#monitor", kind: "wizard", uid: MU, name: "mon", label: "mon", base: CH, tag: "monitor", chat: "", busy: false, alive: true, lastTs: T0 + 5000, rels: [] }];
    const pg = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.waitForSelector(".rv-list .ci", { timeout: 5000 });
    const avatars = await pg.evaluate(() => Object.fromEntries([...document.querySelectorAll(".rv-list .ci")].map((b) => [b.getAttribute("data-room"), (b.querySelector(".av") || {}).textContent])));
    const chTitle = await pg.evaluate((c) => document.querySelector('.rv-list .ci[data-room="' + c + '"] .nm').textContent, CH);
    assert.deepEqual([avatars[CH], avatars[P]], [chTitle, "wezard"], "列表头像: 没有领主的频道 = 标题全名; 帖子的 host 是 alice (领主, 领地 /w/wezard) = 领地全名: " + JSON.stringify(avatars));
    const tiles = await pg.evaluate((ids) => ids.map((id) => !!document.querySelector('.rv-list .ci[data-room="' + id + '"] .av.lord')), [CH, P]);
    assert.deepEqual(tiles, [true, true], "频道 / 帖子头像是 .av.lord 色块");
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__extraNodes = []; globalThis.__channels = [];
  }

  // ── 侧栏 topic room 名: 首条人话缩略 (同框撞名追加「· 帖xxxxxx」), 没有就「帖 xxxxxx」──
  {
    const demo = demoChannelWorld();
    globalThis.__extraRooms = demo.rooms; globalThis.__extraNodes = demo.nodes; globalThis.__channels = demo.channels;
    globalThis.__world = { uidTargets: demo.uidTargets, chatNames: demo.chatNames, names: demo.names, humanNames: demo.humanNames };
    const pg = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.waitForSelector(".rv-list .ci", { timeout: 5000 });
    const names = await pg.evaluate(() => [...document.querySelectorAll(".rv-list .ci .t .nm")].map((t) => t.textContent.trim()));
    assert.ok(["帮我看看这个报错 · 帖a1b2c3", "帮我看看这个报错 · 帖d4e5f6", "帖 g7h8i9", "帖 old001"].every((t) => names.includes(t)), "侧栏 topic room 名 = 首条人话缩略 / 撞名消歧 / 退回「帖 xxxxxx」: " + JSON.stringify(names));
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__extraNodes = []; globalThis.__channels = []; globalThis.__world = undefined;
  }


  // ── P4a: duty 统一组件 (状态表单一来源) · 房间「事项」段 · 成员模式两组 · 名片一行 ──
  {
    const U1 = who("human", "U1");
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webRooms = [G];
    globalThis.__ball = { "human:U1": 1 };
    // 开着: .7 球在登录人 U1 手里 (等你) · .8 服务端判了 late (逾期) · .9 开了 3 小时但服务端没给 late (= 进行中, 前端不再按时长猜) · 基线 .3 进行中;
    // 已关: .3 被 .4 以 done 交代, .1 被 .2 以 passed 关 (无需答复, 与已交代不同词)。
    globalThis.__duties = [
      { key: "aa000001.7@human:U1", msg: "aa000001.7", seq: 7, kind: "ask", at: T0 + 6000, asker: who("wizard", A), askerName: "alice", holder: U1, holderName: "张三", slot: "human:U1", summary: "要不要发版", title: "要不要发版", ball: { who: U1, name: "张三" } },
      { key: "aa000001.8@wizard:" + B, msg: "aa000001.8", seq: 8, kind: "task", at: Date.now() - 2 * 3600000, asker: who("wizard", A), askerName: "alice", holder: who("wizard", B), holderName: "bob", slot: "wizard:" + B, summary: "整理日志", title: "整理日志", late: true },
      { key: "aa000001.9@wizard:" + B, msg: "aa000001.9", seq: 9, kind: "task", at: Date.now() - 3 * 3600000, asker: who("wizard", A), askerName: "alice", holder: who("wizard", B), holderName: "bob", slot: "wizard:" + B, summary: "慢活", title: "慢活" },
    ];
    globalThis.__closedMarks = { "aa000001.4": [{ ask: "aa000001.3", title: "查一下配置", askerName: "alice", holderName: "bob", at: T0 + 3000, closedAt: T0 + 4000, status: "done", commits: [] }],
      "aa000001.2": [{ ask: "aa000001.1", title: "谁来搭把手", askerName: "张三", holderName: "alice", at: T0 + 1000, closedAt: T0 + 2000, status: "passed", commits: [] }] };
    globalThis.__dutyMarks = { "aa000001.3": [{ holderName: "bob", open: false, status: "done", at: T0 + 3000, closedAt: T0 + 4000, closeMsg: "aa000001.4" }] };
    // 服务端 graph (room 模式依赖树): 开着 4 条 (.9 是 .8 的子件, .3 的派活人在室外 = 一张 ctx 上下文卡) + 已关 2 条 (done / passed, 带关账行)。
    const gn = (msg, o) => ({ id: msg + "@x", msg, room: G, roomLabel: "g", title: msg, kind: "task", at: T0, open: true, holder: "bob", holderWho: who("wizard", B), asker: "alice", askerWho: who("wizard", A), focus: true, ...o });
    globalThis.__roomGraph = { total: 6, after: [], nodes: [
      // 数组顺序 = 服务端 dutyGraphOf 的输出顺序: 开账时间降序 (新的在上); 前端按它分根 / 分兄弟, 不再另排 (见 ②c)。
      gn("aa000001.7", { title: "要不要发版", kind: "ask", at: T0 + 6000, holder: "张三", holderWho: U1, ball: { who: U1, name: "张三" } }),
      gn("aa000001.3", { title: "查一下配置", at: T0 + 3000, asker: "carol", askerWho: who("wizard", "w" + "3".padStart(12, "0")), focus: undefined, ctx: true }),
      gn("k-ok", { msg: "aa000001.3", title: "查一下配置 (旧)", at: T0 + 1000, open: false, status: "done", closedAt: T0 + 4000, closeMsg: "aa000001.4" }),
      gn("k-pass", { msg: "aa000001.1", title: "谁来搭把手", at: T0, open: false, status: "passed", closedAt: T0 + 2000, closeMsg: "aa000001.2", asker: "张三", askerWho: U1, holder: "alice", holderWho: who("wizard", A) }),
      gn("aa000001.8", { title: "整理日志", at: Date.now() - 2 * 3600000, late: true }),
      gn("aa000001.9", { title: "慢活", at: Date.now() - 3 * 3600000, parent: "aa000001.8@x" }),
    ] };
    const pg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
    await pg.waitForSelector("#gside .du-card", { timeout: 5000 });
    // 夹具外壳不带 chat.css (其余用例按无样式的结构断言); 这一段要量几何, 就把真样式贴上。
    await pg.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    // ① 依赖树 (与成员名片同一个 dagHTML) 在成员段之上; 根按时间、子件缩进在父卡下; 状态词来自状态表。
    const secs = await pg.evaluate(() => [...document.querySelectorAll("#gside .cx-sec")].map((x) => (x.querySelector(".cx-sh") || {}).textContent.replace(/\s+/g, " ").trim()));
    assert.deepEqual(secs.slice(0, 2), ["成员 3", "依赖全部 6进行中 4"], "成员段在依赖树之上 (594095cb), 筛选 = 全部 / 进行中 带件数 (6dad1435; 全部 6 / 进行中 4): " + JSON.stringify(secs));
    assert.equal(await pg.evaluate(() => document.querySelectorAll("#gside section").length), 0, "右栏不用 <section>: 页面共用样式给 section 白底 + 边框 (detail-render), 会把每段框成一张卡");
    assert.equal(await pg.evaluate(() => document.querySelectorAll("#gside .du-list").length), 0, "没有第二套平铺卡 (du-list): room 模式与成员模式同一棵树");
    const orderOf = () => pg.evaluate(() => [...document.querySelectorAll("#cx-duties .du-card")].map((c) => [c.getAttribute("data-du-card"), c.querySelector(".du-pill").getAttribute("data-du"), c.querySelector(".du-w").textContent, !!c.closest(".dg-k")]));
    // 6dad1435 起依赖图默认「全部」(已交代 / 无需答复的也在, 按服务端数组位置插入); 切「进行中」才只剩未完成的。
    assert.deepEqual(await orderOf(), [["aa000001.7", "wait", "等你", false], ["aa000001.3", "doing", "进行中", false], ["aa000001.3", "ok", "已交代", false], ["aa000001.1", "passed", "无需答复", false], ["aa000001.8", "late", "逾期", false], ["aa000001.9", "doing", "进行中", true]],
      "默认「全部」: 六张卡, 根新的在上, .9 缩进在 .8 下: " + JSON.stringify(await orderOf()));
    await pg.click('#cx-duties [data-dagf="open"]');
    const order = await orderOf();
    assert.deepEqual(order, [["aa000001.7", "wait", "等你", false], ["aa000001.3", "doing", "进行中", false], ["aa000001.8", "late", "逾期", false], ["aa000001.9", "doing", "进行中", true]],
      "未完成: 根新的在上 (.7 → .3 → .8), .9 缩进在 .8 下; 逾期只认服务端 late: " + JSON.stringify(order));
    assert.equal(await pg.evaluate(() => document.querySelectorAll("#cx-duties .dg-i.ctx").length), 1, "室外上下文 (ctx) 画淡: 一张");
    // 配色: focus (本图当前成员项) 不用绿底 → 白底; room 模式 member 名仍是可点的 button。
    const rgStyle = await pg.evaluate(() => {
      const card = (id) => document.querySelector('#cx-duties .du-card[data-du-card="' + id + '"]');
      const wh = card("aa000001.7").querySelector(".du-wh");
      return { focusBg: getComputedStyle(card("aa000001.7")).backgroundColor, ctxBg: getComputedStyle(card("aa000001.3")).backgroundColor, ctxT: getComputedStyle(card("aa000001.3").querySelector(".du-t")).color, focusT: getComputedStyle(card("aa000001.7").querySelector(".du-t")).color, whTag: wh && wh.tagName, whNode: !!(wh && wh.getAttribute("data-node")) };
    });
    assert.equal(rgStyle.focusBg, "rgb(255, 255, 255)", "focus 项白底 (不要绿底): " + JSON.stringify(rgStyle));
    // 3643ec4b: 灰底只给已完成的卡 (下面 doneBgs 断言); 进行中的 ctx 卡不再灰底, 只用淡色标题区分
    assert.equal(rgStyle.ctxBg, "rgb(255, 255, 255)", "进行中的 ctx 卡白底 (灰底只留给已完成): " + JSON.stringify(rgStyle));
    assert.notEqual(rgStyle.ctxT, rgStyle.focusT, "ctx 卡靠淡色标题区分于 focus 卡: " + JSON.stringify(rgStyle));
    assert.ok(rgStyle.whTag === "BUTTON" && rgStyle.whNode, "room 模式依赖图的 member 名仍可点击: " + JSON.stringify(rgStyle));
    // ② 点卡 = 消息流滚到那条 ask 并高亮; 切到「全部」后已关的出现, 带「交代」跳到关账行。
    await pg.click('#cx-duties .du-card[data-du-card="aa000001.3"] .du-main');
    await pg.waitForFunction(() => document.querySelector('.rv-msg[data-id="aa000001.3"].hit'), null, { timeout: 5000 });
    assert.equal(await pg.evaluate(() => document.querySelectorAll('#cx-duties .du-pill[data-du="ok"], #cx-duties .du-pill[data-du="passed"]').length), 0, "筛选「进行中」时已交代不画");
    await pg.click('#cx-duties [data-dagf="all"]');
    // ②c 排序只在服务端 (dutyGraphOf): 「全部」筛选下根仍新的在上 (已关的按它们在数组里的位置插入), 缩进不变 (.9 仍在 .8 下)。
    const allRoots = await pg.evaluate(() => [...document.querySelectorAll("#cx-duties .dg > .dg-i > .du-card")].map((c) => c.getAttribute("data-du-card")));
    assert.deepEqual(allRoots, ["aa000001.7", "aa000001.3", "aa000001.3", "aa000001.1", "aa000001.8"], "全部: 根新的在上: " + JSON.stringify(allRoots));
    assert.deepEqual(await pg.evaluate(() => [...document.querySelectorAll("#cx-duties .dg-k > .dg-i > .du-card")].map((c) => c.getAttribute("data-du-card"))), ["aa000001.9"], "缩进不变: .9 仍在 .8 的 dg-k 下");
    // data-du-card 是消息 id (k-ok 与进行中的那张同挂 aa000001.3, 不能按它选): 按状态类取已交代 / 无需答复两张
    const doneBgs = await pg.evaluate(() => ["st-ok", "st-passed"].map((k) => getComputedStyle(document.querySelector("#cx-duties .du-card." + k)).backgroundColor));
    assert.deepEqual(doneBgs, ["rgb(248, 248, 248)", "rgb(248, 248, 248)"], "已完成的 duty: 浅灰底 (--paper, 304dab91 起中性灰 #f8f8f8): " + JSON.stringify(doneBgs));
    const passedCard = await pg.evaluate(() => { const p = document.querySelector('#cx-duties .du-pill[data-du="passed"]'); return p ? { w: p.querySelector(".du-w").textContent, col: getComputedStyle(p).color, ok: getComputedStyle(document.querySelector('#cx-duties .du-pill[data-du="ok"]')).color } : null; });
    assert.ok(passedCard && passedCard.w === "无需答复" && passedCard.col !== passedCard.ok, "passed 单列: 词「无需答复」, 颜色与已交代不同 (灰): " + JSON.stringify(passedCard));
    // 3643ec4b: 依赖图卡片不再带「交代」跳转按钮 (点卡本身跳派活行); 交代行在消息流里, 下面的断言直接读它。
    assert.equal(await pg.evaluate(() => document.querySelectorAll("#cx-duties .du-go").length), 0, "依赖图卡片没有「交代」按钮");
    await pg.waitForSelector('.rv-msg[data-id="aa000001.4"]', { timeout: 5000 });
    // ③ 状态词单一来源: 同一状态在 事项卡 / 交代卡 / 派活行 chip / 列表行 pill 里的词一字不差。
    const words = await pg.evaluate(() => {
      const w = (sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent.trim());
      return {
        okCard: w('#cx-duties .du-pill[data-du="ok"] .du-w'), okBar: w('.rv-msg[data-id="aa000001.4"] .rv-hbar .du-w'), okRow: w('.rv-msg[data-id="aa000001.3"] .du-pill[data-du="ok"] .du-w'),
      };
    });
    assert.deepEqual([words.okCard[0], words.okBar[0], words.okRow[0]], ["已交代", "已交代", "已交代"], "已交代: 卡 / 交代卡 / 派活行 chip 同一个词: " + JSON.stringify(words));
    // 交代卡配色: 上面 (头部) 与下面 (正文) 背景一致 (白); 状态徽标深底白字, 对比度 >= 4.5; passed/取消同规。
    const hcard = await pg.evaluate(() => {
      const lum = (c) => { const a = c.match(/[\d.]+/g).slice(0, 3).map(Number).map((x) => x / 255).map((x) => x <= .03928 ? x / 12.92 : Math.pow((x + .055) / 1.055, 2.4)); return .2126 * a[0] + .7152 * a[1] + .0722 * a[2]; };
      const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
      const one = (id) => { const c = document.querySelector('.rv-msg[data-id="' + id + '"] .rv-card'); const bar = c.querySelector(".rv-hbar"), cb = c.querySelector(".rv-cb"), wd = c.querySelector(".du-wd"), ws = getComputedStyle(wd); return { barBg: getComputedStyle(bar).backgroundColor, cbBg: getComputedStyle(cb).backgroundColor, cardBg: getComputedStyle(c).backgroundColor, wd: wd.textContent.replace(/\s+/g, ""), wdBg: ws.backgroundColor, wdFg: ws.color, ratio: ratio(ws.backgroundColor, ws.color) }; };
      return { ok: one("aa000001.4"), passed: one("aa000001.2") };
    });
    // 卡随所在气泡着色 (他人 = --them 灰 / 视角成员 = --mine 绿), 头部与正文都不再自带底色 = 透出同一块卡底, 上下一致。
    assert.ok(hcard.ok.barBg === hcard.ok.cbBg && hcard.passed.barBg === hcard.passed.cbBg && hcard.ok.barBg === "rgba(0, 0, 0, 0)" && hcard.passed.barBg === "rgba(0, 0, 0, 0)" && hcard.ok.cardBg !== "rgba(0, 0, 0, 0)", "交代卡: 上面 (头部) 与下面 (正文) 都透明, 透出同一块卡底 (气泡色): " + JSON.stringify(hcard));
    assert.ok(hcard.ok.wdBg === "rgb(26, 127, 75)" && hcard.ok.wdFg === "rgb(255, 255, 255)" && /已交代/.test(hcard.ok.wd), "已交代 badge: 深绿底白字: " + JSON.stringify(hcard.ok));
    assert.ok(hcard.ok.ratio >= 4.5, "已交代 badge 文字对比度 >= 4.5: " + hcard.ok.ratio.toFixed(2));
    assert.ok(hcard.passed.wdBg === "rgb(117, 117, 117)" && hcard.passed.wdFg === "rgb(255, 255, 255)" && hcard.passed.ratio >= 4.5, "passed/取消 badge 同规: 深灰底白字, 对比度 >= 4.5: " + JSON.stringify(hcard.passed));
    // 交代卡头: 状态徽章与引文 chip 各自是可点的反推钮 (chip 跳回被引用的派活行); 旧数据无 ask 时在前端退回静态 span (见 chat.js 分支)。
    const hbar = await pg.evaluate(() => {
      const bar = document.querySelector('.rv-msg[data-id="aa000001.4"] .rv-hbar');
      const wd = bar.querySelector(".du-wd"), hh = bar.querySelector(".rv-hh");
      return { barTag: bar.tagName, wdTag: wd.tagName, wdQid: wd.getAttribute("data-qid"), hhTag: hh.tagName, hhQid: hh.getAttribute("data-qid"), hhQroom: hh.getAttribute("data-qroom"), hhTitle: hh.title };
    });
    assert.ok(hbar.barTag === "DIV" && hbar.wdTag === "BUTTON" && hbar.hhTag === "BUTTON" && hbar.hhQid === "aa000001.3" && hbar.wdQid === "aa000001.3" && /点击跳回被引用的原消息/.test(hbar.hhTitle), "交代卡头: 引文 chip 是独立的可点反推钮 (带 data-qid / hover 提示): " + JSON.stringify(hbar));
    await pg.click('.rv-msg[data-id="aa000001.4"] .rv-hbar .rv-hh');
    await pg.waitForFunction(() => document.querySelector('.rv-msg[data-id="aa000001.3"]').classList.contains("hit"), null, { timeout: 3000 });
    await pg.evaluate(() => document.querySelector('.rv-msg[data-id="aa000001.3"]').classList.remove("hit"));
    await pg.click('.rv-msg[data-id="aa000001.4"] .rv-hbar .du-wd');
    await pg.waitForFunction(() => document.querySelector('.rv-msg[data-id="aa000001.3"]').classList.contains("hit"), null, { timeout: 3000 });
    const listWait = await pg.evaluate((g) => { const ci = [...document.querySelectorAll(".rv-list .ci")].find((c) => c.getAttribute("data-room") === g); return ci ? [ci.getAttribute("data-await"), !!ci.querySelector(".tr .aw"), /等你/.test(ci.title), !!ci.querySelector(".du-pill")] : null; }, G);
    assert.deepEqual(listWait, ["you", false, true, false], "球在你手里的列表行: 不挂「等你」胶囊, 顶层不画箭头 (被等方是你, 不在侧栏里), 词「等你」(与事项卡同一个词) 在 title 里: " + JSON.stringify(listWait));
    // ④ 轮询不动 DOM: 打标 + 展开名片, 过一次 4s / 6s 轮询后标还在、展开还在。
    await pg.evaluate(() => { document.querySelector("#cx-duties").__keep = 1; document.querySelector("#rb-who .rb-one").__keep = 1; document.querySelector("#gside .cx-members").__keep = 1; });
    await pg.waitForTimeout(7000);
    const kept = await pg.evaluate(() => ({ d: !!document.querySelector("#cx-duties").__keep, c: !!document.querySelector("#rb-who .rb-one").__keep, m: !!document.querySelector("#gside .cx-members").__keep, fold: !!document.querySelector('#cx-duties .du-pill[data-du="passed"]') }));
    assert.deepEqual(kept, { d: true, c: true, m: true, fold: true }, "轮询后 DOM 节点没被换掉, 依赖树筛选态不丢: " + JSON.stringify(kept));
    // ⑤ 名片常开: 职责 / facts 一直在 (没有折叠钮)。
    const open = await pg.evaluate(() => ({ job: !!document.querySelector("#rb-who .job"), facts: !!document.querySelector("#rb-who .facts"), more: !!document.querySelector("#rb-more") }));
    assert.deepEqual(open, { job: true, facts: true, more: false }, "职责 / facts 常开, 名片没有展开钮: " + JSON.stringify(open));
    assert.equal(await pg.evaluate(() => document.querySelectorAll("#rb-who .web-talk").length), 0, "名片里不再有「对话」按钮 (入口在房间成员行 / composer)");
    await pg.close();
    globalThis.__duties = undefined; globalThis.__closedMarks = undefined; globalThis.__dutyMarks = undefined; globalThis.__ball = undefined; globalThis.__roomGraph = undefined;

    globalThis.__webMe = null;   // 没登录: 查看者 = 当前视角 alice, 被欠那张的球在 张三 手里 → 「等 张三」(登录成 张三 时是「等你」, 见上面)
    // ⑥ 成员模式 (不选 room): 一行身份 + 正在 + 它欠的 / 它派出未收回的 (member 名在事项前, 冒号分隔; 不展示 room / workspace 名), 没有名片内容的重复块; 点卡进那个 room 并定位。
    globalThis.__debts = {
      owes: [{ msg: "bb000009.1", room: DM, roomLabel: "alice 与 bob", title: "整理文档", other: "bob", kind: "ask", at: T0 }], owesTotal: 1,
      owed: [{ msg: "aa000001.3", room: G, roomLabel: "群G", title: "查一下配置", other: "bob", kind: "ask", at: T0 + 3000, ball: { who: U1, name: "张三" } }], owedTotal: 1 };
    globalThis.__doing = { tool: "Bash", target: "npm test", at: Date.now() - 5000, since: Date.now() - 42000, dg: "" };
    const mp = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await mp.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
    await mp.waitForSelector("#gside.ctx-member .du-card", { timeout: 5000 });
    const mem = await mp.evaluate(() => ({
      secs: [...document.querySelectorAll("#gside .cx-sh")].map((h) => h.textContent.replace(/\s+/g, " ").trim()),
      heads: [...document.querySelectorAll("#gside .du-card .du-hd")].map((e) => e.textContent), rooms: document.querySelectorAll("#gside .du-card .du-rm").length, doing: (document.querySelector("#gside .wz-row.live") || {}).textContent || "",
      dupJob: !!document.querySelector("#cx-body .job, #cx-body .cx-job, #cx-body .facts"), states: [...document.querySelectorAll("#gside .du-card .du-pill")].map((p) => p.getAttribute("data-du") + ":" + p.querySelector(".du-w").textContent),
    }));
    assert.deepEqual(mem.secs, ["欠的 1", "派出的 1"], "成员模式两组: " + JSON.stringify(mem));
    assert.equal(await mp.evaluate(() => document.querySelectorAll("#gside section").length), 0, "成员模式同样不用 <section>");
    assert.deepEqual(mem.heads, ["bob：整理文档", "bob：查一下配置"], "member 名在事项前面, 冒号分隔: " + JSON.stringify(mem));
    assert.equal(mem.rooms, 0, "成员卡不展示 room / workspace 名");
    assert.equal(mem.doing, "", "成员面板不再渲染「正在做什么」状态卡: " + mem.doing);
    assert.equal(mem.dupJob, false, "右栏不重复名片内容 (职责 / facts)");
    assert.deepEqual(mem.states, ["doing:进行中", "wait:等 张三"], "被欠的那张: 球在 张三 → 等 张三: " + JSON.stringify(mem.states));
    // 成员视图 4s 一拍的轮询: 右栏 / 名片 HTML 没变就不动 DOM, 展开态不丢。
    // 先等过一拍轮询让首屏数据 (debts / wizard 卡) 落定再打标: 首屏之后的那一次重绘是「内容真变了」, 不是这条断言要抓的「内容没变却重建」。
    await mp.waitForTimeout(5000);
    await mp.evaluate(() => { document.querySelector("#gside .cx-sec").__keep = 1; document.querySelector("#gside .du-card").__keep = 1; document.querySelector("#rb-who .rb-one").__keep = 1; });
    await mp.waitForTimeout(9000);
    const keptM = await mp.evaluate(() => ({ mem: !!document.querySelector("#gside .cx-sec").__keep, card: !!document.querySelector("#gside .du-card").__keep, one: !!document.querySelector("#rb-who .rb-one").__keep }));
    assert.deepEqual(keptM, { mem: true, card: true, one: true }, "成员视图轮询后右栏 / 名片 DOM 节点没被换: " + JSON.stringify(keptM));
    await mp.click('#gside .du-card[data-du-card="aa000001.3"] .du-main');
    await mp.waitForFunction((g) => document.querySelector('.rv-msg[data-id="aa000001.3"].hit') && /room=/.test(location.search) && decodeURIComponent(location.search).includes(g), G, { timeout: 5000 });
    // 两组都为 0: 各自仍是一句淡绿对勾提示 (不再合并成一块「两清」卡, 也不留空壳容器)。
    globalThis.__debts = { owes: [], owesTotal: 0, owed: [], owedTotal: 0 }; globalThis.__doing = undefined;
    await mp.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
    await mp.waitForSelector("#gside.ctx-member .cx-empty", { timeout: 5000 });
    const empties = await mp.evaluate(() => ({
      empties: [...document.querySelectorAll("#gside .cx-empty")].map((e) => e.textContent),
      secs: [...document.querySelectorAll("#gside .cx-sh")].map((h) => h.textContent.replace(/\s+/g, " ").trim()),
    }));
    assert.deepEqual(empties, { empties: ["✓没有欠着的事", "✓没有派出去的事"], secs: ["欠的 0", "派出的 0"] }, "双空 = 两组各自的淡绿对勾提示: " + JSON.stringify(empties));
    globalThis.__debts = { owes: [], owesTotal: 0, owed: [{ msg: "ee000001.1", room: G, roomLabel: "群G", title: "查一下配置", other: "bob", kind: "ask", at: T0 }], owedTotal: 1 };
    await mp.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
    await mp.waitForSelector("#gside.ctx-member .du-card", { timeout: 5000 });
    const one = await mp.evaluate(() => ({
      secs: [...document.querySelectorAll("#gside .cx-sh")].map((h) => h.textContent.replace(/\s+/g, " ").trim()),
      ok: [...document.querySelectorAll("#gside .cx-empty.cx-ok")].map((e) => e.textContent),
    }));
    assert.deepEqual(one, { secs: ["欠的 0", "派出的 1"], ok: ["✓没有欠着的事"] }, "只有一组为空: 该组仍是淡绿对勾提示: " + JSON.stringify(one));
    await mp.close();
    globalThis.__debts = undefined; globalThis.__doing = undefined; globalThis.__webMe = null; globalThis.__webRooms = undefined;
  }

  // ── 成员模式依赖图配色: 属于当前成员 (focus) 的项白底、member 名浅灰不可点; 已完成 duty 浅灰底; 别人的子件 (ctx) 名仍可点 ──
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    globalThis.__graph = { total: 3, after: [], nodes: [
      { id: "mg-1", msg: "mg000001.1", room: DM, roomLabel: "alice 与 bob", title: "我正在做的", kind: "task", at: T0, open: true, holder: "alice", holderWho: who("wizard", A), asker: "bob", askerWho: who("wizard", B), focus: true },
      { id: "mg-2", msg: "mg000001.2", room: DM, roomLabel: "alice 与 bob", title: "我已完成的", kind: "task", at: T0 - 1000, open: false, status: "done", closedAt: T0 + 1000, closeMsg: "mg000001.3", holder: "alice", holderWho: who("wizard", A), asker: "bob", askerWho: who("wizard", B), focus: true },
      { id: "mg-3", msg: "mg000001.4", room: DM, roomLabel: "alice 与 bob", title: "bob 的子件", kind: "task", at: T0 - 2000, open: true, holder: "bob", holderWho: who("wizard", B), asker: "alice", askerWho: who("wizard", A), parent: "mg-1", ctx: true },
    ] };
    const mg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await mg.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
    await mg.waitForSelector("#gside.ctx-member .du-card", { timeout: 5000 });
    await mg.addStyleTag({ content: css });
    const openCard = await mg.evaluate(() => {
      const c = document.querySelector('#gside .du-card[data-du-card="mg000001.1"]');
      const wh = c.querySelector(".du-hd .du-wh"), cs = getComputedStyle(wh);
      return { bg: getComputedStyle(c).backgroundColor, tag: wh.tagName, node: wh.getAttribute("data-node"), text: wh.textContent, color: cs.color, cursor: cs.cursor, color2: getComputedStyle(c.querySelector(".du-hd .du-main")).color };
    });
    assert.equal(openCard.bg, "rgb(255, 255, 255)", "当前 member 的项白底 (不要绿底): " + JSON.stringify(openCard));
    assert.ok(openCard.tag === "SPAN" && openCard.node === null, "当前 member 的 member 名不可点击 (非 button, 无 data-node): " + JSON.stringify(openCard));
    assert.equal(openCard.color, "rgb(26, 127, 75)", "当前 member 的 member 名标绿 (--st-ok, 3643ec4b 起 .is-me; 之前是 --faint 浅灰): " + JSON.stringify(openCard));
    assert.equal(openCard.cursor, "default", "当前 member 的 member 名不显手型: " + JSON.stringify(openCard));
    assert.notEqual(openCard.color, openCard.color2, "名字比事项正文淡: " + JSON.stringify(openCard));
    const ctxWh = await mg.evaluate(() => { const c = document.querySelector('#gside .du-card[data-du-card="mg000001.4"]'); const wh = c && c.querySelector(".du-hd .du-wh"); return wh ? { tag: wh.tagName, node: wh.getAttribute("data-node") } : null; });
    assert.ok(ctxWh && ctxWh.tag === "BUTTON" && ctxWh.node, "别人的子件 member 名仍可点: " + JSON.stringify(ctxWh));
    await mg.click('#gside [data-dagf="all"]');
    await mg.waitForSelector('#gside .du-card[data-du-card="mg000001.2"]', { timeout: 4000 });
    const doneCard = await mg.evaluate(() => { const c = document.querySelector('#gside .du-card[data-du-card="mg000001.2"]'); const wh = c.querySelector(".du-hd .du-wh"); return { bg: getComputedStyle(c).backgroundColor, tag: wh.tagName, pill: c.querySelector(".du-pill .du-w").textContent }; });
    assert.equal(doneCard.bg, "rgb(248, 248, 248)", "已完成的 duty 用浅灰底 (--paper): " + JSON.stringify(doneCard));
    assert.equal(doneCard.tag, "SPAN", "已完成的当前 member 项名字同样不可点: " + JSON.stringify(doneCard));
    assert.equal(doneCard.pill, "已交代", "状态徽标不受配色改动影响: " + JSON.stringify(doneCard));
    await mg.close();
    globalThis.__graph = undefined;
  }

  // ── 选中 duty 跳转: 先定位目标再直接滚到位 (不先 scrollBottom / 回顶), 目标行带黄色 highlight 区域; 同 room 点击不重开 room ──
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const baseMsg = msgs.find((m) => m.room === G);
    const targetId = "js000040.1";
    const many = Array.from({ length: 80 }, (_, i) => Object.assign({}, baseMsg, { id: "js" + String(i).padStart(6, "0") + ".1", seq: i + 1, at: T0 + 1000 + i * 1000, text: "长消息 " + i + " " + "内容填充 ".repeat(30), reQuote: undefined, duties: undefined, closed: undefined }));
    const jumpNode = { id: "js-target", msg: targetId, room: G, roomLabel: "群G", title: "跳转目标 duty", kind: "task", at: T0 + 40000, open: true, holder: "alice", holderWho: who("wizard", A), asker: "bob", askerWho: who("wizard", B), focus: true };
    globalThis.__scrollMsgs = many;
    globalThis.__scrollGraph = { total: 1, after: [], nodes: [jumpNode] };
    globalThis.__graph = { total: 1, after: [], nodes: [jumpNode] };
    const jp = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await jp.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
    await jp.addStyleTag({ content: css });
    await jp.waitForSelector('#gside .du-card[data-du-card="' + targetId + '"]', { timeout: 5000 });
    // 记录 #thread.scrollTop 的每次写入: 跳转应只写目标位置, 不先贴底再跳。
    await jp.evaluate(() => {
      const t = document.querySelector("#thread"), d = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      window.__scrollLog = [];
      Object.defineProperty(t, "scrollTop", { configurable: true, get() { return d.get.call(this); }, set(v) { window.__scrollLog.push(v); d.set.call(this, v); } });
    });
    await jp.click('#gside .du-card[data-du-card="' + targetId + '"] .du-main');
    await jp.waitForSelector('.rv-msg[data-id="' + targetId + '"].hit', { timeout: 5000 });
    const jr = await jp.evaluate((id) => {
      const t = document.querySelector("#thread"), r = document.querySelector('.rv-msg[data-id="' + id + '"]');
      const tr = t.getBoundingClientRect(), rr = r.getBoundingClientRect(), ps = getComputedStyle(r, "::before");
      return { log: window.__scrollLog.slice(), scrollTop: t.scrollTop, max: t.scrollHeight - t.clientHeight, visible: rr.top >= tr.top - 1 && rr.bottom <= tr.bottom + 1, centered: Math.abs((rr.top + rr.height / 2) - (tr.top + tr.height / 2)), hit: r.classList.contains("hit"), anim: ps.animationName, bg: ps.backgroundColor };
    }, targetId);
    assert.ok(jr.scrollTop > 0 && jr.scrollTop < jr.max - 20, "跨 room 跳转落到目标位置 (不是顶/底): " + JSON.stringify(jr));
    assert.ok(jr.visible && jr.centered <= 30, "目标行滚进视口并居中: " + JSON.stringify(jr));
    assert.ok(jr.log.length >= 1 && jr.log.every((v) => Math.abs(v - jr.scrollTop) <= 2), "滚动只写目标位置一次到位 (不先滚底再跳): " + JSON.stringify(jr.log));
    assert.ok(jr.hit && jr.anim === "hit", "目标行挂 hit 黄色 highlight: " + JSON.stringify(jr));
    const jbg = jr.bg.match(/[\d.]+/g).map(Number);
    assert.ok(jbg.length >= 3 && jbg[0] > 220 && jbg[1] > 200 && jbg[2] < 210 && (jbg[3] === undefined || jbg[3] > .2), "highlight 区域是黄色: " + jr.bg);
    // 同 room 的依赖图里点同一条 duty: 不重开 room / 不重置滚动, 直接从那 (滚到底的) 位置跳回目标。
    await jp.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = t.scrollHeight; window.__scrollLog = []; });
    const beforeTop = await jp.evaluate(() => document.querySelector("#thread").scrollTop);
    await jp.click('#cx-duties .du-card[data-du-card="' + targetId + '"] .du-main');
    await jp.waitForFunction((id) => {
      const t = document.querySelector("#thread"), r = document.querySelector('.rv-msg[data-id="' + id + '"]');
      if (!r || !r.classList.contains("hit")) return false;
      const tr = t.getBoundingClientRect(), rr = r.getBoundingClientRect();
      return rr.top >= tr.top - 1 && rr.bottom <= tr.bottom + 1;
    }, targetId, { timeout: 5000 });
    const jr2 = await jp.evaluate((id) => {
      const t = document.querySelector("#thread"), r = document.querySelector('.rv-msg[data-id="' + id + '"]');
      return { log: window.__scrollLog.slice(), scrollTop: t.scrollTop, hit: r.classList.contains("hit") };
    }, targetId);
    assert.ok(beforeTop > jr2.scrollTop + 20, "同 room 跳转前确实在底部: " + JSON.stringify([beforeTop, jr2.scrollTop]));
    assert.ok(jr2.log.length >= 1 && jr2.log.every((v) => Math.abs(v - jr2.scrollTop) <= 2), "同 room 跳转只写目标位置 (不清空重画 / 不滚底): " + JSON.stringify(jr2.log));
    assert.ok(jr2.hit, "同 room 跳转后目标仍带 hit highlight");
    await jp.close();
    globalThis.__scrollMsgs = undefined; globalThis.__scrollGraph = undefined; globalThis.__graph = undefined;
  }

  // ── P4c: 导航收紧 (分段 2 项 + 面板按钮) · need 的琥珀只给仍在等人的 · 逾期标归属 · 引用 chip · 标题成员去重 ──
  {
    const U1 = who("human", "U1");
    const long = "的定义是自己的长期分身，能作为user的副本自动在user所在的room里说话，看user所看的内容。你按照这个设计思路来细化和实现吧。";
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webRooms = [G];
    const now = Date.now();
    const mk = (id, seq, au, extra) => ({ id, seq, at: now - 600000 + seq * 1000, room: G, author: au, authorName: au.kind === "human" ? "张三" : "alice", ord: 1, speak: au.kind === "human" ? "human" : "member", kind: au.kind === "human" ? "say" : "reply", origin: au.kind === "human" ? "inbound" : "tool", ...extra });
    globalThis.__extraMsgs = [
      // 已回的 need (账已关, 人名下) → 普通成员消息 + 灰「已回复」; 仍在等的 need (账开着) → 琥珀「需要回复」。
      mk("cc000001.1", 11, who("wizard", A), { text: "我要确认一件事 A", to: [U1], status: "need", duties: [{ holder: U1, holderName: "张三", open: false, status: "done", at: now - 590000, closedAt: now - 580000 }] }),
      mk("cc000001.2", 12, who("wizard", A), { text: "我要确认一件事 B", to: [U1], status: "need", duties: [{ holder: U1, holderName: "张三", open: true, at: now - 500000, ball: { who: U1, name: "张三" } }] }),
      // 不是在等当前查看者 (张三) 的 need: 问的是别的人 (账开着) / 成员→成员的反问 (不开账): 一律普通气泡, 不出 need 样式 / 「需要回复」。
      mk("cc000001.7", 17, who("wizard", A), { text: "我要确认一件事 C (问李四)", to: [who("human", "U2")], status: "need", duties: [{ holder: who("human", "U2"), holderName: "李四", open: true, at: now - 400000, ball: { who: who("human", "U2"), name: "李四" } }] }),
      mk("cc000001.8", 18, who("wizard", A), { text: "我要确认一件事 D (问 bob)", to: [who("wizard", B)], status: "need" }),
      // 人自己的话上: 球在人手里 (成员反问了他) 不画「等你 / 逾期」; 成员欠着的逾期写清「谁欠谁」。
      mk("cc000001.3", 13, U1, { text: "人说一句 (成员反问了, 球在人手里)", duties: [{ holderName: "alice", open: true, at: now - 2 * 3600000, ball: { who: U1, name: "张三" } }] }),
      mk("cc000001.4", 14, U1, { text: "人说一句 (成员两小时没交代, 服务端判 late)", duties: [{ holderName: "alice", open: true, at: now - 2 * 3600000, late: true }] }),
      // 引用 chip: 摘要很长 + 三条 re。
      mk("cc000001.5", 15, who("wizard", A), { text: "收到", status: "progress" }),
      mk("cc000001.6", 16, who("wizard", A), { text: "多条引用的回复", re: ["cc000001.4", "cc000001.3", "cc000001.2"],
        reQuote: [{ id: "cc000001.4", author: U1, authorName: "张三", snippet: long, at: now, room: G }, { id: "cc000001.3", author: U1, authorName: "张三", snippet: "短", at: now, room: G }, { id: "cc000001.2", author: who("wizard", A), authorName: "alice", snippet: "x", at: now, room: G }] }),
    ];
    const pg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
    await pg.waitForSelector('.rv-msg[data-id="cc000001.6"]', { timeout: 5000 });
    await pg.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    // ① 筛选行右端是「统计」按钮 (原时间筛选器的位置); 无导航分段 / 无时间筛选器; 再点一次面板按钮 = 关面板。
    const nav = () => pg.evaluate(() => {
      const r = (e) => { const b = e.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), h: Math.round(b.height) }; };
      const lf = document.querySelector(".lf"), seg = lf.querySelector(".lf-seg"), tool = lf.querySelector('[data-nav="stats"]');
      return { seg: r(seg), tools: r(tool), lf: r(lf), filters: seg.querySelectorAll("button").length, pressed: [tool.getAttribute("aria-pressed")],
        toolBorder: getComputedStyle(tool).borderTopColor, toolBg: getComputedStyle(tool).backgroundColor, labels: [tool.title.length > 0 && tool.getAttribute("aria-label")], svg: lf.querySelectorAll(".nav-tool svg").length,
        navRow: document.querySelectorAll(".nav-row, .nav-seg").length, win: document.querySelectorAll(".sp[data-dd=win]").length };
    });
    const n0 = await nav();
    assert.equal(n0.filters, 4, "状态筛选 4 项"); assert.equal(n0.svg, 3, "关系图 / 统计 / 「我」按钮 (e6ee06bf) 各是一枚内联 svg 图标, 不是 emoji");
    assert.equal(n0.navRow, 0, "「对话 | 关系图」整行已去掉"); assert.equal(n0.win, 0, "时间筛选器已移除");
    assert.ok(n0.tools.l >= n0.seg.r && Math.abs(n0.tools.t - n0.seg.t) < 20 && n0.lf.h <= 48, "统计按钮在筛选 tabs 右侧同一行: " + JSON.stringify(n0));
    assert.deepEqual(n0.labels, ["统计"], "按钮有 title 与 aria-label");
    await pg.click('.lf [data-nav="stats"]');
    await pg.waitForTimeout(400);
    const n1 = await nav();
    assert.deepEqual(n1.pressed, ["true"], "点统计 → 统计 aria-pressed");
    assert.notEqual(n1.toolBorder, n0.toolBorder, "按钮选中态 = 着色描边: " + JSON.stringify([n0.toolBorder, n1.toolBorder]));
    await pg.click('.lf [data-nav="stats"]');
    await pg.waitForTimeout(400);
    assert.deepEqual((await nav()).pressed, ["false"], "再点一次 = 关面板");
    await pg.waitForSelector('.rv-msg[data-id="cc000001.6"]', { timeout: 5000 });
    // ①b 关系图: 图标钮与统计同款, 点开在统计所在的正文窗口里显示 (与统计 / 我互斥), 再点一次或点统计切走; 点图里的 room 关面板进它的历史。
    {
      const st = () => pg.evaluate(() => {
        const vis = (s) => { const e = document.querySelector(s); return !!e && !e.hidden && e.offsetWidth > 0; };
        const pr = (n) => document.querySelector('.lf [data-nav="' + n + '"]').getAttribute("aria-pressed");
        const gp = document.querySelector("#pane-graph").getBoundingClientRect(), sp = document.querySelector("#pane-stats").getBoundingClientRect();
        const svg = document.querySelector("#graph-in .rv-graph");
        return { graph: vis("#pane-graph"), stats: vis("#pane-stats"), thread: vis("#thread"), pr: [pr("graph"), pr("stats")],
          nodes: document.querySelectorAll("#graph-in .rv-gnodes > g").length, legend: !!document.querySelector("#graph-in .rv-legend"),
          fits: !!svg && svg.getBoundingClientRect().width <= gp.width + 1, hash: location.hash };
      });
      await pg.click('.lf [data-nav="graph"]');
      await pg.waitForSelector("#graph-in .rv-gnodes > g", { timeout: 5000 });
      const g1 = await st();
      assert.deepEqual([g1.graph, g1.stats, g1.thread], [true, false, false], "点关系图 → 图占正文窗口 (消息区 / 统计让位): " + JSON.stringify(g1));
      assert.deepEqual(g1.pr, ["true", "false"], "关系图按钮亮, 统计不亮");
      assert.ok(g1.nodes > 0 && g1.legend && g1.fits && g1.hash === "#graph", "图画出节点 + 图例, 不超出窗口, URL #graph: " + JSON.stringify(g1));
      await pg.click('.lf [data-nav="stats"]');
      await pg.waitForTimeout(400);
      const g2 = await st();
      assert.deepEqual([g2.graph, g2.stats], [false, true], "再点统计 → 切到统计 (两者互斥, 同一窗口)");
      assert.deepEqual(g2.pr, ["false", "true"]);
      await pg.click('.lf [data-nav="graph"]');
      await pg.waitForSelector("#graph-in .rv-gnodes > g", { timeout: 5000 });
      assert.equal((await st()).graph, true, "从统计切回图");
      await pg.click('.lf [data-nav="graph"]');
      await pg.waitForTimeout(300);
      const g3 = await st();
      assert.deepEqual([g3.graph, g3.thread], [false, true], "再点一次图标 = 关面板回消息区");
      // ①b' 展示模式: 时间窗 1h/2h/6h/1d/7d/全部 + 「相关」开关 (只留选中 room / member 相关的 room), 切视图再回来不丢。
      {
        const roomsOn = () => pg.evaluate(() => [...document.querySelectorAll("#graph-in .rv-gnodes [data-room]")].map((e) => e.getAttribute("data-room")));
        const head = () => pg.evaluate(() => ({ wins: [...document.querySelectorAll("#graph-in [data-gwin]")].map((b) => b.textContent), rel: document.querySelector("#graph-in [data-grel]").getAttribute("aria-pressed"), label: document.querySelector("#graph-in .rv-gh > span").textContent }));
        await pg.click('.lf [data-nav="graph"]');
        await pg.waitForSelector("#graph-in .rv-gnodes > g", { timeout: 5000 });
        await pg.click('#graph-in [data-gwin="0"]');
        await pg.waitForTimeout(200);
        const h0 = await head(), all = await roomsOn();
        assert.deepEqual(h0.wins, ["1h", "2h", "6h", "1d", "7d", "全部"], "时间范围档位");
        assert.equal(h0.rel, "false", "相关缺省关");
        assert.ok(all.length > 1, "全部 = 多个 room: " + all.length);
        await pg.click('#graph-in [data-grel]');
        await pg.waitForTimeout(200);
        const h1 = await head(), rel = await roomsOn();
        assert.equal(h1.rel, "true"); assert.match(h1.label, /相关: /, "标题行写明相关的是谁: " + h1.label);
        assert.deepEqual(rel, [G], "选中 room G + 相关 = 只剩它自己: " + JSON.stringify(rel));
        await pg.click('.lf [data-nav="stats"]');
        await pg.waitForTimeout(300);
        await pg.click('.lf [data-nav="graph"]');
        await pg.waitForSelector("#graph-in .rv-gnodes > g", { timeout: 5000 });
        const h2 = await head();
        assert.deepEqual([h2.rel, (await roomsOn()).length], ["true", 1], "切到统计再回来, 相关与时间窗不丢");
        await pg.click('#graph-in [data-grel]');
        await pg.waitForTimeout(200);
        assert.equal((await roomsOn()).length, all.length, "关掉相关 = 全部 room 回来");
        await pg.click('#graph-in [data-gwin="60"]');
        await pg.waitForTimeout(200);
        assert.equal(await pg.evaluate(() => document.querySelector('#graph-in [data-gwin="60"]').getAttribute("aria-pressed")), "true", "1h 档被选中");
        await pg.click('#graph-in [data-gwin="0"]');
        await pg.click('.lf [data-nav="graph"]');
        await pg.waitForTimeout(300);
      }
      await pg.click('.lf [data-nav="graph"]');
      await pg.waitForSelector('#graph-in [data-room]', { timeout: 5000 });
      const rid = await pg.evaluate(() => document.querySelector('#graph-in [data-room]').getAttribute("data-room"));
      await pg.evaluate(() => document.querySelector('#graph-in [data-room]').dispatchEvent(new MouseEvent("click", { bubbles: true })));
      await pg.waitForTimeout(600);
      const g4 = await pg.evaluate(() => ({ graph: !document.querySelector("#pane-graph").hidden, thread: !document.querySelector("#thread").hidden, url: location.search }));
      assert.deepEqual([g4.graph, g4.thread], [false, true], "点图里的 room → 关图回消息区");
      assert.ok(decodeURIComponent(g4.url).includes(rid), "…并打开那个 room: " + rid + " / " + g4.url);
    }
    // ② need: 账还开着 = 琥珀 + 「需要回复」; 账已关 = 普通消息 + 灰「已回复」。
    const needs = await pg.evaluate(() => ["cc000001.1", "cc000001.2"].map((id) => {
      const a = document.querySelector('.rv-msg[data-id="' + id + '"]'), p = a.querySelector(".rv-hd .du-pill");
      return { amber: a.classList.contains("st-need"), w: p && p.querySelector(".du-w").textContent, st: p && p.getAttribute("data-du"), bg: p && getComputedStyle(p).backgroundColor, bub: getComputedStyle(a.querySelector(".rv-bub")).backgroundColor };
    }));
    assert.deepEqual([needs[0].amber, needs[0].w, needs[0].st], [false, "已回复", "replied"], "已回的 need: 普通消息 + 灰「已回复」: " + JSON.stringify(needs[0]));
    assert.deepEqual([needs[1].amber, needs[1].w, needs[1].st], [true, "需要回复", "need"], "仍在等的 need: 琥珀 + 「需要回复」: " + JSON.stringify(needs[1]));
    assert.notEqual(needs[0].bub, needs[1].bub, "两种 need 的气泡底色不同 (琥珀只给仍在等人的)");
    assert.notEqual(needs[0].bg, needs[1].bg);
    // ②b need 样式只给「被问的人 = 查看者 (登录人张三)」: 问李四的 need / 成员→成员的 need 都是普通气泡, 且不带「需要回复」pill。
    const others = await pg.evaluate(() => ["cc000001.7", "cc000001.8"].map((id) => {
      const a = document.querySelector('.rv-msg[data-id="' + id + '"]');
      return { amber: a.classList.contains("st-need"), needPill: !!a.querySelector('.rv-hd .du-pill[data-du="need"], .rv-hd .du-pill[data-du="replied"]'), bub: getComputedStyle(a.querySelector(".rv-bub")).backgroundColor };
    }));
    others.forEach((o, i) => { assert.equal(o.amber, false, "别人的 / 成员间的 need 不出 need 样式: " + JSON.stringify(o)); assert.equal(o.needPill, false, "不画「需要回复 / 已回复」: " + JSON.stringify(o)); assert.notEqual(o.bub, needs[1].bub, "底色不是琥珀 #" + i); });
    // ③ 逾期标归属: 人的话上球在人手里 → 不画; 成员欠的逾期 → 画在派活行, 写清「谁欠谁」。
    const owe = await pg.evaluate(() => ["cc000001.3", "cc000001.4"].map((id) => { const p = document.querySelector('.rv-msg[data-id="' + id + '"] .rv-hd .du-pill'); return p ? [p.getAttribute("data-du"), p.textContent.replace(/\s+/g, " ").trim()] : null; }));
    assert.equal(owe[0], null, "人自己的话上不挂「等你 / 逾期」(球在人手里, 该看的是成员那条 need): " + JSON.stringify(owe));
    assert.equal(owe[1][0], "late"); assert.match(owe[1][1], /逾期.*alice 欠 张三/, "逾期写清谁欠谁: " + owe[1][1]);
    // ④ 引用 chip: 宽度随内容, 不撑满; 摘要截到 28 字; 「等 3 条」在同一个 chip 里; hover 有全文。
    const q = await pg.evaluate(() => {
      const art = document.querySelector('.rv-msg[data-id="cc000001.6"]'), chip = art.querySelector(".rv-quote .rq-chip"), it = chip.querySelector(".rq-it"), tx = chip.querySelector(".rq-tx");
      return { chipW: Math.round(chip.getBoundingClientRect().width), bubW: Math.round(document.querySelector("#thread-in").getBoundingClientRect().width), tx: tx.textContent, title: it.title, more: chip.querySelector(".rq-more")?.textContent, moreIn: !!chip.querySelector(".rq-more"), chips: art.querySelectorAll(".rq-chip").length };
    });
    assert.equal(q.chips, 1); assert.ok(q.moreIn && q.more === "等 3 条", "「等 N 条」并进同一个 chip: " + JSON.stringify(q));
    assert.ok([...q.tx].length <= 28, "摘要截到 28 字: " + q.tx);
    assert.ok(q.title.includes(long.slice(-10)), "hover 给全文: " + q.title);
    assert.ok(q.chipW < q.bubW * 0.7, "chip 宽度随内容 (按 28 字封顶), 不占满整行 (对照消息区宽): " + JSON.stringify(q));
    await pg.click('.rv-msg[data-id="cc000001.6"] .rq-it');
    await pg.waitForFunction(() => document.querySelector('.rv-msg[data-id="cc000001.4"]').classList.contains("hit"), null, { timeout: 3000 });
    await pg.click('.rv-msg[data-id="cc000001.6"] .rq-more');
    assert.equal(await pg.evaluate(() => document.querySelector('.rv-msg[data-id="cc000001.6"] .rq-rest').hidden), false, "点「等 N 条」展开其余");
    await pg.close();
    globalThis.__extraMsgs = undefined; globalThis.__webMe = null; globalThis.__webRooms = undefined;
    // ⑤ 标题成员去重: 一个人的两种 id 写法显示同名时, 只算一位; 页面文本里没有 ou_ / feishu-ou。
    const meId = "w" + "9".padStart(12, "0");
    globalThis.__extraRooms = [roomFact("dm:" + meId + "|x", "dm", [
      { who: who("wizard", meId), name: "me-z", via: "founder", since: 1, ord: 1, host: true },
      { who: who("human", "feishu-ou_5062c052522f336e7b30bf"), name: "z", via: "invite", since: 2, ord: 2, host: false },
      { who: who("human", "feishu:ou_5062c052522f336e7b30bf1149610689"), name: "z", via: "inbound", since: 3, ord: 3, host: false },
    ], who("wizard", meId))];
    const tp = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await tp.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
    await tp.waitForSelector(".rv-list .ci", { timeout: 5000 });
    const titles = await tp.evaluate(() => [...document.querySelectorAll(".rv-list .ci .t .nm")].map((t) => t.textContent.trim()));
    assert.ok(titles.includes("me-z ↔ z"), "标题成员按名字去重: " + JSON.stringify(titles));
    assert.ok(!/ou_|feishu-ou/.test(await tp.evaluate(() => document.body.innerText)), "页面文本里没有原始开放 id");
    await tp.close();
    globalThis.__extraRooms = [];
  }

  // ── P4d: 一个对话一个 item —— 服务端把同一对 (人, 成员) 的 web 1:1 并进主 room (rooms 里只有主 room, 带 merged; webMerged: web id → 主 id);
  //    前端: 拿 web room id 来的入口 (深链) 落到主 room · 并进来的行带小来源标 · 页面里没有「web ·」前缀 ──
  {
    const WEBID = "web:~ZmVpc2h1Om91XzUw|" + A;
    globalThis.__webMerged = { [WEBID]: G };
    globalThis.__extraMsgs = [{ ...msgs.filter((m) => m.room === G)[0], id: "dd000001.1", seq: 31, room: WEBID, text: "网页上说的一句", at: T0 + 9000 }];
    const pg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(WEBID), { waitUntil: "load" });
    await pg.waitForSelector('.rv-msg[data-id="dd000001.1"]', { timeout: 5000 });
    const st = await pg.evaluate((w) => ({
      on: [...document.querySelectorAll(".rv-list .ci.on")].map((c) => c.getAttribute("data-room")),
      webItems: document.querySelectorAll('.rv-list .ci[data-room="' + w + '"]').length,
      src: [...document.querySelectorAll(".rv-msg")].map((m) => [m.getAttribute("data-id"), !!m.querySelector(".rv-src"), (m.querySelector(".rv-src") || {}).textContent || ""]).filter((x) => x[1]),
      url: new URL(location.href).searchParams.get("room"),
      txt: document.body.innerText,
    }), WEBID);
    assert.deepEqual(st.on, [G], "拿 web room id 的深链: 选中的是主 room, 不是第二个 item: " + JSON.stringify(st.on));
    assert.equal(st.webItems, 0, "列表里没有那个 web room 的 item");
    assert.equal(st.url, G, "地址栏也是主 room");
    assert.deepEqual(st.src, [["dd000001.1", true, "网页"]], "只有并进来的 web 行带来源标 (主 room 自己的行没有): " + JSON.stringify(st.src));
    assert.ok(!/web ·/.test(st.txt), "页面文本没有「web ·」前缀");
    await pg.close();
    // 并进来的 web room 里另有一棵账 (持有人 bob, 如 me-room 的分身派活): 顶层仍只有主 room 一条, 两棵树的成员都挂在它下面 ——
    // 以前 topsOf 按原始 card.room 分顶层, web room 自成第二条, roomById 又解析回主 room, 同名 item 出现两次 (主 room 置顶时一条在置顶区、一条在下面)。
    globalThis.__tree = treeOf([G]).concat([{
      card: { key: "k:web", msg: "k.web", room: WEBID, holder: who("wizard", B), holderName: "bob", title: "web 里的活", openedAt: T0 + 9000, blocker: "running" },
      children: [{ card: { key: "k:web>dm", msg: "k.webdm", room: DM, holder: who("wizard", A), holderName: "alice", title: "派出去的活", openedAt: T0 + 9100, blocker: "running" }, children: [], summary: "running", descendants: 0, closed: 0 }],
      summary: "running", descendants: 1, closed: 0,
    }]);
    for (const pinG of [false, true]) {
      const pd = await browser.newPage({ viewport: { width: 1300, height: 800 } });
      await pd.addInitScript((g) => {
        const k = "corps.role.listPrefs.v1", all = JSON.parse(localStorage.getItem(k) || "{}");
        Object.keys(all).forEach((v) => { if (all[v] && all[v].pin) delete all[v].pin[g]; });
        localStorage.setItem(k, JSON.stringify(all));
      }, G);
      await pd.goto(base + "/role?id=t-ticket&room=" + enc(G), { waitUntil: "load" });
      await pd.waitForSelector('.rv-list .ci.top[data-room="' + G + '"]', { timeout: 5000 });
      if (pinG) {
        await pd.evaluate((g) => document.querySelector('.rv-list .ci.top[data-room="' + g + '"] [data-cpin]').click(), G);
        await pd.waitForSelector('.rv-pinned .ci.top[data-room="' + G + '"]', { timeout: 3000 });
      }
      const top = await pd.evaluate(([g, w]) => ({
        gTops: document.querySelectorAll('.rv-list .ci.top[data-room="' + g + '"]').length,
        wTops: document.querySelectorAll('.rv-list .ci.top[data-room="' + w + '"]').length,
        kids: [...document.querySelectorAll(".rv-list .ci.kid")].map((k) => k.getAttribute("data-room")),
      }), [G, WEBID]);
      assert.equal(top.gTops, 1, "主 room 顶层只出现一次 (pin=" + pinG + "): " + JSON.stringify(top));
      assert.equal(top.wTops, 0, "并进的 web room 不自成顶层 (pin=" + pinG + "): " + JSON.stringify(top));
      assert.ok(top.kids.includes(WEBID) && top.kids.includes(DM), "web room 里那棵账 (连同它的下游) 作为子项挂在主 room 下, 不丢 (pin=" + pinG + "): " + JSON.stringify(top));
      if (pinG) await pd.evaluate((g) => document.querySelector('.rv-list .ci.top[data-room="' + g + '"] [data-cpin]').click(), G);
      await pd.close();
    }
    globalThis.__tree = undefined;
    globalThis.__webMerged = undefined; globalThis.__extraMsgs = undefined;
  }

  assert.equal(errs.length, 0, "全程没有页面脚本错误: " + errs.join(" / "));
  console.log("room-graph.dom: " + JSON.stringify(counts) + " —— 节点数 = room + 参与者, 过程框与 wizard 视图可点开; 左栏名片与深链选中 role 正常");
  // ── 过程只在 chat detail 里内联: 打开 / 收起都不动左栏与右栏 (宽度、节点、class 一概不变) ──
  {
    globalThis.__duties = [];
    const enc = encodeURIComponent, TA = "chat:wrG#guide";
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const snap = (pg) => pg.evaluate(() => { const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return [Math.round(b.left), Math.round(b.width)]; }; return { side: r(".side"), gs: r("#gside"), cls: document.querySelector("#gside").className, app: document.querySelector("#app").className, inproc: document.querySelectorAll(".rv-inproc .px-step").length }; });
    const roundTrip = async (label, url, collapsed) => {
      const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      if (collapsed) await pg.addInitScript(() => { localStorage.setItem("corps.role.ctxCollapsed", "1"); });
      await pg.goto(base + url, { waitUntil: "load" });
      await pg.waitForSelector(".rv-tproc .rv-tproc-bar", { timeout: 5000, state: "attached" });
      await pg.addStyleTag({ content: css });
      await pg.waitForTimeout(300);
      const g0 = await snap(pg);
      await pg.evaluate(() => document.querySelector(".rv-tproc .rv-tproc-bar").click());   // 过程块 (与消息解耦, 独立插在消息之间)
      await pg.waitForSelector(".rv-inproc .px-step", { timeout: 5000 });
      const g1 = await snap(pg);
      assert.ok(g1.inproc > 0, label + ": 步骤摊在过程块里");
      assert.deepEqual([g1.side, g1.gs, g1.cls, g1.app], [g0.side, g0.gs, g0.cls, g0.app], label + ": 打开过程后左栏 / 右栏的位置、宽度、class 都不变: " + JSON.stringify([g0, g1]));
      assert.equal(await pg.evaluate(() => !!document.querySelector("#cx-close, #cx-back, .px-new, #cx-resize")), false, label + ": 没有过程面板的控件");
      await pg.evaluate(() => document.querySelector(".rv-tproc .rv-tproc-bar").click());
      await pg.waitForFunction(() => !document.querySelector(".rv-inproc"), null, { timeout: 5000 });
      const g2 = await snap(pg);
      assert.deepEqual([g2.side, g2.gs, g2.cls], [g0.side, g0.gs, g0.cls], label + ": 收起后仍不变");
      return pg;
    };
    await (await roundTrip("房间模式", "/role?id=t-ticket&room=" + enc(G), false)).close();
    await (await roundTrip("成员模式", "/role?id=t-ticket&role=" + enc(TA), false)).close();
    await (await roundTrip("右栏原本收起", "/role?id=t-ticket&room=" + enc(G), true)).close();
    // 「回到底部」在 chat detail (thread-box) 左下角, 只有向下箭头图标, 无文字 —— 要真样式才量得出位置。
    {
      const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await pg.goto(base + "/role?id=t-ticket&room=" + enc(G), { waitUntil: "load" });
      await pg.addStyleTag({ content: css });
      const tb = await pg.evaluate(() => { const b = document.querySelector("#to-bottom"); b.hidden = false; const r = b.getBoundingClientRect(), box = b.parentElement.getBoundingClientRect(); return { text: b.textContent.trim(), svg: b.querySelectorAll("svg").length, left: r.left - box.left, right: box.right - r.right, bottom: box.bottom - r.bottom }; });
      assert.equal(tb.text, "", "回到底部: 无文字"); assert.equal(tb.svg, 1, "回到底部: 只含一个箭头图标");
      assert.ok(tb.left <= 24 && tb.left < tb.right && tb.bottom <= 64, "回到底部: 在 chat detail 左下角 " + JSON.stringify(tb));
      await pg.close();
    }
  }

  // ── P4e-B: 左栏两排控件分层 (上排 = 填充轨道 + 白滑块; 下排 = 文字筛选 + 下划线 + 计数) · web 1:1 列表行的「网页」标 · 窄屏凭据入口不占行 ──
  {
    const WB = "web:" + "U1" + "|" + A;
    globalThis.__extraRooms = [{ ...roomFact(WB, "dm", [{ who: who("human", "U1"), name: "张三", via: "founder", since: 1, ord: 1, host: false }, { who: who("wizard", A), name: "alice", via: "invite", since: 1, ord: 2, host: true }], undefined), title: "张三 ↔ alice" }];
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.waitForSelector(".rv-list .ci", { timeout: 5000 });
    await pg.addStyleTag({ content: css });
    const cs = await pg.evaluate(() => {
      const st = (sel) => { const e = document.querySelector(sel); const c = getComputedStyle(e); return { bg: c.backgroundColor, color: c.color, bb: c.borderBottomWidth, fw: c.fontWeight, fs: c.fontSize }; };
      return { lfOn: st(".lf-seg button.on"), lfOff: st(".lf-seg button:not(.on)"), counts: [...document.querySelectorAll(".lf-seg button")].map((b) => b.textContent.trim()),
        statsInLf: !!document.querySelector('.lf .nav-tool[data-nav="stats"]'), win: document.querySelectorAll(".sp[data-dd=win]").length,
        webTag: [...document.querySelectorAll('.ci[data-room^="web:"] .ci-ap .ci-api')].map((e) => e.getAttribute('aria-label')), webTitle: (document.querySelector('.ci[data-room^="web:"] .nm') || {}).textContent, webInNm: !!document.querySelector('.ci[data-room^="web:"] .nm .ci-ap .ci-api'), grpTag: [...document.querySelectorAll('.ci[data-room="chat:wrG"] .ci-ap .ci-api')].map((e) => e.getAttribute('aria-label')), grpInNm: !!document.querySelector('.ci[data-room="chat:wrG"] .nm .ci-ap .ci-api') };
    });
    assert.equal(cs.statsInLf, true, "统计按钮在筛选行右端");
    assert.equal(cs.win, 0, "没有时间筛选器");
    assert.equal(cs.lfOn.bg, "rgba(0, 0, 0, 0)", "筛选选中项没有背景: " + JSON.stringify(cs.lfOn));
    assert.equal(cs.lfOn.bb, "2px", "筛选选中 = 2px 下划线: " + JSON.stringify(cs.lfOn));
    assert.notEqual(cs.lfOn.color, cs.lfOff.color, "筛选选中 = 强调色文字, 与未选中不同: " + JSON.stringify([cs.lfOn, cs.lfOff]));
    assert.ok(cs.counts.every((t) => !/0$/.test(t) || /[1-9]0$/.test(t)) && cs.counts.some((t) => /\d$/.test(t)), "筛选项后跟计数, 0 不写: " + JSON.stringify(cs.counts));
    assert.deepEqual(cs.webTag, [], "web 1:1 的列表行不再带接入点图标 (b015e94d): " + JSON.stringify(cs.webTag));
    assert.deepEqual(cs.grpTag, [], "企微群的列表行不再带接入点图标 (b015e94d): " + JSON.stringify(cs.grpTag));
    assert.ok(!cs.webInNm && !cs.grpInNm, "room 名 (.nm) 里没有接入点图标: " + JSON.stringify(cs));
    await pg.close();
    globalThis.__extraRooms = [];
    // 窄屏: 没会话时「输入凭据」收进头部空档, 不再独占一行压在列表上
    globalThis.__webAnon = true;
    const pm = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await pm.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pm.addStyleTag({ content: css });
    await pm.waitForSelector(".web-sess.in-head .web-login, .web-sess.in-side .web-login", { state: "attached", timeout: 5000 });
    const bk = await pm.$("button.back"); if (bk) await bk.click();   // 窄屏默认落在某个 room 里: 回会话列表页
    await pm.waitForSelector(".web-sess.in-side .web-login", { state: "visible", timeout: 5000 });
    const mv = await pm.evaluate(() => { const b = document.querySelector(".web-sess.in-side").getBoundingClientRect(), c = document.querySelector(".convs").getBoundingClientRect(); return { pos: getComputedStyle(document.querySelector(".web-sess.in-side")).position, bBottom: Math.round(b.bottom), bRight: Math.round(b.right), cTop: Math.round(c.top), overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth }; });
    assert.ok(["absolute", "relative"].includes(mv.pos) && mv.bBottom <= mv.cTop && mv.bRight <= 390 && !mv.overflow, "窄屏凭据入口不占行、不压列表、不横向溢出: " + JSON.stringify(mv));
    await pm.close();
    globalThis.__webAnon = false;
  }

  // ── 右栏默认态: 没人动过 (localStorage 无值) 时各宽度都展开; 人点过的选择优先 ──
  {
    globalThis.__cxDefault = true;
    const probe = async (w, seed) => {
      const pg = await browser.newPage({ viewport: { width: w, height: 900 } });
      if (seed !== undefined) await pg.addInitScript((v) => { try { localStorage.setItem("corps.role.ctxCollapsed", v); } catch (e) { /* 忽略 */ } }, seed);
      await pg.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
      await pg.waitForSelector(".rv-msg", { state: "attached", timeout: 5000 });
      await pg.waitForTimeout(300);
      const r = await pg.evaluate(() => ({ collapsed: !!document.querySelector(".gside.collapsed"), handle: !!document.querySelector("#cx-handle") && !document.querySelector("#cx-handle").hidden }));
      await pg.close();
      return r;
    };
    const [r1440, r1680, rOpen, rShut] = [await probe(1440), await probe(1680), await probe(1440, "0"), await probe(1680, "1")];
    globalThis.__cxDefault = false;
    // 74ec680c 起右栏默认展开 (名片住进来), 不再按宽度分; 把手桌面始终在 (展开 / 收起共用同一枚)。
    assert.deepEqual([r1440.collapsed, r1440.handle], [false, true], "1440 默认展开、把手在: " + JSON.stringify(r1440));
    assert.deepEqual([r1680.collapsed, r1680.handle], [false, true], "1680 默认展开、把手在: " + JSON.stringify(r1680));
    assert.equal(rOpen.collapsed, false, "人展开过 (值 0) 的选择优先于宽度默认");
    assert.equal(rShut.collapsed, true, "人收起过 (值 1) 的选择优先于宽度默认");
  }

  // ── P4e: 过程与消息解耦 —— 头行里没有过程入口 (摘要 / 钮都不挂), 同一轮后续句照常并进上一句 ──
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const m0 = { ...msgs[1], kind: "say", status: undefined, re: undefined, to: undefined };
    globalThis.__extraMsgs = [
      { ...m0, id: "dd000009.1", seq: 40, at: T0 + 7000, text: "带过程的一句", turn: "t1", dg: "1 步 · 派 1" },
      { ...m0, id: "dd000009.2", seq: 41, at: T0 + 7500, text: "同一轮的第二句", turn: "t1", dg: "1 步 · 派 1" },
    ];
    for (const [label, vp] of [["桌面", { width: 1440, height: 900 }], ["窄屏", { width: 390, height: 844 }]]) {
      const pg = await browser.newPage({ viewport: vp });
      await pg.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
      await pg.waitForSelector('.rv-msg[data-id="dd000009.1"]', { state: "attached", timeout: 5000 });
      await pg.addStyleTag({ content: css });
      await pg.waitForTimeout(300);
      const r = await pg.evaluate(() => {
        const a = document.querySelector('.rv-msg[data-id="dd000009.1"]'), b = document.querySelector('.rv-msg[data-id="dd000009.2"]');
        return { chips: a.querySelectorAll(".rv-dg, .rv-open").length + b.querySelectorAll(".rv-dg, .rv-open").length, secondCont: b.classList.contains("cont"),
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
      });
      assert.equal(r.chips, 0, label + ": 消息上没有过程入口: " + JSON.stringify(r));
      assert.ok(r.secondCont, label + ": 同一轮后续句并进上一句");
      assert.ok(!r.overflow, label + ": 无横向溢出");
      await pg.close();
    }
    globalThis.__extraMsgs = undefined;
  }

  // ── 点「正在」→ 线程底部摊出进行中的过程 (.rv-live, 在「正在」指示之上); 新步骤只追加 (已有节点不动); 收口定格; 拿不到 turn 时退化 ──
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const long = "git merge --ff-only wt/chat-workbench && npm run build && ./cli/corps.sh reload --some-very-long-flag-that-must-not-be-clipped";
    const mk = (n, o = {}) => ({ ok: true, turn: "tl1", line: n + " 步 · 读 " + n + " · 41s", live: true, ...o,
      steps: Array.from({ length: n }, (_, i) => ({ id: "s" + i, kind: "read", name: "Read", target: "f" + i + ".js", ts: Date.now() - 60000 + i, ...(i === n - 1 && o.live !== false ? { state: "run" } : { state: "ok", ms: 300 + i })})) });
    const liveOf = (turn) => [{ who: A, name: "alice", tool: "Bash", target: long, at: Date.now(), since: Date.now() - 9000, ...(turn ? { turn } : {}) }];
    globalThis.__live = liveOf("tl1");
    let n = 26;
    globalThis.__stepsFn = () => mk(n);
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await pg.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
    await pg.addStyleTag({ content: css });
    await pg.waitForSelector(".rv-typing .ty-one", { state: "visible", timeout: 8000 });
    const t0 = await pg.evaluate(() => { const b = document.querySelector(".rv-typing .ty-one"); return { tag: b.tagName, label: b.getAttribute("aria-label"), exp: b.getAttribute("aria-expanded"), txt: b.textContent, live: document.querySelector(".rv-live").hidden }; });
    assert.equal(t0.tag, "BUTTON", "「正在」指示是 button (键盘可达)");
    assert.ok(/正在/.test(t0.label) && /alice/.test(t0.label) && t0.exp === "false" && t0.live, "带 aria 标签与展开态, 没点之前清单是收着的: " + JSON.stringify(t0));
    await pg.focus(".rv-typing .ty-one"); await pg.keyboard.press("Enter");   // 键盘 Enter 触发
    await pg.waitForSelector(".rv-live .px-step", { timeout: 6000 });
    const o1 = await pg.evaluate(() => { const lv = document.querySelector(".rv-live"), last = [...lv.querySelectorAll(".px-step")].at(-1);
      window.__li = [...lv.querySelectorAll(".px-step")];
      return { vis: !lv.hidden, ctx: document.querySelector("#gside").className, sum: lv.querySelector(".px-sum").textContent, lastSt: last.querySelector(".px-st").textContent, lastLive: !!last.querySelector(".px-ms.tg-dur.live"), okOnLast: !!last.querySelector(".px-st.ok"),
        above: lv.getBoundingClientRect().bottom <= document.querySelector(".rv-typing").getBoundingClientRect().top + 1, exp: document.querySelector(".rv-typing .ty-one").getAttribute("aria-expanded") }; });
    assert.ok(o1.vis && !/ctx-proc/.test(o1.ctx) && o1.above, "清单在线程底部 (「正在」之上), 右栏不开过程: " + JSON.stringify(o1));
    assert.ok(/进行中/.test(o1.sum) && !/41s/.test(o1.sum), "进行中: 没有用时合计: " + o1.sum);
    assert.ok(o1.lastSt === "进行中" && o1.lastLive && !o1.okOnLast, "末步标「进行中」+ 已用时长, 无完成标: " + JSON.stringify(o1));
    assert.equal(o1.exp, "true", "指示按钮 aria-expanded 跟着清单走");
    // 展开第 1 步, 再追加步骤: 展开态保持、步骤数涨到 27
    await pg.click(".rv-live .px-step:first-child .px-row"); await pg.waitForTimeout(400);
    n = 27;
    await pg.waitForFunction(() => document.querySelectorAll(".rv-live .px-step").length === 27, null, { timeout: 9000 });
    const o2 = await pg.evaluate(() => { const now = [...document.querySelectorAll(".rv-live .px-step")]; return { open: now[0].classList.contains("open"), prevLastSt: now[25].querySelector(".px-st").textContent, prevLastMs: !!now[25].querySelector(".px-ms") }; });
    assert.ok(o2.open, "追加一步后第 1 步仍是展开的: " + JSON.stringify(o2));
    assert.ok(o2.prevLastSt === "✓" && o2.prevLastMs, "上一末步变完成并换成静态耗时: " + JSON.stringify(o2));
    // 收口: 轮结束、「正在」消失 —— 清单随指示一起收掉
    globalThis.__live = []; globalThis.__stepsFn = () => mk(27, { live: false, line: "27 步 · 读 27 · 41s" });
    await pg.waitForFunction(() => document.querySelector(".rv-live").hidden && document.querySelector(".rv-typing").hidden, null, { timeout: 9000 });
    await pg.close();
    // 退化: 这一轮还没有 turn 标识 / 读不到 → 清单里说明「正在向服务端取」; 之后拿到了换成时间线
    globalThis.__live = liveOf(""); globalThis.__stepsFn = () => ({ ok: false, error: "no" });
    const pf = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await pf.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
    await pf.addStyleTag({ content: css });
    await pf.waitForSelector(".rv-typing .ty-one", { state: "visible", timeout: 8000 });
    await pf.click(".rv-typing .ty-one");
    await pf.waitForFunction(() => /no/.test((document.querySelector(".rv-live") || {}).textContent || ""), null, { timeout: 6000 });
    assert.equal(await pf.evaluate(() => document.querySelectorAll(".rv-live .px-step").length), 0, "退化态没有步骤");
    globalThis.__live = liveOf("tl2"); globalThis.__stepsFn = () => mk(3);
    await pf.waitForSelector(".rv-live .px-step", { timeout: 10000 });
    await pf.close();
    // 成员面板不再渲染「正在做什么 / 此刻空闲」状态卡 (过程仍在 chat detail 内联)
    globalThis.__live = undefined; globalThis.__stepsFn = () => mk(3);
    globalThis.__doing = { tool: "Bash", target: "npm test", since: Date.now() - 42000, dg: "", turn: "tl3" };
    const pmv = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await pmv.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#guide") + "&room=", { waitUntil: "load" });
    await pmv.addStyleTag({ content: css });
    await pmv.waitForSelector("#gside.ctx-member", { timeout: 8000 });
    const gone = await pmv.evaluate(() => ({ mem: !!document.querySelector(".cx-mem"), live: !!document.querySelector(".wz-row.live"), idle: !!document.querySelector(".cx-idle") }));
    assert.deepEqual(gone, { mem: false, live: false, idle: false }, "成员面板不再渲染「正在做什么/此刻空闲」状态卡: " + JSON.stringify(gone));
    await pmv.close();
    globalThis.__live = undefined; globalThis.__stepsFn = undefined; globalThis.__doing = undefined;
  }

  // ── 对话列表 = 领主树: 顶层 = 一次对话 (头像 = 领地名前两字 + 领主色), 下层 = 领主派给成员的活 (头像 = 成员, 标题 = 首次派的话); 折叠图标紧跟 room 名之后; 按状态筛选; 进行中 / 已交代视觉不同 ──
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const enc = encodeURIComponent, HMX = "dm:lord2";
    globalThis.__extraRooms = [{ ...roomFact(HMX, "wecom-dm", [
      { who: who("wizard", B), name: "bob", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", B), T0 + 2000), summary: "排查配置同步" }];
    const card = (key, room, holder, name, title, closed) => ({ key, msg: key, room, holder: who("wizard", holder), holderName: name, title, openedAt: T0, blocker: closed ? "done" : "running", ...(closed ? { closedAt: T0 + 1000, brief: { line: "收到, 已办妥" } } : {}) });
    const node = (c, children = []) => ({ card: c, children, summary: c.blocker, descendants: children.length, closed: 0 });
    const treeOf2 = (closed) => [
      node(card("r1", G, A, "alice", "总结一下", closed), [node(card("c1", DM, B, "bob", "查一下配置", closed))]),
      node(card("r2", HMX, B, "bob", "第二位领主的对话", closed)),
    ];
    const open = async (tree, vp = { width: 1440, height: 900 }) => {
      globalThis.__tree = tree;
      const pg = await browser.newPage({ viewport: vp });
      const errs = [];
      pg.on("pageerror", (e) => errs.push(String(e)));
      await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
      await pg.addStyleTag({ content: css });
      await pg.waitForSelector(".rv-list .ci.kid, .rv-list .ci.top.st-done", { timeout: 8000 });
      pg._errs = errs;
      return pg;
    };
    // 进行中的树
    const pg = await open(treeOf2(false));
    const R = await pg.evaluate(([g, hmx]) => {
      const q = (sel) => document.querySelector(sel);
      const g0 = q('.ci.top[data-room="' + g + '"]'), g1 = q('.ci.top[data-room="' + hmx + '"]'), kid = q('.ci.kid[data-role="chat:wrG#worker"]');
      const fold = g0.querySelector(".l1 .ci-fold");
      const grp = g0.parentElement;
      const hue = (e) => e.querySelector(".av.lord").style.getPropertyValue("--lc");
      return {
        tops: [...document.querySelectorAll(".ci.top")].filter((x) => [g, hmx].includes(x.getAttribute("data-room"))).length, kids: document.querySelectorAll(".ci.kid").length,
        letters: [g0, g1].map((e) => e.querySelector(".av.lord").textContent), hues: [hue(g0), hue(g1)],
        terrEls: document.querySelectorAll(".ci-terr").length,
        land: [g0, g1].map((e) => { const c = e.querySelector(".l1 > .t.has-mem > .ci-mem"); return c ? [c.textContent, [getComputedStyle(c).color === getComputedStyle(e.querySelector(".nm")).color, getComputedStyle(c).fontWeight, getComputedStyle(e.querySelector(".nm")).fontWeight, getComputedStyle(e.querySelector(".l2 .pv")).color].join(), c.nextElementSibling.textContent === "：" && [...c.parentElement.children].indexOf(c.parentElement.querySelector(".nm")) > 1 /* 「：」之后是 .nm (接入点图标已内嵌在 .nm 里) */, e.querySelectorAll(".l2 .ci-mem").length, getComputedStyle(c).flexShrink] : null; }),
        before: [g0, g1, kid].map((e) => { const b = getComputedStyle(e, "::before"); return [b.content, b.position, b.top, b.bottom, b.left, b.backgroundColor]; }),
        titles: [g0, g1].map((e) => e.getAttribute("title")),
        avSize: [g0, g1].map((e) => { const a = e.querySelector(".av.lord"); return [a.offsetWidth, a.offsetHeight]; }),
        rowH: [g0, g1].map((e) => e.offsetHeight),
        kidAv: kid.querySelector(".av.mem").textContent, kidTitle: kid.querySelector(".nm").textContent, kidWho: kid.querySelector(".ci-mem").textContent, kidPv: kid.querySelector(".l2 .pv").textContent,
        sameGroup: kid.parentElement === grp && kid.previousElementSibling === g0, depth: kid.style.getPropertyValue("--lv") === "1" && !!kid.querySelector(".tr .g.own"),
        foldAfterName: !!fold && fold.previousElementSibling === g0.querySelector(".l1 .t") && fold.getBoundingClientRect().left < g0.querySelector(".l1 .ts").getBoundingClientRect().left, foldOnKid: !!q(".ci.kid .ci-fold"), foldOnPlain: !!g1.querySelector(".ci-fold"),
        st: [g0, g1, kid].map((e) => e.className.match(/st-(run|done)/)[1]), chips: [g0, kid].map((e) => !!e.querySelector(".l2 > :not(.pv)")), await: [g0, g1, kid].map((e) => e.getAttribute("data-await")),
        lf: [...document.querySelectorAll(".lf-seg button")].map((b) => b.getAttribute("data-lf") + ":" + b.textContent.trim()),
        title0: g0.querySelector(".nm").textContent,
        nmPad: (() => { const e = g0.querySelector(".nm"), b = e.getBoundingClientRect(), tb = e.closest(".t").getBoundingClientRect(); return [getComputedStyle(e).paddingRight, b.right <= tb.right + 0.5]; })(),
        summ: [g0, g1].map((e) => [e.querySelector(".nm").textContent, e.querySelector(".nm").getAttribute("data-pick"), e.querySelector(".l2 .pv").textContent]),
        divider: [g0, kid].map((e) => getComputedStyle(e, "::after").content),
        indent: kid.querySelector(".av").getBoundingClientRect().left - g0.querySelector(".av").getBoundingClientRect().left, railOff: Math.abs(kid.querySelector(".tr .g").getBoundingClientRect().left + 0.75 - (g0.querySelector(".av").getBoundingClientRect().left + g0.querySelector(".av").getBoundingClientRect().width / 2)), kidFits: kid.getBoundingClientRect().right <= g0.getBoundingClientRect().right + 0.5,
      };
    }, [G, HMX]);
    assert.deepEqual([R.tops, R.kids], [2, 1], "两个顶层 (两位领主的对话) + 一个成员行 (基线里不在任何树里的人 room 另算, 是无下游的兜底顶层): " + JSON.stringify(R));
    assert.deepEqual(R.letters, ["wezard", "bob"], "顶层头像文字 = 领地名全名 (alice 的 cwd /w/wezard; bob 没有 cwd → 领主名)");
    assert.equal(R.terrEls, 0, "不再有行尾 .ci-terr 项目名");
    assert.deepEqual(R.land.map((x) => x && x[0]), ["alice", "bob"], "title 里写「成员：话题」(成员 = 领主分身名, 取领地色): " + JSON.stringify(R.land));
    assert.ok(R.land.every((x) => x && x[1] === "true,400,400,rgb(137, 139, 142)"), "成员名与标题同为普通文本色、都不加粗, 第二行是更淡的 #898b8e (.ci .pv): " + JSON.stringify(R.land));
    assert.ok(R.land.every((x) => x && x[2] && x[3] === 0 && x[4] === "0"), "成员在 title 行首、紧跟「：」和话题 (.nm), l2 不再重复, 且不被压缩 (话题先省略): " + JSON.stringify(R.land));
    assert.equal(R.summ[1][0], "排查配置同步", "标题话题 = room 的 LLM 摘要 (summary): " + JSON.stringify(R.summ));
    assert.ok(R.summ[0][0] !== "" && R.summ.every((x) => x[1] === "room"), "没有摘要回落 room 标题; 话题段是单独的「开 room」点击区: " + JSON.stringify(R.summ));
    assert.ok(R.summ.every((x) => !/^(alice|bob|张三)[:：]/.test(x[2])), "第二行不再带说话人 / 当前成员: " + JSON.stringify(R.summ));
    assert.deepEqual(R.nmPad, ["4px", true], "话题段 (.nm) 的背景/内边距不被父级 .t 的 overflow:hidden 裁掉 (右 4px 内边距可见, 文字不贴右边缘): " + JSON.stringify(R.nmPad));
    assert.ok(R.before.every((b) => b[0] === '""' && b[1] === "absolute" && b[2] === "2px" && b[3] === "2px" && b[4] === "0px" && b[5] === "rgba(0, 0, 0, 0)"), "列表项 ::before = 上下内缩 2px 的行高亮底 (非选中态透明, 不是左缘条): " + JSON.stringify(R.before));
    assert.ok(R.titles[0].includes("领地 wezard") && R.titles[1].includes("领地 bob"), "title 里仍写领地全名: " + JSON.stringify(R.titles));
    assert.deepEqual(R.avSize, [[36, 36], [36, 36]], "头像尺寸不变: " + JSON.stringify(R.avSize));
    assert.notEqual(R.hues[0], R.hues[1], "不同领地 (wezard / bob) 的底色不同: " + JSON.stringify(R.hues));
    assert.ok(/^#[0-9a-f]{6}$/.test(R.hues[0]) && /^#[0-9a-f]{6}$/.test(R.hues[1]), "颜色取自固定色表: " + JSON.stringify(R.hues));
    assert.equal(R.kidAv, "bob", "成员行头像 = 那位成员");
    assert.equal(R.kidTitle, "查一下配置", "成员行标题 = 领主首次派给 ta 的那句话");
    assert.equal(R.kidWho, "bob", "成员名在标题行首 (「成员：标题」), 不在第二行");
    assert.ok(!/bob/.test(R.kidPv), "成员行第二行不再展示成员名: " + JSON.stringify(R.kidPv));
    assert.ok(R.sameGroup && R.depth, "成员行紧跟在顶层之后、缩一层: " + JSON.stringify(R));
    assert.ok(R.foldAfterName && !R.foldOnPlain && !R.foldOnKid, "有下游的行把折叠图标紧跟 room 名之后 (时间之前), 没有下游的不画: " + JSON.stringify(R));
    assert.deepEqual(R.st, ["run", "run", "run"], "未收口 = 进行中");
    assert.deepEqual(R.chips, [false, false], "第二行末尾不再挂「进行中」等状态标: " + JSON.stringify(R.chips));
    assert.deepEqual(R.await, [null, null, null], "在跑 (running) 不是等待, 不画等待箭头: " + JSON.stringify(R.await));
    assert.deepEqual(R.divider, ["none", "none"], "列表行之间没有分割线 (.ci::after 已去掉)");
    assert.ok(R.indent >= 24 && R.indent <= 32 && R.kidFits && R.railOff <= 1.5, "子行头像比父行右缩 28px (树线, 不是 margin)、不溢出父行, 竖线落在父头像中线上: " + JSON.stringify([R.indent, R.railOff, R.kidFits]));
    assert.ok(/^all:全部[2-4]$/.test(R.lf[0]) && R.lf[1] === "run:进行中2" && R.lf[2] === "stuck:卡住" && /^completed:已完成[0-9]*$/.test(R.lf[3]), "按状态筛选 + 计数 (无时间窗, 全部可见): " + JSON.stringify(R.lf));
    // 筛「已完成」: 没有; 筛「进行中」: 两棵树都在、已完成的类目不在
    await pg.click('[data-lf="completed"]');
    await pg.waitForFunction(() => !document.querySelector(".ci.st-run") && !document.querySelector(".ci.kid"), null, { timeout: 4000 });
    await pg.click('[data-lf="run"]');
    await pg.waitForFunction(() => document.querySelectorAll(".ci.top.st-run").length === 2 && document.querySelectorAll(".ci.kid").length === 1 && !document.querySelector(".ci.st-done"), null, { timeout: 4000 });
    await pg.click('[data-lf="all"]');
    // 折叠: 点图标只折叠下游, 不开 room
    await pg.click('.ci.top[data-room="' + G + '"] .ci-fold');
    await pg.waitForFunction(() => !document.querySelector(".ci.kid"), null, { timeout: 4000 });
    assert.equal(await pg.evaluate(() => new URLSearchParams(location.search).get("room") || ""), "", "点折叠图标不选中 room");
    await pg.click('.ci.top[data-room="' + G + '"] .ci-fold');
    await pg.waitForSelector(".ci.kid", { timeout: 4000 });
    // 点成员行 = 这位成员的全部记录 (没有选中 room); 子行收窄后行中线落在话题段 (.nm, data-pick=room) 上, 点头像避开它
    await pg.click(".ci.kid .av");
    await pg.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "bob" && document.querySelector(".ci.kid.on"), null, { timeout: 5000 });
    assert.equal(await pg.evaluate(() => new URLSearchParams(location.search).get("room") || ""), "", "成员行 = 看 ta 的全部记录, 不选 room");
    // 点顶层 = 领主分身的全部记录 (同成员行, 不选 room)
    await pg.click('.ci.top[data-room="' + G + '"] .av');   // 行中线会落在折叠图标 (紧跟话题) 或话题段上: 点头像避开
    await pg.waitForFunction((g) => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice" && document.querySelector('.ci.top.on[data-room="' + g + '"]') && !document.querySelector(".ci.kid.on"), G, { timeout: 5000 });
    assert.equal(await pg.evaluate(() => new URLSearchParams(location.search).get("room") || ""), "", "顶层 = 领主分身的全部记录, 不选 room");
    // 点话题 (摘要) 段 = 开这个 room, 不是成员
    await pg.click('.ci.top[data-room="' + HMX + '"] .nm');
    await pg.waitForFunction((h) => new URLSearchParams(location.search).get("room") === h, HMX, { timeout: 5000 });
    assert.deepEqual(pg._errs, [], "页面无脚本错误: " + pg._errs.join("; "));
    await pg.close();
    // 已交代的树: 默认展开 (不自动折叠, 手动折叠才收起)、标题变细 (头像不淡出), 行尾「✓ 已交代」, 没有进行中标
    const pd = await open(treeOf2(true));
    const D2 = await pd.evaluate((g) => {
      const g0 = document.querySelector('.ci.top[data-room="' + g + '"]');
      const cs = (e, sel) => getComputedStyle(e.querySelector(sel));
      return { kids: document.querySelectorAll(".ci.kid").length, st: g0.className.match(/st-(run|done)/)[1], ok: !!g0.querySelector(".ci-ok"), run: !!g0.querySelector(".ci-run"), foldOpen: g0.querySelector(".ci-fold").classList.contains("open"),
        nmWeight: cs(g0, ".nm").fontWeight, avOpacity: getComputedStyle(g0.querySelector(".av")).opacity, lordBg: getComputedStyle(g0.querySelector(".av")).backgroundColor, kidBg: getComputedStyle(document.querySelector(".ci.kid > .av.mem")).backgroundColor, lf: [...document.querySelectorAll(".lf-seg button")].map((b) => b.textContent.trim()) };
    }, G);
    assert.deepEqual([D2.kids, D2.st, D2.ok, D2.run, D2.foldOpen], [1, "done", false, false, true], "已交代: 默认展开、不再画 ✓ 勾子 (c54a6f64 起已完成行无状态标, 靠淡出 + 变细表达)、也没有进行中标: " + JSON.stringify(D2));
    assert.ok(Number(D2.nmWeight) < 600 && Number(D2.avOpacity) === 1, "已交代的标题变细、头像不淡出: " + JSON.stringify(D2));
    assert.ok(D2.kidBg !== D2.lordBg, "非领主副本 (spawn 出的执行者) 头像保持原浅底, 不用领主色: " + JSON.stringify(D2));
    assert.ok(/^全部\d+$/.test(D2.lf[0]) && D2.lf[1] === "进行中" && D2.lf[2] === "卡住" && D2.lf[3] === "已完成" && D2.lf.length === 4 && !D2.lf.some((t) => /已交代/.test(t)), "筛选行只有 全部 / 进行中 / 卡住 / 已完成 (b5e3eaba 删了「已交代」分组): " + JSON.stringify(D2.lf));
    await pd.close();
    // 领主副本 (node.steward) 不管在哪都画成领地 avatar (与顶层 .av.lord 同样: 领地名排字 + 领地色底): bob 的领地 = 名字 bob (无 cwd), 与它当领主的 HMX 顶层行同色
    WORLD.nodes[1].steward = true;
    try {
      const pl = await open(treeOf2(true));
      const L = await pl.evaluate((hmx) => {
        const g1 = document.querySelector('.ci.top[data-room="' + hmx + '"] > .av'), k = document.querySelector('.ci.kid > .av.mem'), ks = getComputedStyle(k);
        return { tav: k.classList.contains("tav"), text: k.textContent, kidBg: ks.backgroundColor, color: ks.color, shadow: ks.boxShadow, hmxBg: getComputedStyle(g1).backgroundColor };
      }, HMX);
      assert.ok(L.tav && L.text === "bob" && L.kidBg === L.hmxBg && L.color === "rgb(255, 255, 255)" && L.shadow === "none", "领主副本子行 = 领地 avatar (领地名 + 同领地顶层色, 白字, 无描边): " + JSON.stringify(L));
      // 同一个领主副本在名片 (44px) 与消息行 / 成员列表 (av-x) 里也是领地 avatar, 同色
      await pl.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#worker"), { waitUntil: "load" });
      await pl.addStyleTag({ content: css });
      await pl.waitForSelector(".rolebar .id .av", { timeout: 8000 });
      const C = await pl.evaluate(() => {
        const card = document.querySelector(".rolebar .id .av"), xs = [...document.querySelectorAll('.av-x[data-node="chat:wrG#worker"]')];
        return { card: card.className, cardText: card.textContent, cardBg: getComputedStyle(card).backgroundColor, avx: xs.map((e) => e.className + "|" + getComputedStyle(e).backgroundColor) };
      });
      assert.ok(/\btav\b/.test(C.card) && C.cardText === "bob" && C.cardBg === L.hmxBg, "名片头像 = 领地 avatar: " + JSON.stringify(C));
      assert.ok(C.avx.every((x) => /\btav\b/.test(x) && x.endsWith("|" + L.hmxBg)), "消息行 / 成员列表里的 bob 头像 = 领地 avatar: " + JSON.stringify(C));
      await pl.close();
    } finally { delete WORLD.nodes[1].steward; }
    // 头像边线是发丝 (0.5px)
    {
      const css0 = css;
      assert.ok(/\.ci > \.av \{[^}]*inset 0 0 0 \.5px/.test(css0) && /\.mosaic \{[^}]*border: \.5px/.test(css0), "头像边线 0.5px");
    }
    globalThis.__extraRooms = []; globalThis.__tree = undefined;
  }

  // ── 对话列表吸收了看板的能力: 状态点按 blocker 着色 (卡住 = 等人 / 卡审批 / 休眠 / 闲着)、静默 (红 = 过催办阈值, 在跑的不标红)、在跑行写「正在…」、已交代行写 brief + commit、
  //    根行 已交代/下游总数、「卡住」过滤、陈年收进底部折叠条 (置灰)、进展树被 treeLimit 截断时有脚注。
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const R1 = "dm:lb1", R2 = "dm:lb2", R3 = "dm:lb3", R4 = "dm:lb4";
    globalThis.__extraRooms = [[R1, A], [R2, B], [R3, A], [R4, B]].map(([id, h], i) => roomFact(id, "wecom-dm", [
      { who: who("wizard", h), name: h === A ? "alice" : "bob", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", h), T0 + 100 + i));
    const c = (key, room, holder, name, title, extra) => ({ key, msg: key, room, holder: who("wizard", holder), holderName: name, title, openedAt: T0, blocker: "running", ...extra });
    const nd = (card, children = [], d = {}) => ({ card, children, summary: card.blocker, descendants: children.length, closed: children.filter((k) => k.card.closedAt).length, ...d });
    globalThis.__tree = [
      nd(c("lb-r1", R1, A, "alice", "卡住的对话", { blocker: "peer" }), [nd(c("lb-k1", DM, B, "bob", "查配置", { blocker: "idle", idleMs: 40 * 60000, column: "overdue" }))]),
      nd(c("lb-r2", R2, B, "bob", "在跑的对话", { blocker: "running", idleMs: 1000, live: { tool: "Bash", target: "npm test", at: Date.now() - 5000 } }), [
        nd(c("lb-k2", G, A, "alice", "已办完的子活", { blocker: "done", closedAt: T0 + 1000, brief: { line: "已办完", commits: ["abc1234"] } })),
      ]),
      nd(c("lb-r3", R3, A, "alice", "陈年的对话", { blocker: "stale", idleMs: 30 * 3600000 })),
      nd(c("lb-r4", R4, B, "bob", "交代完的对话", { blocker: "done", closedAt: T0 + 1000 })),
    ];
    globalThis.__treeTotal = 75;
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    pg.on("pageerror", (e) => errs.push(String(e)));
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.addStyleTag({ content: css });
    await pg.waitForSelector('.rv-list .ci.top[data-room="' + R1 + '"]', { timeout: 8000 });
    // 左栏的行是随 world / 树的几次回包陆续画齐的: 等「全部」计数到 5 再量, 不然只量到先到的那几行 (时序抖动, 与被测逻辑无关)。
    await pg.waitForFunction(() => /全部\s*5/.test((document.querySelector('.lf-seg button[data-lf="all"]') || {}).textContent || ""), null, { timeout: 8000 }).catch(() => {});
    const L = await pg.evaluate(([r1, r2, r3, r4]) => {
      const q = (sel) => document.querySelector(sel), top = (r) => q('.ci.top[data-room="' + r + '"]');
      const t1 = top(r1), t2 = top(r2);
      const kid1 = q('.ci.kid[data-role="chat:wrG#worker"]'), kid2 = [...document.querySelectorAll(".ci.kid")].find((e) => /已办完/.test(e.textContent));
      return {
        lf: [...document.querySelectorAll(".lf-seg button")].map((b) => b.getAttribute("data-lf") + ":" + b.textContent.trim()),
        t1aw: [t1.getAttribute("data-await"), !!t1.querySelector(".tr .aw"), /等同伴/.test(t1.title), !!t1.querySelector(".tr .g.stub.wd")], t1nm: !!t1.querySelector(".ci-nm"),
        kid1: kid1 && [kid1.getAttribute("data-await"), kid1.getAttribute("data-awaited"), kid1.querySelectorAll(".l2 > :not(.pv), .ci-bk").length, /闲着/.test(kid1.innerText)],
        // 等待边: t1 (等同伴) → kid1 (它派出的、仍开着的活)。路径 = t1 头像下的 stub + kid1 的 ┗ 竖线与横线, 全黄; 箭头尖端贴 kid1 头像左缘, 箭头 / 横线 / 头像三条中线对齐。
        edge: kid1 && (() => {
          const wait = (() => { const p = document.createElement("i"); p.style.color = "var(--st-wait)"; kid1.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; })();
          const av = kid1.querySelector(":scope > .av").getBoundingClientRect(), aw = kid1.querySelector(".tr .aw").getBoundingClientRect(), g = kid1.querySelector(".tr .g.own"), gs = getComputedStyle(g), gr = g.getBoundingClientRect();
          const stub = getComputedStyle(t1.querySelector(".tr .g.stub")).backgroundColor;
          return { colors: [stub, gs.borderLeftColor, gs.borderBottomColor].every((c) => c === wait), tipGap: Math.round((av.left - aw.right) * 10) / 10,
            awMid: Math.round((aw.top + aw.height / 2 - (av.top + av.height / 2)) * 10) / 10, lineMid: Math.round((gr.bottom - 0.75 - (av.top + av.height / 2)) * 10) / 10 };
        })(),
        // 头像对前两行居中: 头像中线 − (l1 上沿 + l2 下沿)/2; 有 / 无第三行的两行应一样 (≈0), 第三行在两行文字之下。
        geo: [t1, t2].map((e) => { const av = e.querySelector(":scope > .av").getBoundingClientRect(), l1 = e.querySelector(".l1").getBoundingClientRect(), l2 = e.querySelector(".l2").getBoundingClientRect(), l3 = e.querySelector(".l3");
          return { off: Math.round((av.top + av.height / 2 - (l1.top + l2.bottom) / 2) * 10) / 10, l3Below: l3 ? l3.getBoundingClientRect().top >= l2.bottom && l3.getBoundingClientRect().left >= l1.left - 0.5 : null, h: Math.round(e.getBoundingClientRect().height) }; }),
        t2live: (t2.querySelector(".l3 .ci-live") || {}).textContent, t2pv: t2.querySelector(".l2 .pv").textContent, t2bg: (() => { const lv = t2.querySelector(".ci-live"), bg = getComputedStyle(lv).backgroundColor, m = bg.match(/\/\s*([\d.]+)\)$/) || bg.match(/^rgba\([^)]*,\s*([\d.]+)\)$/);
          return { bg, alpha: m ? Number(m[1]) : 1, w: Math.round(lv.getBoundingClientRect().width), l3w: Math.round(t2.querySelector(".l3").getBoundingClientRect().width), over: lv.scrollWidth > lv.clientWidth }; })(),
        kid2: kid2 && [kid2.className.includes("st-done"), kid2.querySelector(".pv").textContent],
        stale: (q(".tg-stale") || {}).textContent, staleRow: !!top(r3), doneRow: !!top(r4),
        cut: (q(".tg-cut") || {}).textContent,
      };
    }, [R1, R2, R3, R4]);
    assert.equal(L.lf.join("|").replace(/\s+/g, ""), "all:全部5|run:进行中2|stuck:卡住1|completed:已完成", "计数 (基线里不在树里的两个人 room 也算, 时间筛选去掉后 3 天前的 wrOld 不再被剔; 陈年不计): 全部 5 · 进行中 2 · 卡住 1, 没有「已交代」分组 (b5e3eaba): " + JSON.stringify(L.lf));
    assert.deepEqual(L.t1aw, ["peer", false, true, true], "在等 (等同伴) 的顶层: 自己不画箭头 (词在 title 里), 头像下通往被等方的那段树线变黄: " + JSON.stringify(L));
    assert.deepEqual(L.kid1, [null, "1", 0, false], "被等的成员行 (自己闲着) 标 data-awaited, 不展示状态点 / 词: " + JSON.stringify(L));
    assert.ok(L.edge && L.edge.colors && L.edge.tipGap >= 0 && L.edge.tipGap <= 2 && Math.abs(L.edge.awMid) <= 1 && Math.abs(L.edge.lineMid) <= 1,
      "等待边 t1 → kid1: 路径全黄, 箭头尖端贴头像左缘 (0~2px), 箭头 / 拐角横线与头像中线对齐 (≤1px): " + JSON.stringify(L.edge));
    assert.equal(L.t1nm, false, "列表项不再画 已交代/下游总数 (x/y)");
    // 「⏱ 静默钟」(.ci-idle) 已在 f5bd68e9 去掉 (列表只留状态点), 不再断言静默 / 逾期红字。
    assert.ok(/正在\s*Bash/.test(L.t2live || "") && !/正在/.test(L.t2pv), "在跑: 第三行写「正在 Bash …」, 第二行仍是最后一条消息: " + JSON.stringify(L));
    assert.ok(L.geo.every((g) => Math.abs(g.off) <= 1) && L.geo[1].l3Below === true && L.geo[1].h > L.geo[0].h, "第三行不动头像: 有 / 无第三行的行头像都对前两行居中, 第三行另起在两行文字下方、左缘对齐文字列: " + JSON.stringify(L.geo));
    assert.ok(L.t2bg.alpha > 0 && L.t2bg.alpha < 1, "第三行执行说明块是带透明度的浅绿底 (选中态底色上仍凸显): " + JSON.stringify(L.t2bg));
    assert.ok(!L.t2bg.over && L.t2bg.w < L.t2bg.l3w - 20, "第三行宽度按内容收, 不撑满、末尾不留空白: " + JSON.stringify(L.t2bg));
    assert.ok(L.kid2 && L.kid2[0] && !/abc1234/.test(L.kid2[1]), "已交代的成员行第二行也是 room 最后一条消息, 不再换成 brief: " + JSON.stringify(L.kid2));
    assert.ok(/陈年\s*1/.test(L.stale || "") && !L.staleRow && L.doneRow, "陈年收进底部折叠条, 默认不展开; 已交代的留在主列表: " + JSON.stringify(L));
    assert.ok(/4\/75, 加载更多/.test(L.cut || ""), "进展树被截断时有脚注: " + L.cut);
    // 展开陈年: 行置灰 (.st-stale), 灰空心点
    await pg.click(".tg-stale");
    if (process.env.CORPS_TEST_SHOT) await pg.screenshot({ path: process.env.CORPS_TEST_SHOT + "/list.png", clip: { x: 0, y: 0, width: 460, height: 560 } });   // 自验用: 看一眼列表长什么样
    const S1 = await pg.evaluate((r3) => { const e = document.querySelector('.ci.top[data-room="' + r3 + '"]'); return e && [e.classList.contains("st-stale"), !!e.querySelector(".l2 > :not(.pv)"), Number(getComputedStyle(e.querySelector(".av")).opacity) < 1]; }, R3);
    assert.deepEqual(S1, [true, false, true], "展开后陈年行置灰 (不再挂状态点): " + JSON.stringify(S1));
    // 「卡住」过滤: 只剩球卡着的那一棵
    await pg.click('.lf-seg button[data-lf="stuck"]');
    const F = await pg.evaluate(() => ({ tops: [...document.querySelectorAll(".ci.top")].map((e) => e.getAttribute("data-room")), stale: !!document.querySelector(".tg-stale") }));
    assert.deepEqual(F.tops.filter((x) => x.startsWith("dm:lb")), ["dm:lb1"], "卡住只留 R1 这棵: " + JSON.stringify(F));
    assert.equal(F.stale, false, "卡住视图没有陈年条");
    assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
    await pg.evaluate(() => localStorage.removeItem("corps.role.listFilter"));
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__tree = undefined; globalThis.__treeTotal = undefined;
  }

  // ── 等人回话的等待边是红的 (z 2027-01-01): 成员 need 了提问的人 → 树里补一行那个人 (人自己的头像: 首字 + 金底圆, 不是 👤), 红线 + 红箭头指向它;
  //    成员 chat_ask 的人 (人持有的子行) 同样红。顶层行自己仍不画箭头。
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const H1 = "dm:hn1", H2 = "dm:hn2";
    globalThis.__extraRooms = [[H1, A], [H2, B]].map(([id, h], i) => roomFact(id, "wecom-dm", [
      { who: who("wizard", h), name: h === A ? "alice" : "bob", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", h), T0 + 100 + i));
    const nd = (card, children = []) => ({ card, children, summary: card.blocker, descendants: children.length, closed: 0 });
    globalThis.__tree = [
      nd({ key: "hn-r1", msg: "hn-r1", room: H1, holder: who("wizard", A), holderName: "alice", asker: who("human", "U1"), askerName: "张三", title: "要人拍板", openedAt: T0, blocker: "human", idleMs: 60000 }),
      nd({ key: "hn-r2", msg: "hn-r2", room: H2, holder: who("wizard", B), holderName: "bob", asker: who("wizard", A), askerName: "alice", title: "问人", openedAt: T0, blocker: "peer" }, [
        nd({ key: "hn-k2", msg: "hn-k2", room: H2, holder: who("human", "U1"), holderName: "张三", asker: who("wizard", B), askerName: "bob", title: "选哪个", openedAt: T0, blocker: "human", idleMs: 60000 }),
      ]),
    ];
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    pg.on("pageerror", (e) => errs.push(String(e)));
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.addStyleTag({ content: css });
    await pg.waitForSelector('.rv-list .ci.kid[data-room="' + H2 + '"]', { timeout: 8000 });
    const L = await pg.evaluate(([h1, h2]) => {
      const bad = (() => { const p = document.createElement("i"); p.style.color = "var(--st-bad)"; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; })();
      const kidOf = (r) => document.querySelector('.rv-list .ci.kid[data-room="' + r + '"]'), top = (r) => document.querySelector('.rv-list .ci.top[data-room="' + r + '"]');
      const edge = (t, k) => { const av = k.querySelector(":scope > .av"), aw = k.querySelector(".tr .aw"), g = getComputedStyle(k.querySelector(".tr .g.own")), st = t.querySelector(".tr .g.stub");
        return { av: av.textContent, avCls: av.className, avBg: getComputedStyle(av).backgroundColor, radius: getComputedStyle(av).borderRadius, awaited: k.getAttribute("data-awaited"), aw: !!aw && aw.classList.contains("r"),
          awColor: aw && getComputedStyle(aw).borderLeftColor, line: [g.borderLeftColor, g.borderBottomColor, st && getComputedStyle(st).backgroundColor].every((c) => c === bad), topAw: !!t.querySelector(".tr .aw"),
          done: !!k.querySelector(".ci-done"), nm: (k.querySelector(".ci-mem") || {}).textContent };
      };
      return { bad, need: edge(top(h1), kidOf(h1)), ask: edge(top(h2), kidOf(h2)), needKids: document.querySelectorAll('.rv-list .ci.kid[data-room="' + h1 + '"]').length };
    }, [H1, H2]);
    for (const k of ["need", "ask"]) {
      const e = L[k];
      assert.ok(e.av === "张" && /\bav-h\b/.test(e.avCls) && e.radius === "50%" && e.avBg !== "rgba(0, 0, 0, 0)", k + ": 人行用那个人自己的头像 (首字 + 金底圆), 不是 👤: " + JSON.stringify(e));
      assert.ok(e.awaited === "1" && e.aw && e.awColor === L.bad && e.line && !e.topAw, k + ": 红线 + 红箭头指向人, 顶层自己不画箭头: " + JSON.stringify(e));
    }
    assert.ok(L.needKids === 1 && L.need.nm === "张三" && !L.need.done, "need 提问人 → 树里补一行那个人 (只一行, 不带完成勾子): " + JSON.stringify(L));
    assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
    if (process.env.CORPS_TEST_SHOT) await pg.screenshot({ path: process.env.CORPS_TEST_SHOT + "/human-wait.png", clip: { x: 0, y: 0, width: 460, height: 420 } });
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__tree = undefined;
  }

  // ── 成员空闲时 chatitem 第二行不显示「正在 …」, 而是 room 最后一条消息 (z 2026-12-31: corps-76 已 idle 仍挂着「正在 Bash …」)。
  //    根因: 卡片详情缓存 (localStorage) 里的旧 live 在服务端不再给 live 后没清, d.at 随 dg 每拍刷新, 被 tgApplyDetail 当新鲜的贴回去。
  {
    const R5 = "dm:lb5", R6 = "dm:lb6";
    globalThis.__extraRooms = [R5, R6].map((id, i) => ({ ...roomFact(id, "wecom-dm", [
      { who: who("wizard", B), name: "bob", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", B), T0 + 900 + i), last: { seq: 2, at: T0 + 900 + i, preview: "最后一句-" + id } }));
    const card = (key, room, extra) => ({ key, msg: key, room, holder: who("wizard", B), holderName: "bob", title: "空闲判定", openedAt: T0, dg: "1 步 · 跑 1", ...extra });
    const nd = (c) => ({ card: c, children: [], summary: c.blocker, descendants: 0, closed: 0 });
    const run = { tool: "Bash", target: "for i in 1 2 3; do npm run build && npm test -- --reporter dot; done", at: Date.now() - 5000 };   // 长对象: 第三行要截断
    globalThis.__tree = [nd(card("lb-i5", R5, { blocker: "running", live: run })), nd(card("lb-i6", R6, { blocker: "idle", idleMs: 60000, live: run }))];
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    pg.on("pageerror", (e) => errs.push(String(e)));
    const look = () => pg.evaluate(([a, b]) => [a, b].map((r) => { const e = document.querySelector('.ci.top[data-room="' + r + '"]'); return e ? { live: !!e.querySelector(".l3 .ci-live"), pv: e.querySelector(".pv").textContent, l3: (e.querySelector(".l3") || {}).textContent || "" } : null; }), [R5, R6]);
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.waitForSelector('.rv-list .ci.top[data-room="' + R5 + '"] .ci-live', { timeout: 8000 });
    await pg.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });   // 下面量第三行几何要真样式 (夹具外壳不带 chat.css)
    const A0 = await look();
    // 线上长命令截断时 (z [16]): 只有对象 (code) 省略, 「· 多久前」恒在块尾; 块右缘 = 文字列右缘, 块尾到最后一段文字的空白只剩右内边距 (与左边对称)。
    const TL = await pg.evaluate((r) => { const e = document.querySelector('.ci.top[data-room="' + r + '"]'), lv = e.querySelector(".ci-live"), v = lv.getBoundingClientRect(), t = lv.querySelector(".lv-t").getBoundingClientRect(), c = lv.querySelector("code");
      return { tail: Math.round((v.right - parseFloat(getComputedStyle(lv).paddingRight) - t.right) * 10) / 10, flush: Math.round((e.querySelector(".l2").getBoundingClientRect().right - v.right) * 10) / 10, cut: c.scrollWidth > c.clientWidth, blockCut: lv.scrollWidth > lv.clientWidth + 0.5, t: lv.textContent }; }, R5);
    assert.ok(Math.abs(TL.tail) <= 0.5 && Math.abs(TL.flush) <= 0.5 && TL.cut && !TL.blockCut && /·\s*\S/.test(TL.t), "第三行长命令: 只截对象, 时间恒在块尾, 块尾不留空白、右缘对齐第二行: " + JSON.stringify(TL));
    assert.ok(A0[0].live && /正在\s*Bash/.test(A0[0].l3) && A0[0].pv === "最后一句-" + R5, "在跑的成员: 第三行写「正在 Bash …」, 第二行仍是最后一条消息: " + JSON.stringify(A0));
    assert.ok(A0[1] && !A0[1].live && A0[1].pv === "最后一句-" + R6, "卡片不在跑 (idle) 即使带着 live 也不显示 toolcall, 显示最后一条消息: " + JSON.stringify(A0));
    // 轮收口: 服务端同一张卡转 idle、仍带 dg、不再给 live。重载页面 (详情缓存在 localStorage 里留着) 后不得把旧 live 贴回去。
    globalThis.__tree = [nd(card("lb-i5", R5, { blocker: "idle", idleMs: 1000 })), nd(card("lb-i6", R6, { blocker: "idle", idleMs: 60000 }))];
    await pg.reload({ waitUntil: "load" });
    await pg.waitForSelector('.rv-list .ci.top[data-room="' + R5 + '"]', { timeout: 8000 });
    // 首屏先画本地缓存的树快照 (stale-while-revalidate, 那时卡还是 running), 等新树回包重画。
    await pg.waitForFunction((r) => { const e = document.querySelector('.ci.top[data-room="' + r + '"]'); return e && !e.querySelector(".ci-live"); }, R5, { timeout: 8000 }).catch(() => {});
    await pg.waitForTimeout(500);
    const A1 = await look();
    assert.ok(A1[0] && !A1[0].live && A1[0].pv === "最后一句-" + R5, "成员转空闲后: 第二行 = 最后一条消息, 不再是缓存里的旧「正在」: " + JSON.stringify(A1));
    const cached = await until(async () => { const d = await idbFirst(pg, "detail|"); const x = d && d.map && d.map["lb-i5"]; return x && x.live === undefined ? x : null; }, 3000) || ((await idbFirst(pg, "detail|")) || { map: {} }).map["lb-i5"];
    assert.ok(cached && cached.live === undefined, "详情缓存里的旧 live 随服务端不再给而清掉: " + JSON.stringify(cached));
    assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__tree = undefined;
  }

  // ── 根排在已加载页之外的对话也要有下游 (z 反馈「刷新后顶层的 children 还是没了」):
  //    树按根分页 (首屏 60 棵), 一间热群几百条根账把别的对话的根挤出首屏; 列表顶层却来自全部 room, 被挤出的对话走平铺兜底 (kids: []) ——
  //    前端要对「露出来、却没有已加载根落在它名下」的顶层按 room 补树 (treeRooms=), 刷新后照样有下游。
  {
    const HOT = "dm:hot1", FAR = "dm:far1";
    globalThis.__extraRooms = [[HOT, A, T0 + 900], [FAR, B, T0 + 800]].map(([id, h, at]) => roomFact(id, "wecom-dm", [
      { who: who("wizard", h), name: h === A ? "alice" : "bob", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", h), at));
    const c = (key, room, holder, name, title, extra) => ({ key, msg: key, room, holder: who("wizard", holder), holderName: name, title, openedAt: T0, blocker: "done", closedAt: T0 + 10, ...extra });
    const nd = (card, children = []) => ({ card, children, summary: card.blocker, descendants: children.length, closed: children.length });
    // 首屏: 热群的 3 条根 (总数 500, 远没翻完); FAR 的根 + 它派给 bob 的子账不在首屏
    // (页尾那间 G 多半被页界切开, 照样要补; 这里断言的是页中间的热群不重复问)
    globalThis.__tree = [1, 2, 3].map((i) => nd(c("hot-" + i, HOT, A, "alice", "热群的活 " + i))).concat([nd(c("tail-g", G, A, "alice", "页尾"))]);
    globalThis.__treeTotal = 500;
    globalThis.__treeByRooms = (rs) => (rs.includes(FAR) ? [nd(c("far-r", FAR, B, "bob", "被挤出首屏的对话"), [nd(c("far-k", DM, A, "alice", "far 的下游"))])] : []);
    globalThis.__treeRoomsAsked = [];
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    pg.on("pageerror", (e) => errs.push(String(e)));
    const kidsOfFar = () => pg.evaluate((far) => {
      const top = document.querySelector('.ci.top[data-room="' + far + '"]');
      if (!top) return null;
      const out = []; let e = top.nextElementSibling;
      while (e && e.classList.contains("kid")) { out.push(e.textContent.replace(/\s+/g, " ").trim()); e = e.nextElementSibling; }
      return out;
    }, FAR);
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.waitForSelector('.rv-list .ci.top[data-room="' + FAR + '"]', { timeout: 8000 });
    await pg.waitForFunction((far) => { const t = document.querySelector('.ci.top[data-room="' + far + '"]'); return !!t && !!t.nextElementSibling && t.nextElementSibling.classList.contains("kid"); }, FAR, { timeout: 8000 }).catch(() => {});
    const K1 = await kidsOfFar();
    assert.ok(K1 && K1.length === 1 && /far 的下游/.test(K1[0]), "根不在首屏的对话按 room 补树后有下游行: " + JSON.stringify(K1));
    assert.ok(globalThis.__treeRoomsAsked.some((rs) => rs.includes(FAR) && rs.includes(G) && !rs.includes(HOT)), "只问没被首屏覆盖的对话 (热群在页中间已有根, 不问; 页尾的 G 要问): " + JSON.stringify(globalThis.__treeRoomsAsked));
    // 刷新: 快照里带着补来的树, 首帧就有下游 (不等补树回包也不缩回平铺)
    globalThis.__treeByRooms = (rs) => (rs.includes(FAR) ? [nd(c("far-r", FAR, B, "bob", "被挤出首屏的对话"), [nd(c("far-k", DM, A, "alice", "far 的下游"))])] : []);
    await pg.reload({ waitUntil: "load" });
    await pg.waitForSelector('.rv-list .ci.top[data-room="' + FAR + '"]', { timeout: 8000 });
    const K2 = await kidsOfFar();
    assert.ok(K2 && K2.length === 1, "刷新后下游仍在: " + JSON.stringify(K2));
    assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
    await idbDel(pg, "tree|"); await idbDel(pg, "detail|");
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__tree = undefined; globalThis.__treeTotal = undefined; globalThis.__treeByRooms = undefined; globalThis.__treeRoomsAsked = undefined;
  }

  // ── 列表筛选 / 折叠不再悄悄吞掉子项 (z 反馈「顶层的 children 全不显示」):
  //    1) 「进行中」「卡住」只决定哪些顶层进列表, 命中顶层的子项整棵保留 (已交代的置灰); 2) 筛选档不跨加载持久化, 冷启动恒为「全部」;
  //    3) 折叠表跨窗口同步 (storage 事件), 写前先重读再只改被点的键 (不整表覆盖别的窗口的折叠); 4) 收起的行只剩三角 (不写「已隐藏 N 个」)。
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const C3 = "w" + "3".padStart(12, "0"), KF2 = "dm:kf2", KF3 = "dm:kf3", KF4 = "dm:kf4", FOLD = "corps.role.listTreeFold";
    globalThis.__extraRooms = [[KF2, C3], [KF3, A], [KF4, B]].map(([id, h]) => roomFact(id, "wecom-dm", [
      { who: who("wizard", h), name: "m", via: "founder", since: 7, ord: 1, host: true },
    ], who("wizard", h), T0 + 2000));
    const card = (key, room, holder, name, title, closed) => ({ key, msg: key, room, holder: who("wizard", holder), holderName: name, title, openedAt: T0, blocker: closed ? "done" : "running", ...(closed ? { closedAt: T0 + 1000, brief: { line: "收到, 已办妥" } } : {}) });
    const node = (c, children = []) => ({ card: c, children, summary: c.blocker, descendants: children.length, closed: 0 });
    globalThis.__tree = [
      node(card("r1", G, A, "alice", "总结一下", false), [node(card("c1", DM, B, "bob", "已办妥的活", true)), node(card("c2", KF2, C3, "carol", "还在做的活", false))]),
      node(card("r3", KF3, A, "alice", "第二棵", false), [node(card("c3", KF4, B, "bob", "第二棵的子活", false))]),
    ];
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const openIn = async () => {
      const pg = await ctx.newPage();
      pg._errs = []; pg.on("pageerror", (e) => pg._errs.push(String(e)));
      await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
      await pg.addStyleTag({ content: css });
      await pg.waitForFunction(() => document.querySelectorAll(".rv-list .ci.kid").length === 3, null, { timeout: 8000 });
      return pg;
    };
    const kids = (pg) => pg.evaluate(() => [...document.querySelectorAll(".rv-list .ci.kid")].map((e) => e.getAttribute("data-room") + ":" + (e.className.match(/st-(run|done|stale)/) || [])[1]));
    const fold = (pg, room) => pg.click('.ci.top[data-room="' + room + '"] .ci-fold');
    const shut = (r) => '.ci.top[data-room="' + r + '"] .ci-fold[data-open="0"]';
    const hint = (pg, room) => pg.evaluate((r) => { const t = document.querySelector('.ci.top[data-room="' + r + '"]'); return t ? t.textContent.includes("已隐藏") : null; }, room);
    const p1 = await openIn();
    // 1) 「进行中」「卡住」: 命中顶层的子项整棵留着, 已交代的子项 (c1) 还在、置灰
    await p1.click('[data-lf="run"]');
    await p1.waitForFunction(() => document.querySelector('[data-lf="run"]').classList.contains("on"), null, { timeout: 4000 });
    assert.deepEqual((await kids(p1)).sort(), [DM + ":done", KF2 + ":run", KF4 + ":run"].sort(), "进行中档子项不被剪: " + JSON.stringify(await kids(p1)));
    await p1.click('[data-lf="all"]');
    await p1.waitForFunction(() => document.querySelector('[data-lf="all"]').classList.contains("on"), null, { timeout: 4000 });
    // 2) 筛选档不进 localStorage; 重载回「全部」
    assert.equal(await p1.evaluate(() => localStorage.getItem("corps.role.listFilter")), null, "筛选档不写 localStorage");
    await p1.evaluate(() => localStorage.setItem("corps.role.listFilter", "run"));   // 老版本留下的值
    await p1.reload({ waitUntil: "load" });
    await p1.addStyleTag({ content: css });   // reload 丢掉贴进去的样式
    await p1.waitForFunction(() => document.querySelectorAll(".rv-list .ci.kid").length === 3, null, { timeout: 8000 });
    assert.equal(await p1.evaluate(() => [document.querySelector(".lf-seg button.on").getAttribute("data-lf"), localStorage.getItem("corps.role.listFilter")].join("|")), "all|", "冷启动恒为「全部」, 老值被抹掉");
    // 4) 收起: 子项不渲染, 三角翻到收起态, 行上不写「已隐藏 N 个」
    assert.equal(await p1.$(shut(G)), null, "展开时三角是展开态");
    await fold(p1, G);
    await p1.waitForFunction(() => document.querySelectorAll(".rv-list .ci.kid").length === 1, null, { timeout: 4000 });
    assert.ok(await p1.$(shut(G)), "收起后三角是收起态");
    assert.equal(await hint(p1, G), false, "收起的行不写「已隐藏 N 个」");
    // 3) 第二个窗口: 同源共享折叠表, 另一窗口的折叠经 storage 事件进来; 写前重读合并, 不整表覆盖
    const p2 = await ctx.newPage();
    p2._errs = []; p2.on("pageerror", (e) => p2._errs.push(String(e)));
    await p2.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await p2.addStyleTag({ content: css });
    await p2.waitForSelector(".rv-list .ci.top", { timeout: 8000 });
    await p2.waitForFunction((sel) => !!document.querySelector(sel), shut(G), { timeout: 8000 });   // 冷启动读到别的窗口的折叠
    await fold(p1, G);   // p1 展开 G
    await p2.waitForFunction((sel) => !document.querySelector(sel), shut(G), { timeout: 4000 });   // storage 事件: p2 同步展开
    await fold(p1, G);   // p1 再折叠
    await p2.waitForFunction((sel) => !!document.querySelector(sel), shut(G), { timeout: 4000 });
    await p1.evaluate((k) => localStorage.setItem(k, JSON.stringify(Object.assign(JSON.parse(localStorage.getItem(k) || "{}"), { "zzz-other-window": 0 }))), FOLD);   // 别的窗口写了一个键 (本窗口内存里没有)
    await fold(p2, KF3);   // p2 折叠第二棵: 只改自己点的键
    const stored = await p2.evaluate((k) => JSON.parse(localStorage.getItem(k) || "{}"), FOLD);
    assert.deepEqual([stored[G], stored[KF3], stored["zzz-other-window"]], [0, 0, 0], "折叠表逐键合并, 不整表覆盖: " + JSON.stringify(stored));
    assert.deepEqual([...p1._errs, ...p2._errs], [], "页面无脚本错误");
    await ctx.close();
    globalThis.__extraRooms = []; globalThis.__tree = undefined;
  }


  // ── 同一个 room 只出现一次: 一条没有 `for` 的根账 (人点名成员的话) 与领主树下挂在同一个 room 的子账, 不再一个是顶层行、一个是成员行。
  //    根整棵嫁接到子账的兄弟位置, 同一处理人的两条账并成一行, 根自己的下游跟着并进来。
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const RL = "dm:dd1", RS = "dm:dd2", RS2 = "dm:dd3";
    globalThis.__extraRooms = [[RL, A], [RS, B], [RS2, A]].map(([id, h], i) => roomFact(id, "wecom-dm", [
      { who: who("wizard", h), name: h === A ? "alice" : "bob", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", h), T0 + 100 + i));
    const c = (key, room, holder, name, title, extra) => ({ key, msg: key, room, holder: who("wizard", holder), holderName: name, title, openedAt: T0, blocker: "running", ...extra });
    const nd = (card, children = []) => ({ card, children, summary: card.blocker, descendants: children.length, closed: 0 });
    globalThis.__tree = [
      nd(c("dd-lord", RL, A, "alice", "领主的对话"), [nd(c("dd-kid", RS, B, "bob", "领主派给 bob 的活", { openedAt: T0 + 1 }))]),
      nd(c("dd-dup", RS, B, "bob", "人点名 bob 的话", { openedAt: T0 + 2 }), [nd(c("dd-sub", RS2, A, "alice", "bob 再派出去的活", { openedAt: T0 + 3 }))]),
    ];
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    pg.on("pageerror", (e) => errs.push(String(e)));
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.addStyleTag({ content: css });
    await pg.waitForSelector('.rv-list .ci.top[data-room="' + RL + '"]', { timeout: 8000 });
    const D = await pg.evaluate(([rl, rs, rs2]) => {
      const q = (sel) => document.querySelector(sel), kids = [...document.querySelectorAll(".ci.kid")].map((e) => [e.getAttribute("data-role"), e.className.match(/\bd(\d)\b/)?.[1] || "", e.querySelector(".nm").textContent]);
      return { dupTop: !!q('.ci.top[data-room="' + rs + '"]'), lordTop: !!q('.ci.top[data-room="' + rl + '"]'), kids, nm: !!q('.ci.top[data-room="' + rl + '"] .ci-nm') };
    }, [RL, RS, RS2]);
    assert.equal(D.dupTop, false, "挂在领主下的 room 不再自成顶层行: " + JSON.stringify(D));
    assert.ok(D.lordTop, "领主的对话仍是顶层");
    assert.equal(D.kids.filter((k) => k[0] === "chat:wrG#worker").length, 1, "bob 在领主下只有一行 (两条账并成一行): " + JSON.stringify(D.kids));
    assert.equal(D.kids.filter((k) => k[0] === "chat:wrG#guide").length, 1, "根自己的下游 (bob 再派给 alice 的活) 跟着并进来, 挂在 bob 行下: " + JSON.stringify(D.kids));
    assert.equal(D.nm, false, "列表项不再画 n/m: " + D.nm);
    if (process.env.CORPS_TEST_SHOT) await pg.screenshot({ path: process.env.CORPS_TEST_SHOT + "/dedup.png", clip: { x: 0, y: 0, width: 460, height: 360 } });
    assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__tree = undefined;
  }

  // ── 同一间 room 里人话多轮各开一条根账 (held by host) + 领主派出去的子账: 同一个 top 的根不再互相嫁接成链 (否则同一 member 重复出现),
  //    按处理人并成一行; 子行整行按内容收窄 (hover / 选中底不占满整行宽, 树线留在底色外)。
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const RT = "chat:wrRT";
    globalThis.__extraRooms = [roomFact(RT, "wecom-group", [
      { who: who("wizard", A), name: "alice", via: "founder", since: 7, ord: 1, host: true },
      { who: who("wizard", B), name: "bob", via: "invite", since: 8, ord: 2, host: false },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 9, ord: 3, host: false },
    ], who("wizard", A))];
    const c = (key, room, holder, name, title, extra) => ({ key, msg: key, room, holder: who("wizard", holder), holderName: name, title, openedAt: T0, blocker: "running", ...extra });
    const nd = (card, children = []) => ({ card, children, summary: card.blocker, descendants: children.length, closed: 0 });
    const rtRoot = (i) => nd(c("rt" + i, RT, A, "alice", "第" + i + "句人话", { kind: "human", openedAt: T0 + i * 2 }),
      [nd(c("rt" + i + "k", RT, B, "bob", "第" + i + "件活", { kind: "task", openedAt: T0 + i * 2 + 1 }))]);
    globalThis.__tree = [rtRoot(1), rtRoot(2), rtRoot(3)];
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    pg.on("pageerror", (e) => errs.push(String(e)));
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.addStyleTag({ content: css });
    await pg.waitForSelector('.rv-list .ci.top[data-room="' + RT + '"]', { timeout: 8000 });
    const D = await pg.evaluate((rt) => {
      const top = document.querySelector('.ci.top[data-room="' + rt + '"]');
      const kids = [...document.querySelectorAll(".ci.kid")];
      const tb = top.getBoundingClientRect();
      const kid = kids[0];
      const kb = kid ? kid.getBoundingClientRect() : null;
      const av = kid && kid.querySelector(".av"), tav = top.querySelector(".av");
      return {
        tops: [...document.querySelectorAll(".ci.top")].filter((e) => e.getAttribute("data-room") === rt).length,
        kids: kids.length, kidMem: kids.map((e) => e.querySelector(".ci-mem").textContent), kidLv: kids.map((e) => e.style.getPropertyValue("--lv")),
        nestedKid: kids.filter((e) => e.querySelector(".ci.kid")).length, nm: !!top.querySelector(".ci-nm"),
        indent: kid && av ? Math.round(av.getBoundingClientRect().left - tav.getBoundingClientRect().left) : -1,
        bgInsetL: kid ? Math.round(kb.left - tb.left) : -1, bgInsetR: kid ? Math.round(tb.right - kb.right) : -1,
      };
    }, RT);
    assert.equal(D.tops, 1, "同一 room 的多条根账合成一条顶层: " + JSON.stringify(D));
    assert.equal(D.kids, 1, "三条同一处理人的子账并成一行, 同一 member 不重复出现: " + JSON.stringify(D));
    assert.equal(D.nestedKid, 0, "不再串成嵌套链: " + JSON.stringify(D));
    assert.deepEqual(D.kidMem, ["bob"], "成员行是派活的那位 (不是 host 自己): " + JSON.stringify(D));
    assert.deepEqual(D.kidLv, ["1"], "成员行缩进一层: " + JSON.stringify(D));
    assert.equal(D.nm, false, "列表项不再画下游账数 x/y: " + JSON.stringify(D));
    assert.ok(D.indent >= 24 && D.indent <= 32, "子行头像仍缩进 24px (树线坐标不变): " + JSON.stringify(D));
    assert.ok(D.bgInsetL >= 24 && Math.abs(D.bgInsetR) <= 1, "子行底色从缩进后的内容起点起 (左缘避开树线), 右缘与父行对齐 (3b15722c: 不再留右侧空), 不占满整行宽: " + JSON.stringify(D));
    assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__tree = undefined;
  }

  // ── 顶层领主头像: 领地名只在词边界 (连字符后 / 空格) 换行, 不在词中间断; 字号随最长不可断片段缩放 (≥ 7px), 不溢出 36×36; 汉字名不留孤字; 底色取自固定色表
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    const NAMES = ["wezard", "lisct-remote", "delegate", "remote", "corps-cli-main", "long-project-xyz", "my project", "AB", "领地", "领地名", "项目目录名", "领地名字很长的项目", "wezard 项目", "Supercalifragilisticexpialidocious"];
    const uidOf = (i) => "LA" + i, roomOf = (i) => "dm:lordav" + i;
    globalThis.__extraNodes = NAMES.map((n, i) => ({ target: "chat:wrAV#" + i, kind: "wizard", uid: uidOf(i), name: "lord" + i, label: "lord" + i, base: "chat:wrAV", tag: String(i), chat: "", cwd: "/w/" + n, busy: false, alive: true, lastTs: T0 + 100 + i, rels: [] }));
    globalThis.__extraRooms = NAMES.map((n, i) => roomFact(roomOf(i), "wecom-dm", [
      { who: who("wizard", uidOf(i)), name: "lord" + i, via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", uidOf(i)), T0 + 100 + i));
    const card = (i) => ({ key: "av" + i, msg: "av" + i, room: roomOf(i), holder: who("wizard", uidOf(i)), holderName: "lord" + i, title: "t" + i, openedAt: T0, blocker: "running" });
    globalThis.__tree = NAMES.map((_, i) => ({ card: card(i), children: [], summary: "running", descendants: 0, closed: 0 }));
    const runAt = async (vp) => {
      const pg = await browser.newPage({ viewport: vp });
      const errs = [];
      pg.on("pageerror", (e) => errs.push(String(e)));
      // 头像排版按页面真字体量: 样式要在 chat.js 首次渲染之前就位 (线上 <link> 先于脚本), 不能像别的用例那样 load 之后再贴
      await pg.addInitScript((c) => { const add = () => { const st = document.createElement("style"); st.textContent = c; document.documentElement.appendChild(st); }; if (document.documentElement) add(); else new MutationObserver((_, o) => { if (document.documentElement) { o.disconnect(); add(); } }).observe(document, { childList: true }); }, css);
      await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
      await pg.waitForSelector(".ci.top .av.lord", { state: "attached", timeout: 8000 });
      if (vp.width <= 760) { await pg.click("button.back"); await pg.waitForSelector(".ci.top .av.lord", { state: "visible", timeout: 8000 }); }   // 窄屏左栏要先点返回
      const rows = await pg.evaluate((rooms) => rooms.map((id) => {
        const av = document.querySelector('.ci.top[data-room="' + id + '"] .av.lord'), box = av.getBoundingClientRect();
        const lns = [...av.querySelectorAll(".ln")];
        // 每行文字的真实排版盒 (Range), 与头像内容框 (去掉 1px padding) 比
        const ext = lns.map((l) => { const r = document.createRange(); r.selectNodeContents(l); const b = r.getBoundingClientRect(); return { l: b.left - box.left - 1, r: box.right - 1 - b.right, b: box.bottom - 1 - b.bottom, t: b.top - box.top - 1 }; });
        return { text: av.textContent, lines: lns.map((l) => l.textContent), fs: parseFloat(getComputedStyle(av).fontSize), size: [av.offsetWidth, av.offsetHeight], lc: av.style.getPropertyValue("--lc"), bg: getComputedStyle(av).backgroundColor, ext, wrap: getComputedStyle(lns[0]).whiteSpace, row: av.closest(".ci").offsetHeight };
      }), NAMES.map((_, i) => roomOf(i)));
      assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
      await pg.close();
      return rows;
    };
    const TERR_COLORS = ["#2f6fde", "#0f8a7e", "#3d8b37", "#b7791f", "#d2552a", "#c23a5a", "#8b4fd1", "#5b6b82"];
    for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const rows = await runAt(vp);
      rows.forEach((r, i) => {
        const nm = NAMES[i], ctx = " [" + vp.width + "px " + nm + "] " + JSON.stringify(r);
        // 窄屏 (M-22): 字号地板 8px, 超长名放不下就截成前几字 + …, 全名仍在行内文字 / title 里 (头像 aria-hidden, 装饰性)
        const cut = vp.width <= 760 && r.text.endsWith("…") && nm.startsWith(r.text.slice(0, -1));
        assert.ok(r.text === nm || cut, "头像展示领地全名 (窄屏超长名允许截断加 …; 空格留在行尾, 只是断点)" + ctx);
        const avPx = vp.width <= 760 ? 42 : 36;   // 窄屏对话行头像加大到 42 (091fdcd0), 桌面 36
        assert.deepEqual(r.size, [avPx, avPx], "头像尺寸 (桌面 36 / 窄屏 42)" + ctx);
        assert.ok(r.fs >= (vp.width <= 760 ? 8 : 6) && r.fs <= 13, "字号 6~13px (宽屏下限 6, 窄屏 42px 头像下限 8)" + ctx);
        assert.equal(r.wrap, "nowrap", "每行自己不再折行" + ctx);
        r.ext.forEach((e) => assert.ok(e.l >= -.6 && e.r >= -.6 && e.t >= -.6 && e.b >= -.6, "每行都落在头像内容框里 (不溢出)" + ctx));
        assert.ok(TERR_COLORS.includes(r.lc) && /^rgb/.test(r.bg), "底色取自固定色表" + ctx);
        // 词内不断: 每个由连字符 / 空格切出的英文片段必须整段在同一行 (最后一个超长单词例外, 它走 7px 硬切的最后手段)
        if (nm.length < 30) nm.split(/(?<=-)|\s+/).filter((t) => /^[\x21-\x7e]+$/.test(t)).forEach((t) => assert.ok(r.lines.some((l) => l.includes(t)), "英文片段「" + t + "」不被拆行" + ctx));
        // 汉字名: 不留单字孤行 (整名 ≥ 2 字时)
        if (/^[\u4e00-\u9fff]+$/.test(nm) && nm.length >= 2) assert.ok(r.lines.every((l) => l.length >= 2), "汉字名不留孤字" + ctx);
      });
      const by = Object.fromEntries(NAMES.map((n, i) => [n, rows[i]]));
      assert.deepEqual(by.wezard.lines, ["wezard"], "wezard 一行, 不断成 weza/rd: " + JSON.stringify(by.wezard));
      assert.deepEqual(by["lisct-remote"].lines, ["lisct-", "remote"], "lisct-remote 只在连字符后换行: " + JSON.stringify(by["lisct-remote"]));
      assert.deepEqual([by.delegate.lines.length, by.remote.lines.length], [1, 1], "delegate / remote 各占一行");
      assert.deepEqual(by["项目目录名"].lines.map((l) => l.length), [3, 2], "5 字汉字名分 3+2");
      assert.deepEqual(by["领地名字很长的项目"].lines.map((l) => l.length).reduce((a, b) => a + b), 9, "汉字名全部展示");
      assert.ok(by.wezard.fs >= by.delegate.fs && by.AB.fs > by.wezard.fs, "字号按最长不可断片段缩放: 短词不小于长词: " + vp.width + JSON.stringify([by.AB, by.wezard.fs, by.delegate.fs]));
      assert.ok(rows.every((r) => r.row === rows[0].row), "行高不被头像撑开");
    }
    globalThis.__extraRooms = []; globalThis.__extraNodes = []; globalThis.__tree = undefined;
  }

  // ── 窄屏 chat detail 标题: 「<名> 的全部聊天记录」恒单行 (放不下就省略号, 不在「记 / 录」之间折行), 右侧操作区位置不动
  {
    const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
    globalThis.__extraNodes = [{ target: "chat:wrG#sam", kind: "wizard", uid: "w" + "7".padStart(12, "0"), name: "SamDavis0", label: "SamDavis0", base: G, tag: "sam", chat: "群G", cwd: "/w/sam", busy: false, alive: true, lastTs: T0 + 200, rels: [] }];
    for (const width of [390, 360, 320]) {
      const pg = await browser.newPage({ viewport: { width, height: 844 } });
      await pg.addInitScript((c) => { const add = () => { const st = document.createElement("style"); st.textContent = c; document.documentElement.appendChild(st); }; if (document.documentElement) add(); else new MutationObserver((_, o) => { if (document.documentElement) { o.disconnect(); add(); } }).observe(document, { childList: true }); }, css);
      await pg.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#sam") + "&room=", { waitUntil: "load" });
      // 先出「名 的全部聊天记录」, 消息流到了才补全 rooms 成「名：群G、…」: 等补全后的标题再量 (别量中间态)。
      await pg.waitForFunction(() => /SamDavis0：/.test((document.querySelector(".chathead .rv-ttl") || {}).textContent || ""), null, { timeout: 8000 });
      const T = await pg.evaluate(() => {
        const t = document.querySelector(".chathead .rv-ttl"), cs = getComputedStyle(t), head = document.querySelector(".chathead"), acts = document.querySelector(".chathead .ch-acts");
        const tr = t.getBoundingClientRect(), ar = acts ? acts.getBoundingClientRect() : null, hr = head.getBoundingClientRect();
        return { text: t.textContent, h: t.offsetHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom), lh: parseFloat(cs.lineHeight), ws: cs.whiteSpace, to: cs.textOverflow, ov: cs.overflow, fs: cs.fontSize, right: tr.right, actsLeft: ar ? ar.left : null, headRight: hr.right, vw: innerWidth, scrollX: document.documentElement.scrollWidth };
      });
      assert.ok(T.text.startsWith("SamDavis0：") && /群G/.test(T.text), "标题 = 成员：自动补全的 rooms: " + JSON.stringify(T));
      assert.ok(T.h <= T.lh + 1, "标题只占一行 (高度 ≤ 行高): " + width + JSON.stringify(T));
      assert.ok(T.ws === "nowrap" && T.to === "ellipsis" && T.ov === "hidden", "放不下时省略号, 不折行: " + JSON.stringify(T));
      assert.ok(T.actsLeft === null || T.right <= T.actsLeft + .5, "标题不压右侧操作区: " + JSON.stringify(T));
      assert.ok(T.scrollX <= T.vw, "页面不横向溢出: " + JSON.stringify(T));
      await pg.close();
    }
    globalThis.__extraNodes = [];
  }

  // ── .me 的「发生地」小标: me-room 里用户的话下方一行小字 (room 名 · 种类), 看得到才可点, 同发生地连续只标一次
  {
    const MR = "chat:wrMeRoom";
    const row = (n, at, src, extra = {}) => ({ id: "mo000001." + n, seq: n, at: T0 + at, room: MR, roomLabel: "me", author: who("human", "U1"), authorName: "张三", ord: 1, speak: "human", kind: "say", text: "第" + n + "句", origin: "inbound", ...(src ? { src, srcClass: src === G ? { kind: "group", kindShort: "群" } : { kind: "thread", kindShort: "帖子" } } : {}), ...extra });
    const GHOST = "topic:T9/c56e49";   // 世界里没有 = 看不到的发生地
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webRooms = [MR];
    globalThis.__roomOnly = { members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: false }, { id: "U1", kind: "human", name: "张三", label: "张三", via: "inbound", ord: 2, since: 2, host: false }],
      msgs: [row(1, 1000, G), row(2, 2000, G),   // 同发生地连续: 第 2 句不再标
        { ...row(3, 3000, ""), id: "mo000001.3", author: who("wizard", A), authorName: "alice", speak: "member", text: "好的", origin: "tool" },   // .me 的回话没有发生地, 不断开「连续」
        row(4, 4000, G),                          // 回话夹在中间, 仍是同一发生地: 不标
        row(5, 5000, GHOST), row(6, 6000, GHOST), // 换到看不到的发生地: 标一次, 不可点
        row(7, 7000, G),                          // 又换回来: 再标
        row(8, 8000, "")] };                      // 没有发生地 (老行): 什么也不画
    const pg = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await pg.addInitScript(() => { localStorage.setItem("corps.role.side", "graph"); });
    await pg.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("human:U1") + "&room=" + encodeURIComponent(MR), { waitUntil: "load" });
    await pg.waitForFunction(() => document.querySelector('#thread-in .rv-msg[data-id="mo000001.8"]'), null, { timeout: 8000 });
    const tags = await pg.evaluate(() => [...document.querySelectorAll("#thread-in .rv-msg[data-id]")].map((m) => {
      const f = m.querySelector(".rv-from");
      return [m.getAttribute("data-id").slice(-1), f ? { text: f.textContent.trim(), go: f.tagName === "BUTTON" && f.getAttribute("data-jump-room"), title: f.getAttribute("title"), underBub: !!f.previousElementSibling && f.previousElementSibling.classList.contains("rv-bub") } : null];
    }));
    const got = Object.fromEntries(tags);
    assert.deepEqual(Object.keys(got).filter((k) => got[k]), ["1", "5", "7"], "只在发生地变化处标 (1 / 5 / 7): " + JSON.stringify(tags));
    assert.equal(got["1"].go, G, "看得到的发生地是可点按钮, 指向那个 room: " + JSON.stringify(got["1"]));
    assert.match(got["1"].text, /群G/, "显示 room 名: " + got["1"].text);
    assert.ok(got["1"].title.includes(G) && /点击跳过去/.test(got["1"].title), "tooltip 带完整 id: " + got["1"].title);
    assert.ok(got["1"].underBub, "小标紧跟在气泡下方");
    assert.ok(!got["5"].go, "看不到的发生地不可点: " + JSON.stringify(got["5"]));
    assert.ok(/帖子/.test(got["5"].text) && !/T9|群G/.test(got["5"].text.replace(/…c56e49/, "")), "看不到的只给种类 + 短代号 (不泄露 room 名): " + got["5"].text);
    assert.ok(got["5"].title.includes(GHOST) && /没有查看权限/.test(got["5"].title), "无权限的 tooltip 说明: " + got["5"].title);
    // 真样式下: 弱化小字 + 过长省略 + 390px 窄屏不溢出
    await pg.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    const st = await pg.evaluate(() => { const f = document.querySelector(".rv-from"), cs = getComputedStyle(f), sp = getComputedStyle(f.querySelector("span")), tx = getComputedStyle(document.querySelector(".rv-tx")); return { fs: parseFloat(cs.fontSize), txfs: parseFloat(tx.fontSize), to: sp.textOverflow, ws: sp.whiteSpace, pin: getComputedStyle(f.querySelector(".rv-pin"), "::before").content }; });
    assert.ok(st.fs < st.txfs && st.to === "ellipsis" && st.ws === "nowrap", "小号弱化 + 省略号: " + JSON.stringify(st));
    assert.ok(/1F4CD|📍/i.test(st.pin) || st.pin.length > 2, "图钉由 CSS 给: " + st.pin);
    // 点可点的 → 跳到那个 room
    await pg.click('#thread-in .rv-msg[data-id="mo000001.1"] .rv-from.go');
    await pg.waitForFunction(() => /群G/.test((document.querySelector(".chathead .rv-ttl") || {}).textContent || ""), null, { timeout: 5000 });
    await pg.close();
    const mp = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await mp.addInitScript((c) => { const add = () => { const st = document.createElement("style"); st.textContent = c; document.documentElement.appendChild(st); }; if (document.documentElement) add(); else document.addEventListener("DOMContentLoaded", add); }, readFileSync(join(root, "src/web/chat.css"), "utf8"));
    await mp.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("human:U1") + "&room=" + encodeURIComponent(MR), { waitUntil: "load" });
    await mp.waitForFunction(() => document.querySelector(".rv-from"), null, { timeout: 8000 });
    const nar = await mp.evaluate(() => ({ sx: document.documentElement.scrollWidth, vw: innerWidth, over: [...document.querySelectorAll(".rv-from")].some((f) => f.getBoundingClientRect().right > innerWidth + 1) }));
    assert.ok(nar.sx <= nar.vw && !nar.over, "窄屏不溢出: " + JSON.stringify(nar));
    await mp.close();
    globalThis.__roomOnly = undefined; globalThis.__webMe = null; globalThis.__webRooms = undefined;
  }

  // ── chat item 点击: 已选中的再点不响应不刷新; 点其他项不白屏 (有缓存即时画, 无缓存压淡旧视图等回包再换) ──
  {
    const enc = encodeURIComponent, TA = "chat:wrG#guide", HMX = "dm:lord2";
    globalThis.__extraRooms = [{ ...roomFact(HMX, "wecom-dm", [
      { who: who("wizard", A), name: "alice", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", A), T0 + 2000), summary: "排查配置同步" }];
    globalThis.__tree = treeOf([G, HMX]);
    const pg = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
    await pg.waitForSelector("#thread-in .rv-msg", { timeout: 5000 });
    await pg.waitForSelector('.ci.top[data-room="' + HMX + '"]', { timeout: 5000 });
    const ttl = () => pg.evaluate(() => (document.querySelector(".chathead .rv-ttl") || {}).textContent || "");
    const ttl0 = await ttl();
    // 1) 点另一个没缓存的 room (慢回包): 旧正文原样留着并压淡 (.switching), 不出现「加载中…」白屏; 回包到了才换。
    globalThis.__delay = 350;
    await pg.evaluate(() => { window.__keep = document.querySelector("#thread-in .rv-msg"); });
    await pg.click('.ci.top[data-room="' + HMX + '"] .nm');
    const rDuring = await pg.evaluate(() => ({ same: document.querySelector("#thread-in .rv-msg") === window.__keep, loading: !!document.querySelector("#thread-in .rv-loading"), dim: document.querySelector("#thread-in").classList.contains("switching") }));
    assert.deepEqual(rDuring, { same: true, loading: false, dim: true }, "点未缓存 room: 旧视图留着压淡, 不清空白屏: " + JSON.stringify(rDuring));
    await pg.waitForFunction(() => !document.querySelector("#thread-in").classList.contains("switching"), null, { timeout: 5000 });
    await pg.waitForFunction((g) => { const e = document.querySelector(".rv-list .ci.on"); return e && e.getAttribute("data-room") !== g; }, G, { timeout: 5000 });
    globalThis.__delay = 0;
    // 2) 回 room G (缓存命中 = 本地数据): 点话题段立即换回, 不等网络也不压淡。
    await pg.click('.ci.top[data-room="' + G + '"] .nm');
    const back = await pg.evaluate(() => ({ ttl: (document.querySelector(".chathead .rv-ttl") || {}).textContent || "", loading: !!document.querySelector("#thread-in .rv-loading"), dim: document.querySelector("#thread-in").classList.contains("switching"), on: [...document.querySelectorAll(".rv-list .ci.on")].map((e) => e.getAttribute("data-room")) }));
    assert.equal(back.ttl, ttl0, "回 room G: 用本地缓存立即画, 不等网络");
    assert.deepEqual([back.loading, back.dim, back.on], [false, false, [G]], "回 room G: 不白屏 / 不压淡 / 高亮 G: " + JSON.stringify(back));
    // 3) 点另一位成员 (没缓存, 慢回包): 同样不白屏, 旧正文留着压淡, 回包到了才换。
    globalThis.__wizDelay = 350;
    await pg.evaluate(() => { window.__keep2 = document.querySelector("#thread-in .rv-msg"); });
    await pg.click('.ci.top[data-room="' + HMX + '"] .ci-mem');
    const wDuring = await pg.evaluate(() => ({ same: document.querySelector("#thread-in .rv-msg") === window.__keep2, loading: !!document.querySelector("#thread-in .rv-loading"), dim: document.querySelector("#thread-in").classList.contains("switching") }));
    assert.deepEqual(wDuring, { same: true, loading: false, dim: true }, "点未缓存成员: 旧视图留着压淡, 不清空白屏: " + JSON.stringify(wDuring));
    await pg.waitForFunction(() => !document.querySelector("#thread-in").classList.contains("switching"), null, { timeout: 5000 });
    await pg.waitForFunction((t0) => ((document.querySelector(".chathead .rv-ttl") || {}).textContent || "") !== t0, ttl0, { timeout: 5000 });
    const ttl1 = await ttl();
    // 4) 回 room G 再点回刚才那位成员 (成员页缓存命中): 立即画出来, 不等网络。
    await pg.click('.ci.top[data-room="' + G + '"] .nm');
    await pg.waitForFunction((t0) => (document.querySelector(".chathead .rv-ttl") || {}).textContent === t0, ttl0, { timeout: 5000 });
    await pg.click('.ci.top[data-room="' + HMX + '"] .ci-mem');
    const cached = await pg.evaluate(() => ({ ttl: (document.querySelector(".chathead .rv-ttl") || {}).textContent || "", loading: !!document.querySelector("#thread-in .rv-loading"), dim: document.querySelector("#thread-in").classList.contains("switching") }));
    assert.equal(cached.ttl, ttl1, "成员页缓存命中: 立即画出来");
    assert.deepEqual([cached.loading, cached.dim], [false, false], "成员页缓存命中: 不白屏");
    // 5) 已选中的行再点: 不响应、不刷新 (正文 DOM 原样, 不压淡)。
    await pg.evaluate(() => { window.__keep3 = document.querySelector("#thread-in .rv-msg"); });
    // 26567649 起: 已选中的行「点同一个目标」才不响应 (选中的是成员页 → 再点成员名; 点话题 = 开它的 room, 是另一个去处)。
    await pg.click('.ci.top[data-room="' + HMX + '"] .ci-mem');
    const rep = await pg.evaluate(() => ({ same: document.querySelector("#thread-in .rv-msg") === window.__keep3, dim: document.querySelector("#thread-in").classList.contains("switching"), loading: !!document.querySelector("#thread-in .rv-loading") }));
    assert.deepEqual(rep, { same: true, dim: false, loading: false }, "已选中的行再点: 不响应不刷新: " + JSON.stringify(rep));
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__tree = undefined; globalThis.__delay = 0; globalThis.__wizDelay = 0;
  }

  // ── 成员 + room 组合 (<member, [room1, room2]>): 成员全量记录为底, 所选 room 高亮 (连续同 room 连成一片); 点高亮背景选中同 room 整组 ──
  {
    const enc = encodeURIComponent, TB = "chat:wrG#worker";
    const clickBg = async (pgx, sel) => pgx.click(sel, { position: { x: 4, y: 4 } });   // 点在块 padding 空白处 (target=高亮块自身)
    const pg = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pg.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=&mrooms=" + enc(G + "," + DM), { waitUntil: "load" });
    await pg.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg.room-hl").length >= 2, null, { timeout: 8000 });
    await pg.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    await pg.waitForTimeout(350);   // 标题底色有 .1s transition, 等过渡结束再量颜色
    const combo = await pg.evaluate(() => {
      const rows = [...document.querySelectorAll("#thread-in .rv-msg.room-hl")];
      return {
        ttl: (document.querySelector(".rv-ttl") || {}).textContent || "",
        sums: document.querySelectorAll(".rv-ttl .rv-ttl-sum").length,
        q: new URL(location.href).searchParams.get("mrooms"),
        tags: [...document.querySelectorAll(".rv-ttl .rv-ttl-sum")].map((e) => ({ cls: e.className, bg: getComputedStyle(e).backgroundColor, rgb: getComputedStyle(e).getPropertyValue("--hl-rgb").trim() })),
        thread: (() => { const el = document.querySelector("#thread"), b = el.getBoundingClientRect(); return { x: b.x, w: el.clientWidth }; })(),
        rows: rows.map((e) => { const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); return { id: e.getAttribute("data-id"), room: e.getAttribute("data-hl-room"), cls: e.className, top: b.top, bottom: b.bottom, x: b.x, w: b.width, radius: cs.borderRadius, bg: cs.backgroundColor, rgb: cs.getPropertyValue("--hl-rgb").trim(), av: (() => { const avc = e.querySelector(".rv-avc"); if (!avc || !avc.querySelector(".av-x")) return null; const vb = avc.getBoundingClientRect(); const me = e.classList.contains("me"); return { me, relX: +(me ? vb.right - (b.right - parseFloat(cs.paddingRight)) : vb.x - (b.x + parseFloat(cs.paddingLeft))).toFixed(2), relTop: +(vb.top - b.top - parseFloat(cs.paddingTop)).toFixed(2) }; })() }; }),
      };
    });
    assert.match(combo.ttl, /bob：.*群G/, "组合标题 = 成员：room(s): " + combo.ttl);
    assert.equal(combo.sums, 2, "两个 room 都列在标题上: " + JSON.stringify(combo));
    assert.equal(combo.q, G + "," + DM, "URL 记住组合 mrooms");
    const gRows = combo.rows.filter((r) => r.room === G), dmRows = combo.rows.filter((r) => r.room === DM);
    assert.ok(gRows.length >= 2 && dmRows.length >= 1, "两个 room 各自高亮: " + JSON.stringify(combo.rows));
    assert.ok(gRows.every((r) => /hl-c0/.test(r.cls)) && dmRows.every((r) => /hl-c1/.test(r.cls)), "不同 room 用不同高亮色: " + JSON.stringify(combo.rows));
    assert.notEqual(gRows[0].bg, dmRows[0].bg, "不同 room 的高亮底色可辨识: " + gRows[0].bg + " vs " + dmRows[0].bg);
    assert.equal(combo.tags.length, 2, "标题里每个 room 一项: " + JSON.stringify(combo.tags));
    const baseBg = (c) => String(c).replace(/,\s*[\d.]+\)$/, ")");
    assert.equal(baseBg(combo.tags[0].bg), baseBg(gRows[0].bg), "标题 room1 与消息高亮同色相 (强度 .08 vs .05): " + JSON.stringify([combo.tags[0].bg, gRows[0].bg]));
    assert.equal(baseBg(combo.tags[1].bg), baseBg(dmRows[0].bg), "标题 room2 与消息高亮同色相 (强度 .08 vs .05): " + JSON.stringify([combo.tags[1].bg, dmRows[0].bg]));
    assert.ok(/room-ttl-hl/.test(combo.tags[0].cls) && /room-ttl-hl/.test(combo.tags[1].cls), "标题 room 带底色 class: " + JSON.stringify(combo.tags));
    const titleLh = await pg.evaluate(() => {
      const q = (sel) => document.querySelector(sel);
      const cs = (sel) => getComputedStyle(q(sel));
      const ttl = q(".chathead .rv-ttl");
      return {
        head: cs(".chathead").lineHeight, ttl: cs(".chathead .rv-ttl").lineHeight,
        mem: cs(".chathead .rv-ttl-mem").lineHeight, sep: cs(".chathead .rv-ttl-sep").lineHeight,
        sum: cs(".chathead .rv-ttl-sum.room-ttl-hl").lineHeight,
        ttlH: ttl.getBoundingClientRect().height, ttlClient: ttl.clientHeight, ttlScroll: ttl.scrollHeight,
      };
    });
    assert.deepEqual([titleLh.head, titleLh.ttl, titleLh.mem, titleLh.sep, titleLh.sum], ["28px", "28px", "28px", "28px", "28px"], "标题行/成员/room span 行高 = 28px: " + JSON.stringify(titleLh));
    assert.ok(titleLh.ttlScroll <= titleLh.ttlClient + 1 && titleLh.ttlH <= 57, "标题增大行高后不被裁切: " + JSON.stringify(titleLh));
    assert.equal(combo.tags[0].rgb, gRows[0].rgb, "标题与消息高亮取同一固定色表 RGB: " + JSON.stringify([combo.tags[0], gRows[0]]));
    assert.equal(combo.tags[1].rgb, dmRows[0].rgb, "第二个 room 同表取色: " + JSON.stringify([combo.tags[1], dmRows[0]]));
    const badW = combo.rows.filter((r) => Math.abs(r.x - combo.thread.x) > 0.5 || Math.abs(r.w - combo.thread.w) > 0.5);
    assert.equal(badW.length, 0, "高亮块贴满 chat detail (thread) 宽度、左右不留空: " + JSON.stringify([combo.thread, badW.slice(0, 2)]));
    assert.ok(combo.rows.every((r) => r.radius === "0px"), "高亮块方角 (border-radius 0): " + JSON.stringify([...new Set(combo.rows.map((r) => r.radius))]));
    assert.ok(combo.rows.every((r) => /0\.05\)$/.test(r.bg)) && combo.tags.every((t) => /0\.14\)$/.test(t.bg)), "消息高亮 alpha .05 / 标题 room 底色 .14: " + JSON.stringify([combo.rows[0] && combo.rows[0].bg, combo.tags[0] && combo.tags[0].bg]));
    const titleHover = await (async () => {
      const tag = await pg.$(".rv-ttl .rv-ttl-sum.room-ttl-hl");
      await tag.hover();
      await pg.waitForTimeout(350);
      return tag.evaluate((e) => getComputedStyle(e).backgroundColor);
    })();
    const hoverA = parseFloat((titleHover.match(/([\d.]+)\)$/) || [])[1] || "0");
    assert.ok(hoverA > 0.24 && hoverA < 0.28, "标题 room hover 底色加深 ~.26: " + titleHover);
    await pg.mouse.move(1, 1);
    const bubStyle = await pg.evaluate(() => {
      const parseA = (cs) => { const m = cs.match(/rgba\([^)]*,\s*([\d.]+)\)/) || cs.match(/\/\s*([\d.]+)\)/); return { cs, a: m ? parseFloat(m[1]) : 1 }; };
      const me = document.querySelector('#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
      const them = document.querySelector('#thread-in .rv-msg.room-hl[data-id="aa000001.1"]');
      const dm = document.querySelector('#thread-in .rv-msg.room-hl[data-id="bb000002.1"]');
      return {
        me: parseA(getComputedStyle(me.querySelector(".rv-bub")).backgroundColor),
        them: parseA(getComputedStyle(them.querySelector(".rv-bub")).backgroundColor),
        meBar: getComputedStyle(me).boxShadow,
        dmBar: getComputedStyle(dm).boxShadow,
      };
    });
    assert.ok(bubStyle.me.a === 1 && bubStyle.them.a === 1, "高亮块内气泡保持不透明原配色: " + JSON.stringify([bubStyle.me, bubStyle.them]));
    assert.equal(bubStyle.me.cs, "rgb(238, 247, 242)", "me 气泡仍是原 --mine-bub: " + bubStyle.me.cs);
    assert.equal(bubStyle.them.cs, "rgb(244, 244, 244)", "them 气泡仍是原 --them: " + bubStyle.them.cs);
    assert.ok(/inset/.test(bubStyle.meBar) && /3px 0px 0px 0px/.test(bubStyle.meBar) && /rgb\(255, 196, 0\)/.test(bubStyle.meBar), "高亮块左侧带 room 色条 (G=#ffc400): " + bubStyle.meBar);
    assert.ok(/rgb\(64, 158, 255\)/.test(bubStyle.dmBar), "不同 room 色条取对应 room 色: " + bubStyle.dmBar);
    const ordered = combo.rows.slice().sort((a, b) => a.top - b.top);
    const ov = ordered.filter((r, i) => i && r.top < ordered[i - 1].bottom - 0.5);
    assert.equal(ov.length, 0, "相邻高亮块不重叠 (颜色不叠加): " + JSON.stringify(ov.slice(0, 2)));
    const gaps = ordered.slice(1).map((r, i) => +(r.top - ordered[i].bottom).toFixed(2)).filter((g) => g > 0.5);
    assert.equal(gaps.length, 0, "相邻连续高亮块之间无缝隙: " + JSON.stringify(gaps.slice(0, 3)));
    const avRows = combo.rows.filter((r) => r.av);
    assert.ok(avRows.length >= 2, "高亮块里取到发送者头像样本: " + JSON.stringify(combo.rows.map((r) => [r.id, !!r.av])));
    assert.ok(avRows.every((r) => Math.abs(r.av.relX) < 0.6 && Math.abs(r.av.relTop - 1) < 0.6), "高亮块内头像对齐内容框 (左右/上下与未高亮同口径): " + JSON.stringify(avRows.map((r) => ({ id: r.id, me: r.av.me, ...r.av }))));
    assert.ok(!/hl-cont-top/.test(gRows[0].cls) && /hl-cont-bot/.test(gRows[0].cls), "连续组首条只衔接下方: " + gRows[0].cls);
    assert.ok(gRows.slice(1, -1).every((r) => /hl-cont-top/.test(r.cls) && /hl-cont-bot/.test(r.cls)), "连续组中段上下都衔接: " + JSON.stringify(gRows.map((r) => r.cls)));
    assert.ok(/hl-cont-top/.test(gRows[gRows.length - 1].cls) && !/hl-cont-bot/.test(gRows[gRows.length - 1].cls), "连续组末条只衔接上方: " + gRows[gRows.length - 1].cls);
    assert.ok(!/hl-cont-top/.test(dmRows[0].cls) && !/hl-cont-bot/.test(dmRows[0].cls), "单独一条的 room 不衔接: " + dmRows[0].cls);
    const viewOf = () => pg.evaluate(([g, dm]) => {
      const rows = [...document.querySelectorAll("#thread-in [data-hl-room]")];
      const tags = [...document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl")];
      const one = (room) => rows.filter((e) => e.getAttribute("data-hl-room") === room).map((e) => ({ cls: e.className, bg: getComputedStyle(e).backgroundColor, disp: getComputedStyle(e).display }));
      return {
        g: one(g), d: one(dm),
        off: document.querySelectorAll("#thread-in > .hl-filter-off").length,
        sel: document.querySelectorAll("#thread-in > .hl-selected").length,
        tags: tags.map((e) => ({ room: e.getAttribute("data-room-go"), cls: e.className, op: getComputedStyle(e).opacity, bg: getComputedStyle(e).backgroundColor })),
      };
    }, [G, DM]);
    // cursor: 背景空白 (块自身) pointer; 气泡/正文 text; 按钮 pointer
    const curStatic = await pg.evaluate(() => {
      const m = document.querySelector('#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
      return { self: getComputedStyle(m).cursor, body: getComputedStyle(m.querySelector(".rv-body")).cursor, hd: getComputedStyle(m.querySelector(".rv-hd")).cursor, bub: getComputedStyle(m.querySelector(".rv-bub")).cursor, tx: getComputedStyle(m.querySelector(".rv-tx")).cursor };
    });
    // .rv-body / .rv-hd 是透明排版容器 (气泡旁的空白), 与块自身同为背景: pointer
    assert.deepEqual(curStatic, { self: "pointer", body: "pointer", hd: "pointer", bub: "text", tx: "text" }, "高亮块背景 (含透明容器) pointer, 块内气泡/正文 text: " + JSON.stringify(curStatic));
    const curPts = await pg.evaluate(() => {
      const m = document.querySelector('#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
      const r = m.getBoundingClientRect(), tx = m.querySelector(".rv-tx").getBoundingClientRect();
      return { bg: { x: r.x + 4, y: r.y + r.height / 2 }, tx: { x: tx.x + tx.width / 2, y: tx.y + tx.height / 2 }, bub: { x: (m.querySelector(".rv-bub").getBoundingClientRect().x + 3), y: (m.querySelector(".rv-bub").getBoundingClientRect().y + 3) } };
    });
    await pg.mouse.move(curPts.bg.x, curPts.bg.y);
    const curBg = await pg.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return { cls: el.className, cursor: getComputedStyle(el).cursor }; }, [curPts.bg.x, curPts.bg.y]);
    assert.ok(/room-hl/.test(curBg.cls) && curBg.cursor === "pointer", "hover 背景空白: element=高亮块自身, cursor=pointer: " + JSON.stringify(curBg));
    await pg.mouse.move(curPts.tx.x, curPts.tx.y);
    const curTx = await pg.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return { tag: el.tagName, cls: el.className, cursor: getComputedStyle(el).cursor }; }, [curPts.tx.x, curPts.tx.y]);
    assert.equal(curTx.cursor, "text", "hover 文本: computed cursor=text: " + JSON.stringify(curTx));
    await pg.mouse.move(curPts.bub.x, curPts.bub.y);
    const curBub = await pg.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return { tag: el.tagName, cls: el.className, cursor: getComputedStyle(el).cursor }; }, [curPts.bub.x, curPts.bub.y]);
    assert.equal(curBub.cursor, "text", "hover 气泡(bubble 边缘): computed cursor=text: " + JSON.stringify(curBub));
    // 子元素拦截 click: 点文字/气泡/块内按钮不触发过滤; 只有点背景空白 (target=高亮块自身) 才触发
    await pg.click('#thread-in .rv-msg.room-hl[data-id="aa000001.4"] .rv-tx');
    assert.equal(await pg.evaluate(() => document.querySelectorAll("#thread-in > .hl-filter-off").length), 0, "点消息文本不触发高亮过滤");
    await pg.click('#thread-in .rv-msg.room-hl[data-id="aa000001.4"] .rv-bub');
    assert.equal(await pg.evaluate(() => document.querySelectorAll("#thread-in > .hl-filter-off").length), 0, "点气泡不触发高亮过滤");
    await pg.evaluate(() => {
      const b = document.createElement("button"); b.id = "probe-hl-btn"; b.textContent = "btn";
      b.onclick = function () { b.dataset.clicked = "1"; };
      document.querySelector('#thread-in .rv-msg.room-hl[data-id="aa000001.4"] .rv-bub').appendChild(b);
    });
    const probeCur = await pg.evaluate(() => getComputedStyle(document.querySelector("#probe-hl-btn")).cursor);
    assert.equal(probeCur, "pointer", "块内按钮 cursor 仍为 pointer: " + probeCur);
    await pg.click("#probe-hl-btn");
    assert.ok(await pg.evaluate(() => document.querySelector("#probe-hl-btn").dataset.clicked === "1" && document.querySelectorAll("#thread-in > .hl-filter-off").length === 0), "点块内按钮不触发高亮过滤, 按钮自身点击生效");
    const gBg0 = gRows[0].bg, dmBg0 = dmRows[0].bg;
    const alphaOf = (c) => { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return 1; const p = m[1].split(","); return p.length === 4 ? parseFloat(p[3]) : 1; };
    const v0 = await viewOf();
    assert.ok(v0.off === 0 && v0.sel === 0 && v0.g.every((x) => x.disp !== "none") && v0.d.every((x) => x.disp !== "none"), "默认全部 room 消息可见, 无过滤: " + JSON.stringify(v0));
    const tagAlpha = (bg) => parseFloat((bg.match(/([\d.]+)\)$/) || [])[1] || "1");
    const v0Bg = Object.fromEntries(v0.tags.map((t) => [t.room, t.bg]));
    assert.ok(v0.tags.every((t) => t.op === "1" && !/room-ttl-(dim|sel)/.test(t.cls) && Math.abs(tagAlpha(t.bg) - 0.14) < 0.01), "默认标题全不透明且底色 alpha .14: " + JSON.stringify(v0.tags));
    // 点 G 高亮区域 → 进入过滤视图: 只显示 G 的消息, DM 隐藏; G 高亮底色在动效里渐隐到透明 (选中区无左侧色条, 768b811d); 只加深 G 标题底色, DM 标题样式不变
    await clickBg(pg, '#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
    const vG0 = await viewOf();
    assert.ok(vG0.d.length && vG0.d.every((x) => x.disp === "none" && /hl-filter-off/.test(x.cls)), "选中 G: DM 消息被过滤隐藏: " + JSON.stringify(vG0.d[0]));
    await pg.waitForTimeout(320);
    const vG = await viewOf();
    assert.ok(vG.g.length && vG.g.every((x) => x.disp !== "none" && /hl-selected/.test(x.cls) && alphaOf(x.bg) === 0), "选中 G: G 消息可见且高亮底色渐隐到透明: " + JSON.stringify(vG.g[0]));
    assert.ok(vG.off >= dmRows.length, "过滤隐藏的是其余消息块 (含 DM): " + JSON.stringify(vG));
    const tG = Object.fromEntries(vG.tags.map((t) => [t.room, t]));
    assert.ok(tG[G].op === "1" && /room-ttl-sel/.test(tG[G].cls) && tagAlpha(tG[G].bg) > tagAlpha(v0Bg[G]) + 0.1, "选中 G: 标题 G 底色加深 (alpha 更大): " + JSON.stringify(vG.tags));
    assert.ok(tG[DM].op === "1" && !/room-ttl-(dim|sel)/.test(tG[DM].cls) && tG[DM].bg === v0Bg[DM], "选中 G: 其他 room 标题底色/opacity 不变: " + JSON.stringify(vG.tags));
    // 再点 G 一次 → 取消选中, 全部恢复 (高亮底色渐显回来)
    await clickBg(pg, '#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
    const vOff = await viewOf();
    assert.ok(vOff.off === 0 && vOff.sel === 0 && vOff.g.every((x) => x.disp !== "none") && vOff.d.every((x) => x.disp !== "none"), "再点取消选中: 全部消息恢复可见: " + JSON.stringify(vOff));
    assert.ok(vOff.tags.every((t) => t.op === "1" && !/room-ttl-(dim|sel)/.test(t.cls) && t.bg === v0Bg[t.room]), "取消选中: 标题全部恢复默认底色/样式: " + JSON.stringify(vOff.tags));
    await pg.waitForTimeout(320);
    const vOffBg = await viewOf();
    assert.ok(vOffBg.g.every((x) => x.bg === gBg0) && vOffBg.d.every((x) => x.bg === dmBg0), "取消选中: 高亮底色渐显恢复原值: " + JSON.stringify([vOffBg.g[0], vOffBg.d[0]]));
    // 多 room 切换: 取消后点 DM → 只显示 DM, 标题 DM 底色加深、G 样式不变; 再点取消恢复
    await clickBg(pg, '#thread-in .rv-msg.room-hl[data-id="bb000002.1"]');
    await pg.waitForTimeout(320);
    const vD = await viewOf();
    assert.ok(vD.d.every((x) => x.disp !== "none" && /hl-selected/.test(x.cls) && alphaOf(x.bg) === 0) && vD.g.every((x) => x.disp === "none" && /hl-filter-off/.test(x.cls)), "切换选中 DM: 只显示 DM 消息, 底色渐隐到透明: " + JSON.stringify(vD));
    const tD = Object.fromEntries(vD.tags.map((t) => [t.room, t]));
    assert.ok(tD[DM].op === "1" && /room-ttl-sel/.test(tD[DM].cls) && tagAlpha(tD[DM].bg) > tagAlpha(v0Bg[DM]) + 0.1 && tD[G].op === "1" && !/room-ttl-(dim|sel)/.test(tD[G].cls) && tD[G].bg === v0Bg[G], "切换选中 DM: 标题 DM 底色加深, G 样式不变: " + JSON.stringify(vD.tags));
    await clickBg(pg, '#thread-in .rv-msg.room-hl[data-id="bb000002.1"]');
    const vRestore = await viewOf();
    assert.ok(vRestore.off === 0 && vRestore.tags.every((t) => t.op === "1" && !/room-ttl-(dim|sel)/.test(t.cls) && t.bg === v0Bg[t.room]), "DM 取消选中后全部恢复: " + JSON.stringify(vRestore));
    // 气泡旁的空白 (点中的是透明排版容器 .rv-body / .rv-hd, 不是块自身) 同样算背景: 进入 / 取消过滤, 光标 pointer
    for (const id of ["aa000001.1", "aa000001.4"]) {
      const pt = await pg.evaluate((id) => {
        const m = document.querySelector('#thread-in .rv-msg.room-hl[data-id="' + id + '"]');
        const bub = m.querySelector(".rv-bub").getBoundingClientRect(), body = m.querySelector(".rv-body").getBoundingClientRect();
        const right = body.right - bub.right > bub.left - body.left;   // 气泡靠哪边, 就点另一边的空白
        const x = right ? (bub.right + body.right) / 2 : (body.left + bub.left) / 2, y = bub.top + bub.height / 2;
        const el = document.elementFromPoint(x, y);
        return { x, y, inRow: m.contains(el) && el !== m, cls: el.className, cursor: getComputedStyle(el).cursor };
      }, id);
      assert.ok(pt.inRow && pt.cursor === "pointer", "气泡旁空白: 点中块内透明容器, cursor=pointer: " + id + " " + JSON.stringify(pt));
      await pg.mouse.click(pt.x, pt.y);
      const on = await viewOf();
      assert.ok(on.off > 0 && on.sel > 0, "点气泡旁空白 = 点高亮背景: 进入过滤: " + id + " " + JSON.stringify({ off: on.off, sel: on.sel }));
      await pg.mouse.click(pt.x, pt.y);
      const off = await viewOf();
      assert.ok(off.off === 0 && off.sel === 0, "再点气泡旁空白: 取消过滤: " + id + " " + JSON.stringify({ off: off.off, sel: off.sel }));
    }
    await pg.close();

    // a1) 空群 (成员还没有任何消息): detail 底部不染色带, 输入区也不预染落点色 —— 上面没有高亮块可接
    globalThis.__wizMsgs = []; globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webRooms = [G];
    const pgE = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pgE.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=&mrooms=" + enc(G), { waitUntil: "load" });
    await pgE.waitForFunction(() => document.querySelector(".wc-form") && !document.querySelector(".wc-form").hidden, null, { timeout: 8000 });
    await pgE.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    await pgE.waitForTimeout(350);
    const empty = await pgE.evaluate(() => {
      const th = document.querySelector("#thread"), wc = document.querySelector("#web-composer"), cs = getComputedStyle(th), ws = getComputedStyle(wc);
      return { blocks: document.querySelectorAll("#thread-in [data-hl-room]").length, tail: th.classList.contains("tail-tint"), thBg: cs.backgroundImage, wcTint: wc.classList.contains("wc-tint"), wcBg: ws.backgroundColor, wcShadow: ws.boxShadow };
    });
    assert.ok(empty.blocks === 0 && !empty.tail && empty.thBg === "none", "空群: detail 底部无色带: " + JSON.stringify(empty));
    assert.ok(!empty.wcTint && empty.wcShadow === "none", "空群: 输入区不预染落点色: " + JSON.stringify(empty));
    await pgE.close();
    globalThis.__wizMsgs = undefined; globalThis.__webMe = undefined; globalThis.__webRooms = undefined;

    // a1b) 分组视图里登录人只能经缺省 web 1:1 写、而它在读侧并进了组里的 G (webMerged): 落点 = 那条 web 1:1, 带 G 的色 ——
    //      输入区跟高亮块同色 (不能因 G 本身不可写就落回通用落点「你和它的对话」不染色)。
    //      再点标题里的 G 进 room 视图: detail 底部不沿用分组视图的色带 (tail-tint)。
    const WEB_B = "web:U1|" + B;
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webRooms = []; globalThis.__webMerged = { [WEB_B]: G };
    const pgM = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pgM.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=&mrooms=" + enc(G + "," + DM), { waitUntil: "load" });
    await pgM.waitForFunction(() => document.querySelector(".wc-form") && !document.querySelector(".wc-form").hidden && document.querySelector("#thread-in .room-hl"), null, { timeout: 8000 });
    await pgM.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    await pgM.waitForTimeout(350);
    const merged = await pgM.evaluate(() => {
      const wc = document.querySelector("#web-composer"), th = document.querySelector("#thread"), d = document.querySelector(".wc-dest");
      return { wcTint: wc.classList.contains("wc-tint"), rgb: wc.style.getPropertyValue("--wc-rgb").trim(), shadow: getComputedStyle(wc).boxShadow, dest: d.hidden ? "" : d.textContent.replace(/\s+/g, " ").trim(), tail: th.classList.contains("tail-tint") };
    });
    assert.ok(merged.wcTint && merged.rgb === "255, 196, 0" && merged.shadow !== "none", "并进 G 的 web 1:1 当落点: 输入区染 G 的色: " + JSON.stringify(merged));
    assert.ok(!/你和它的对话/.test(merged.dest), "落点不回落成通用的「你和它的对话」: " + JSON.stringify(merged));
    assert.ok(merged.tail, "分组视图底部有色带 (下一步的前提): " + JSON.stringify(merged));
    await pgM.click('.rv-ttl .rv-ttl-sum[data-room-go="' + G + '"]');
    await pgM.waitForFunction((g) => new URL(location.href).searchParams.get("room") === g && !new URL(location.href).searchParams.get("mrooms"), G, { timeout: 5000 });
    await pgM.waitForTimeout(350);
    const roomView = await pgM.evaluate(() => { const th = document.querySelector("#thread"); return { tail: th.classList.contains("tail-tint"), bg: getComputedStyle(th).backgroundImage, rgb: th.style.getPropertyValue("--tail-rgb") }; });
    assert.ok(!roomView.tail && roomView.bg === "none" && !roomView.rgb, "进 room 视图: detail 底部不沿用分组视图的色带: " + JSON.stringify(roomView));
    await pgM.close();
    globalThis.__webMe = undefined; globalThis.__webRooms = undefined; globalThis.__webMerged = undefined;

    // a1c) 返回栈恢复整个选择态: 组合 <bob,[G,DM]> 里点进 room / 别的成员, 浏览器后退回来 —— room 子集 (mrooms) 不丢、不回落成「只有 member」,
    //      组合里点高亮块进的过滤选中 (只看 G) 也原样回来。之前返回栈只记 role + room, 组合视图的 room 子集在返回时丢掉。
    {
      const pgB = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      const combo2 = G + "," + DM;
      const state = () => pgB.evaluate(() => ({
        role: new URL(location.href).searchParams.get("role"), room: new URL(location.href).searchParams.get("room"), mrooms: new URL(location.href).searchParams.get("mrooms"),
        tags: [...document.querySelectorAll(".rv-ttl .rv-ttl-sum")].map((e) => e.getAttribute("data-room-go")),
        filtered: document.querySelector("#thread-in").classList.contains("hl-filtered"),
        vis: [...new Set([...document.querySelectorAll("#thread-in [data-hl-room]")].filter((e) => getComputedStyle(e).display !== "none").map((e) => e.getAttribute("data-hl-room")))],
        jb: !!document.querySelector("#tb-jb"),
      }));
      const backToCombo = async (why) => {
        await pgB.goBack();
        await pgB.waitForFunction((tb) => new URL(location.href).searchParams.get("role") === tb && !new URL(location.href).searchParams.get("room") && document.querySelectorAll(".rv-ttl .rv-ttl-sum").length && document.querySelector("#thread-in .room-hl"), TB, { timeout: 5000 });
        await pgB.waitForTimeout(300);
        const st = await state();
        assert.equal(st.mrooms, combo2, why + ": 返回后 URL 仍是组合的 room 子集: " + JSON.stringify(st));
        assert.deepEqual(st.tags, [G, DM], why + ": 返回后标题仍列组合的两个 room (不回落成成员全部 rooms): " + JSON.stringify(st));
        assert.equal(st.jb, false, why + ": 栈退空, 顶栏不再有返回");
        return st;
      };
      await pgB.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=&mrooms=" + enc(combo2), { waitUntil: "load" });
      await pgB.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg.room-hl").length >= 2, null, { timeout: 8000 });
      await pgB.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
      // 1) 标题里点 G 进 room 视图, 再后退
      await pgB.click('.rv-ttl .rv-ttl-sum[data-room-go="' + G + '"]');
      await pgB.waitForFunction((g) => new URL(location.href).searchParams.get("room") === g && document.querySelector("#tb-jb"), G, { timeout: 5000 });
      await backToCombo("组合 → room");
      // 2) 正文里点 alice 的名字换视角 (goRole), 再后退
      await pgB.click('#thread-in .rv-msg[data-id="aa000001.2"] .rv-au');
      await pgB.waitForFunction((tb) => new URL(location.href).searchParams.get("role") !== tb && document.querySelector("#tb-jb"), TB, { timeout: 5000 });
      await backToCombo("组合 → 别的成员");
      // 3) 组合里点 G 的高亮块 = 只看 G (过滤选中); 再进 room、后退: 过滤选中一并回来
      await clickBg(pgB, '#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
      await pgB.waitForFunction(() => document.querySelector("#thread-in").classList.contains("hl-filtered"), null, { timeout: 3000 });
      await pgB.click('.rv-ttl .rv-ttl-sum[data-room-go="' + DM + '"]');
      await pgB.waitForFunction((dm) => new URL(location.href).searchParams.get("room") === dm, DM, { timeout: 5000 });
      const fb = await backToCombo("过滤态 → room");
      assert.ok(fb.filtered && fb.vis.length === 1 && fb.vis[0] === G, "返回后仍只看 G (过滤选中恢复): " + JSON.stringify(fb));
      await pgB.close();
    }

    // a2) 只有 member (URL 不带 mrooms): 自动补全该成员的全部 rooms; 每个 room 标题底色 = 其消息高亮色
    const pgA = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pgA.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=", { waitUntil: "load" });
    await pgA.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg.room-hl").length >= 2, null, { timeout: 8000 });
    await pgA.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    await pgA.waitForTimeout(350);
    const auto = await pgA.evaluate(() => {
      const rows = [...document.querySelectorAll("#thread-in .rv-msg.room-hl")];
      const tags = [...document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl")];
      const byRoom = {};
      rows.forEach((e) => { const k = e.getAttribute("data-hl-room"); (byRoom[k] = byRoom[k] || []).push(e); });
      return {
        q: new URL(location.href).searchParams.get("mrooms"),
        ttl: (document.querySelector(".rv-ttl") || {}).textContent || "",
        tags: tags.map((e) => ({ text: e.textContent.trim(), cls: e.className, bg: getComputedStyle(e).backgroundColor, rgb: getComputedStyle(e).getPropertyValue("--hl-rgb").trim(), room: e.getAttribute("data-room-go") })),
        groups: Object.fromEntries(Object.entries(byRoom).map(([k, els]) => [k, { cls: els[0].className, bg: getComputedStyle(els[0]).backgroundColor, rgb: getComputedStyle(els[0]).getPropertyValue("--hl-rgb").trim(), n: els.length }])),
      };
    });
    assert.ok(auto.q === null || auto.q === "", "只有 member: URL 不写显式 mrooms: " + JSON.stringify(auto.q));
    assert.match(auto.ttl, /bob：.*群G/, "标题列出自动补全的 rooms: " + auto.ttl);
    // 补全的 rooms = 名册里 bob 在场的 room ∪ 他的历史里出现过的 room (memberAllRooms): 除有消息的 G / DM, 还有上面补进夹具的 adhoc:three (bob 是成员但没有一条消息)。
    const ADHOC3 = "adhoc:three";
    assert.deepEqual(auto.tags.map((t) => t.room).sort(), [ADHOC3, DM, G].sort(), "自动补全的每个 room 一个标题项 (G / DM + 在座但无消息的 adhoc:three): " + JSON.stringify(auto.tags));
    assert.ok(auto.tags.every((t) => /room-ttl-hl/.test(t.cls) && /hl-c\d+/.test(t.cls)), "room 标题带底色 class: " + JSON.stringify(auto.tags));
    assert.notEqual(auto.tags[0].bg, auto.tags[1].bg, "不同 room 标题底色不同: " + JSON.stringify(auto.tags.map((t) => t.bg)));
    auto.tags.filter((t) => t.room !== ADHOC3).forEach((t) => {   // adhoc:three 没有消息: 只有标题项, 没有消息高亮组
      const grp = auto.groups[t.room];
      assert.ok(grp && grp.n >= 1, "每个有消息的补全 room 的消息都高亮: " + JSON.stringify([t, auto.groups]));
      assert.equal(String(t.bg).replace(/,\s*[\d.]+\)$/, ")"), String(grp.bg).replace(/,\s*[\d.]+\)$/, ")"), "room 标题与消息高亮同色相 (强度 .08 vs .05): " + JSON.stringify([t, grp]));
    });
    assert.notEqual(auto.groups[G].bg, auto.groups[DM].bg, "G / DM 消息高亮色不同: " + JSON.stringify(auto.groups));
    // 自动补全多 room 时点击同样进过滤视图
    await clickBg(pgA, '#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
    const autoPick = await pgA.evaluate(() => {
      const rows = [...document.querySelectorAll("#thread-in .room-hl")];
      const tags = [...document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl")];
      return {
        vis: rows.filter((e) => getComputedStyle(e).display !== "none").map((e) => e.getAttribute("data-hl-room")),
        off: document.querySelectorAll("#thread-in > .hl-filter-off").length,
        tags: tags.map((e) => ({ room: e.getAttribute("data-room-go"), cls: e.className, op: getComputedStyle(e).opacity, bg: getComputedStyle(e).backgroundColor })),
      };
    });
    assert.ok(autoPick.vis.length > 0 && autoPick.vis.every((r) => r === G) && autoPick.off > 0, "自动补全多 room 点击 G: 只显示 G 消息: " + JSON.stringify(autoPick));
    const apTag = Object.fromEntries(autoPick.tags.map((t) => [t.room, t]));
    assert.ok(autoPick.tags.length === 3 && autoPick.tags.every((t) => t.op === "1" && !/room-ttl-dim/.test(t.cls)), "自动补全多 room 点击 G: 标题全部不透明、无 dim: " + JSON.stringify(autoPick.tags));
    assert.ok(/room-ttl-sel/.test(apTag[G].cls) && tagAlpha(apTag[G].bg) > 0.14 + 0.1 && !/room-ttl-(dim|sel)/.test(apTag[DM].cls) && Math.abs(tagAlpha(apTag[DM].bg) - 0.14) < 0.01, "自动补全多 room 点击 G: 只加深 G 底色, 其他 room 底色不变: " + JSON.stringify(autoPick.tags));
    await clickBg(pgA, '#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
    assert.equal(await pgA.evaluate(() => document.querySelectorAll("#thread-in > .hl-filter-off").length), 0, "再点取消, 过滤恢复");
    await pgA.close();

    // a3) 显式单 room (chat item 入口的形态): 成员记录跨多 room 时只高亮所选 room, 满宽方角
    const pgS = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pgS.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=&mrooms=" + enc(G), { waitUntil: "load" });
    await pgS.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg.room-hl").length >= 2, null, { timeout: 8000 });
    await pgS.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    await pgS.waitForTimeout(350);
    const one = await pgS.evaluate(([g, dm]) => {
      const rows = [...document.querySelectorAll("#thread-in .room-hl")];
      const th = document.querySelector("#thread"), tb = th.getBoundingClientRect();
      return {
        rooms: [...new Set(rows.map((e) => e.getAttribute("data-hl-room")))],
        radii: [...new Set(rows.map((e) => getComputedStyle(e).borderRadius))],
        badW: rows.filter((e) => { const b = e.getBoundingClientRect(); return Math.abs(b.x - tb.x) > 0.5 || Math.abs(b.width - th.clientWidth) > 0.5; }).length,
        ttlHl: document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length,
        tags: document.querySelectorAll(".rv-ttl .rv-ttl-sum").length,
        ttl: (document.querySelector(".rv-ttl") || {}).textContent || "",
        avatars: [...document.querySelectorAll("#thread-in .rv-msg")].map((e) => {
          const avc = e.querySelector(".rv-avc"); if (!avc || !avc.querySelector(".av-x")) return null;
          const b = e.getBoundingClientRect(), vb = avc.getBoundingClientRect(), cs = getComputedStyle(e), me = e.classList.contains("me");
          return { hl: e.classList.contains("room-hl"), relX: +(me ? vb.right - (b.right - parseFloat(cs.paddingRight)) : vb.x - (b.x + parseFloat(cs.paddingLeft))).toFixed(2), relTop: +(vb.top - b.top - parseFloat(cs.paddingTop)).toFixed(2) };
        }).filter(Boolean),
      };
    }, [G, DM]);
    assert.deepEqual(one.rooms, [G], "显式单 room 只高亮所选 room: " + JSON.stringify(one));
    assert.equal(one.badW, 0, "单 room 高亮同样贴满 thread 宽: " + JSON.stringify(one));
    assert.deepEqual(one.radii, ["0px"], "单 room 高亮方角: " + JSON.stringify(one));
    assert.equal(one.ttlHl, 1, "标题该 room 带底色: " + JSON.stringify(one));
    assert.equal(one.tags, 1, "标题只列所选 room: " + JSON.stringify(one));
    const oneHlAv = one.avatars.filter((a) => a.hl), onePlainAv = one.avatars.filter((a) => !a.hl);
    assert.ok(oneHlAv.length && onePlainAv.length, "同时取到高亮与未高亮消息的头像: " + JSON.stringify(one.avatars));
    assert.ok(one.avatars.every((a) => Math.abs(a.relX) < 0.6 && Math.abs(a.relTop - 1) < 0.6), "高亮/未高亮头像对齐一致 (同一内容框偏移): " + JSON.stringify(one.avatars));
    // 只高亮单 room 时点击也进入过滤视图: 只展示该 room 消息, 其他内容隐藏; 再点恢复
    await clickBg(pgS, '#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
    const onePick = await pgS.evaluate(([g, dm]) => {
      const inner = document.querySelector("#thread-in");
      const msgs = [...inner.querySelectorAll(".rv-msg")];
      const vis = msgs.filter((e) => getComputedStyle(e).display !== "none");
      const tag = (document.querySelector(".rv-ttl .rv-ttl-sum.room-ttl-hl") || {});
      return {
        off: inner.querySelectorAll(":scope > .hl-filter-off").length,
        sel: inner.querySelectorAll(":scope > .hl-selected").length,
        visRooms: [...new Set(vis.map((e) => e.getAttribute("data-hl-room")))],
        visN: vis.length, total: msgs.length,
        dmVisible: msgs.filter((e) => e.getAttribute("data-hl-room") === dm && getComputedStyle(e).display !== "none").length,
        tagCls: tag.className || "", tagOp: tag.nodeType ? getComputedStyle(tag).opacity : "", tagBg: tag.nodeType ? getComputedStyle(tag).backgroundColor : "",
      };
    }, [G, DM]);
    assert.ok(onePick.off > 0 && onePick.sel > 0 && onePick.visRooms.length === 1 && onePick.visRooms[0] === G && onePick.dmVisible === 0 && onePick.visN < onePick.total, "单 room 高亮点击也过滤: 只展示所选 room, 其他隐藏: " + JSON.stringify(onePick));
    assert.ok(/room-ttl-sel/.test(onePick.tagCls) && onePick.tagOp === "1" && tagAlpha(onePick.tagBg) > 0.14 + 0.1, "单 room 过滤时标题该 room 保持选中态且底色加深: " + JSON.stringify(onePick));
    await clickBg(pgS, '#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
    const oneRestore = await pgS.evaluate(() => ({
      off: document.querySelectorAll("#thread-in > .hl-filter-off").length,
      sel: document.querySelectorAll("#thread-in > .hl-selected").length,
      vis: [...document.querySelectorAll("#thread-in .rv-msg")].filter((e) => getComputedStyle(e).display !== "none").length,
      total: document.querySelectorAll("#thread-in .rv-msg").length,
      tagSel: document.querySelectorAll(".rv-ttl .room-ttl-sel").length,
    }));
    assert.ok(oneRestore.off === 0 && oneRestore.sel === 0 && oneRestore.vis === oneRestore.total && oneRestore.tagSel === 0, "再点取消单 room 过滤: 全部恢复: " + JSON.stringify(oneRestore));
    await pgS.close();

    // a4) 成员记录本身只有单个 room → 不高亮, 标题也不上底色
    globalThis.__extraNodes = [{ target: "chat:wrG#sam", kind: "wizard", uid: "w" + "7".padStart(12, "0"), name: "SamDavis0", label: "SamDavis0", base: G, tag: "sam", chat: "群G", cwd: "/w/sam", busy: false, alive: true, lastTs: T0 + 200, rels: [] }];
    globalThis.__wizMsgs = msgs.filter((m) => m.room === G);
    const pgO = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pgO.goto(base + "/role?id=t-ticket&role=" + enc("chat:wrG#sam") + "&room=", { waitUntil: "load" });
    await pgO.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length >= 2, null, { timeout: 8000 });
    const oneRoom = await pgO.evaluate(() => ({
      hl: document.querySelectorAll("#thread-in .room-hl").length,
      ttlHl: document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length,
      tags: document.querySelectorAll(".rv-ttl .rv-ttl-sum").length,
      ttl: (document.querySelector(".rv-ttl") || {}).textContent || "",
    }));
    assert.equal(oneRoom.hl, 0, "成员记录只有一个 room 时不高亮: " + JSON.stringify(oneRoom));
    assert.equal(oneRoom.ttlHl, 0, "单 room 成员标题不上高亮底色: " + JSON.stringify(oneRoom));
    assert.ok(oneRoom.tags >= 1, "标题仍列出该 room: " + JSON.stringify(oneRoom));
    await pgO.close();
    globalThis.__wizMsgs = undefined; globalThis.__extraNodes = [];

    // b) chat item 两种入口: 点行其余 = <member,[room]> 组合; 点成员元素 (.ci-mem) = 只选 member 本身 (自动补全全部 rooms)
    const pg2 = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    globalThis.__tree = treeOf([G, DM]);
    await pg2.goto(base + "/role?id=t-ticket&role=" + enc("chat:wrG#guide") + "&room=" + enc(G), { waitUntil: "load" });
    await pg2.waitForSelector('.rv-list .ci.top[data-room="' + G + '"]', { timeout: 5000 });
    await pg2.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    // chat item 成员元素 hover: 背景变色 (与话题段同 token --hot / 选中态 #ffd3a6), 手型, 圆角 5px
    const hoverChecks = [];
    for (const mem of (await pg2.$$('.rv-list .ci .ci-mem[data-pick="member"]')).slice(0, 2)) {
      const on = await mem.evaluate((e) => e.closest(".ci").classList.contains("on"));
      const before = await mem.evaluate((e) => ({ bg: getComputedStyle(e).backgroundColor, cur: getComputedStyle(e).cursor, radius: getComputedStyle(e).borderRadius }));
      await mem.hover();
      await pg2.waitForTimeout(350);
      const after = await mem.evaluate((e) => getComputedStyle(e).backgroundColor);
      hoverChecks.push({ on, before, after });
    }
    assert.ok(hoverChecks.length >= 2, "取到 chat item 成员元素样本: " + JSON.stringify(hoverChecks));
    for (const h of hoverChecks) {
      assert.equal(h.before.cur, "pointer", "成员元素 hover 手型 cursor=pointer: " + JSON.stringify(h));
      assert.equal(h.before.radius, "5px", "成员元素圆角 5px: " + JSON.stringify(h));
      assert.notEqual(h.after, h.before.bg, "hover 成员元素背景变化: " + JSON.stringify(h));
      assert.equal(h.after, h.on ? "rgb(255, 211, 166)" : "rgb(255, 224, 194)", "hover 底色与现有可点控件一致 (--hot/选中 #ffd3a6): " + JSON.stringify(h));
    }
    await pg2.mouse.move(1, 1);
    // 整行 (点非成员名/非话题段) → 带该 item 的 room 选项 <member,[room]>
    await pg2.click('.rv-list .ci.top[data-room="' + G + '"] .av');
    await pg2.waitForFunction(() => /：.*群G/.test((document.querySelector(".rv-ttl") || {}).textContent || ""), null, { timeout: 5000 });
    await pg2.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg.room-hl").length >= 2, null, { timeout: 5000 });
    const fromItem = await pg2.evaluate(([g, dm]) => ({
      q: new URL(location.href).searchParams.get("mrooms"),
      ttl: (document.querySelector(".rv-ttl") || {}).textContent || "",
      tags: document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length,
      tagRooms: [...document.querySelectorAll(".rv-ttl .rv-ttl-sum")].map((e) => e.textContent.trim()),
      rooms: [...new Set([...document.querySelectorAll("#thread-in .rv-msg.room-hl")].map((e) => e.getAttribute("data-hl-room")))],
      dmHl: document.querySelectorAll('#thread-in .room-hl[data-hl-room="' + dm + '"]').length,
      edit: !!document.querySelector("#rv-ttl-edit"),
    }), [G, DM]);
    assert.equal(fromItem.q, G, "点整行: 带该 item 的 room 选项, mrooms=该 room: " + JSON.stringify(fromItem));
    assert.equal(fromItem.edit, true, "组合视图 <member,[room]> 标题保留改名按钮 #rv-ttl-edit: " + JSON.stringify(fromItem));
    assert.match(fromItem.ttl, /alice：.*群G/, "标题 = 成员：该 room: " + fromItem.ttl);
    assert.deepEqual(fromItem.rooms, [G], "点整行: 只高亮该 room, 不补全全部 rooms: " + JSON.stringify(fromItem));
    assert.equal(fromItem.dmHl, 0, "其他 room 的消息不高亮: " + JSON.stringify(fromItem));
    assert.equal(fromItem.tags, 1, "标题只列该 room 且带底色: " + JSON.stringify(fromItem));
    // 点 chat item 里的成员元素 → 只选中 member 本身: 自动补全全部 rooms, 不触发整行跳转
    await pg2.click('.rv-list .ci.top[data-room="' + G + '"] .ci-mem');
    await pg2.waitForFunction(() => document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length >= 2 && document.querySelectorAll("#thread-in .room-hl").length >= 2, null, { timeout: 5000 });
    const memOnly = await pg2.evaluate(([g, dm]) => ({
      q: new URL(location.href).searchParams.get("mrooms"),
      room: new URL(location.href).searchParams.get("room"),
      role: new URL(location.href).searchParams.get("role"),
      tags: document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length,
      rooms: [...new Set([...document.querySelectorAll("#thread-in .room-hl")].map((e) => e.getAttribute("data-hl-room")))],
      ttl: (document.querySelector(".rv-ttl") || {}).textContent || "",
      edit: !!document.querySelector("#rv-ttl-edit"),
    }), [G, DM]);
    assert.ok(memOnly.q === null || memOnly.q === "", "点成员元素: 不带 room 子集 (mrooms 清空), 未触发整行跳转: " + JSON.stringify(memOnly));
    assert.equal(memOnly.edit, false, "成员视图 (自动补全全部 rooms) 维持原样, 不出改名按钮: " + JSON.stringify(memOnly));
    assert.equal(memOnly.room, "", "点成员元素: 仍只选 member, 不选中 room: " + JSON.stringify(memOnly));
    assert.ok(memOnly.rooms.includes(G) && memOnly.rooms.includes(DM), "点成员元素: 自动补全全部 rooms 并各自高亮: " + JSON.stringify(memOnly));
    assert.equal(memOnly.tags, memberRoomCount(A), "点成员元素: 标题列出全部 rooms: " + JSON.stringify(memOnly));
    // 标题里的成员同样可点: 从 <member,[room]> 组合进入过滤态, 点标题成员应回到只有 member (全部 rooms, 清过滤)
    await pg2.goto(base + "/role?id=t-ticket&role=" + enc("chat:wrG#guide") + "&room=&mrooms=" + enc(G), { waitUntil: "load" });
    await pg2.waitForFunction(() => document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length === 1 && document.querySelectorAll("#thread-in .rv-msg.room-hl").length >= 2, null, { timeout: 5000 });
    await pg2.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    await clickBg(pg2, '#thread-in .rv-msg.room-hl[data-id="aa000001.4"]');
    await pg2.waitForFunction(() => document.querySelectorAll("#thread-in > .hl-filter-off").length > 0, null, { timeout: 5000 });
    const beforeTitleClick = await pg2.evaluate(() => ({ m: new URL(location.href).searchParams.get("mrooms"), off: document.querySelectorAll("#thread-in > .hl-filter-off").length, tags: document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length }));
    await pg2.click(".rv-ttl .rv-ttl-mem");
    await pg2.waitForFunction(() => document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length >= 2 && document.querySelectorAll("#thread-in > .hl-filter-off").length === 0, null, { timeout: 5000 });
    const titleClick = await pg2.evaluate(([g, dm]) => ({
      m: new URL(location.href).searchParams.get("mrooms"),
      off: document.querySelectorAll("#thread-in > .hl-filter-off").length,
      rooms: [...new Set([...document.querySelectorAll("#thread-in .room-hl")].map((e) => e.getAttribute("data-hl-room")))],
      tags: document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length,
      sel: document.querySelectorAll("#thread-in > .hl-selected").length,
    }), [G, DM]);
    assert.ok(beforeTitleClick.m === G && beforeTitleClick.off > 0 && beforeTitleClick.tags === 1, "标题点击前: <member,[room]> + 过滤态: " + JSON.stringify(beforeTitleClick));
    assert.ok((titleClick.m === null || titleClick.m === "") && titleClick.off === 0 && titleClick.sel === 0, "点标题成员: 清掉 room 子集与过滤: " + JSON.stringify(titleClick));
    assert.ok(titleClick.rooms.includes(G) && titleClick.rooms.includes(DM) && titleClick.tags === memberRoomCount(A), "点标题成员: 只选 member 本身, 自动补全全部 rooms: " + JSON.stringify(titleClick));
    await pg2.close();
    globalThis.__tree = undefined;

    // b2) 三项新调整: 整行组合的 room 名 = chat item 展示名; 三种入口各自免重复点击 / 互不干扰; 单聊首条消息名优先于 A↔B
    {
      const enc = encodeURIComponent, TA = "chat:wrG#guide", TB = "chat:wrG#worker";
      // 1) 整行组合打开的 room 名 = chat item 展示的 name (子项标题与 roomNameOf 不同)
      globalThis.__tree = [{ card: { key: "nt-root", msg: "nt-root", room: G, holder: who("wizard", A), holderName: "alice", title: "根对话", openedAt: T0, blocker: "running" },
        children: [{ card: { key: "nt-kid", msg: "nt-kid", room: DM, holder: who("wizard", B), holderName: "bob", title: "子件原话开头", openedAt: T0 + 1, blocker: "running" }, children: [], summary: "running", descendants: 0, closed: 0 }],
        summary: "running", descendants: 1, closed: 0 }];
      globalThis.__extraRooms = [];
      const pg1 = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      await pg1.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
      await pg1.waitForSelector('.rv-list .ci.kid[data-room="' + DM + '"]', { timeout: 5000 });
      const kidNm = await pg1.evaluate((dm) => ((document.querySelector('.rv-list .ci.kid[data-room="' + dm + '"] .nm') || {}).textContent || "").trim(), DM);
      await pg1.click('.rv-list .ci.kid[data-room="' + DM + '"] .av');
      await pg1.waitForFunction(() => /bob：.*子件原话开头/.test((document.querySelector(".rv-ttl") || {}).textContent || ""), null, { timeout: 5000 });
      const comboNt = await pg1.evaluate(() => (document.querySelector(".rv-ttl") || {}).textContent || "");
      assert.equal(kidNm, "子件原话开头", "子件 chat item 展示 duty 标题: " + kidNm);
      assert.match(comboNt, /bob：子件原话开头/, "整行组合打开的 room name = chat item 展示的 name: " + comboNt);
      assert.ok(!comboNt.includes("私聊一句") && !comboNt.includes("↔"), "组合标题不用另一个来源的 room 名: " + comboNt);
      await pg1.close();

      // 2) 三种点击入口各自免重复点击、互不干扰; 3) 单聊默认显示首条消息 (不起名时)
      globalThis.__tree = treeOf([G, DM]);
      const pg2b = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      await pg2b.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
      await pg2b.waitForSelector('.rv-list .ci.top[data-room="' + G + '"]', { timeout: 5000 });
      await pg2b.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length >= 2, null, { timeout: 5000 });
      const dmTopNm = await pg2b.evaluate((dm) => ((document.querySelector('.rv-list .ci.top[data-room="' + dm + '"] .nm') || {}).textContent || "").trim(), DM);
      assert.equal(dmTopNm, "私聊一句", "单聊 chat item 默认显示首条发出的消息: " + dmTopNm);
      const snap = () => pg2b.evaluate(() => ({
        q: new URL(location.href).searchParams.toString(),
        hist: history.length,
        ttl: (document.querySelector(".rv-ttl") || {}).textContent || "",
        ciKeep: !!window.__ciKeep && window.__ciKeep.isConnected,
        msgKeep: !window.__msgKeep || window.__msgKeep.isConnected,
      }));
      const mark = async () => {
        await pg2b.waitForTimeout(350);   // 等首屏缓存后的服务端回包稳定, 不把正常回包当成点击重画
        return pg2b.evaluate(() => {
          window.__ciKeep = document.querySelector(".rv-list .ci.top") || document.querySelector(".rv-list .ci");
          window.__msgKeep = document.querySelector("#thread-in .rv-msg");
        });
      };
      // 启动即 member-only (alice): 再点成员元素 = 同一目标 → 不触发 / 不重绘
      await mark();
      const m0 = await snap();
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .ci-mem');
      await pg2b.waitForTimeout(150);
      const m1 = await snap();
      assert.equal(m1.q, m0.q, "重复点成员入口: URL 不变");
      assert.equal(m1.hist, m0.hist, "重复点成员入口: 不压历史");
      assert.ok(m1.ciKeep && m1.msgKeep, "重复点成员入口: 不重画列表 / 视图: " + JSON.stringify(m1));
      // 点 room 入口 → 打开 room; 再点同一 room = 不触发
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .nm');
      await pg2b.waitForFunction((g) => new URLSearchParams(location.href).get("room") === g && /群G/.test((document.querySelector(".rv-ttl") || {}).textContent || ""), G, { timeout: 5000 });
      await pg2b.waitForFunction(() => !!document.querySelector('#thread-in .rv-msg[data-id="aa000001.4"]'), null, { timeout: 5000 });
      await mark();
      const r0 = await snap();
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .nm');
      await pg2b.waitForTimeout(150);
      const r1 = await snap();
      assert.equal(r1.q, r0.q, "重复点 room 入口: URL 不变");
      assert.equal(r1.hist, r0.hist, "重复点 room 入口: 不压历史");
      assert.ok(r1.ciKeep && r1.msgKeep, "重复点 room 入口: 不重画: " + JSON.stringify(r1));
      // room 视图点成员 → member-only; 再点成员 no-op; 再点整行 → 从 member-only 切到组合 (互不干扰)
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .ci-mem');
      await pg2b.waitForFunction((g) => !new URLSearchParams(location.href).get("room") && /alice：.*群G.*私聊一句/.test((document.querySelector(".rv-ttl") || {}).textContent || ""), G, { timeout: 5000 });
      await pg2b.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length >= 2, null, { timeout: 5000 });
      const memTtl = await pg2b.evaluate(() => (document.querySelector(".rv-ttl") || {}).textContent || "");
      assert.match(memTtl, /私聊一句/, "成员视图里单聊显示首条消息名, 不是 alice ↔ bob: " + memTtl);
      await mark();
      const mm0 = await snap();
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .ci-mem');
      await pg2b.waitForTimeout(150);
      const mm1 = await snap();
      assert.equal(mm1.hist, mm0.hist, "重复点成员: 不压历史");
      assert.ok(mm1.ciKeep && mm1.msgKeep, "重复点成员: 不重画: " + JSON.stringify(mm1));
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .av');
      await pg2b.waitForFunction((g) => new URLSearchParams(location.href).get("mrooms") === g && /alice：群G/.test((document.querySelector(".rv-ttl") || {}).textContent || ""), G, { timeout: 5000 });
      await pg2b.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg.room-hl").length >= 2, null, { timeout: 5000 });
      const comboFromMember = await snap();
      assert.ok(comboFromMember.q.includes("mrooms=" + enc(G)), "从 member-only 点整行 → 组合 (不被误判为已选): " + comboFromMember.q);
      await mark();
      const c0 = await snap();
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .av');
      await pg2b.waitForTimeout(150);
      const c1 = await snap();
      assert.equal(c1.hist, c0.hist, "重复点整行组合: 不压历史");
      assert.ok(c1.ciKeep && c1.msgKeep, "重复点整行组合: 不重画: " + JSON.stringify(c1));
      // 组合 → 点 room → 点整行 (从 room 切回组合)
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .nm');
      await pg2b.waitForFunction((g) => new URLSearchParams(location.href).get("room") === g, G, { timeout: 5000 });
      await pg2b.click('.rv-list .ci.top[data-room="' + G + '"] .av');
      await pg2b.waitForFunction((g) => new URLSearchParams(location.href).get("mrooms") === g, G, { timeout: 5000 });
      await pg2b.close();

      // 3b) 设置过 room name 的单聊优先用设置名, 不用首条消息
      const DMR = "dm:renamed";
      globalThis.__extraRooms = [{ ...roomFact(DMR, "dm", [
        { who: who("wizard", A), name: "alice", via: "founder", since: 7, ord: 1, host: true },
        { who: who("wizard", B), name: "bob", via: "invite", since: 8, ord: 2, host: false },
      ], who("wizard", A)), title: "我起的单聊名", firstAsk: "首条消息不该显示" }];
      globalThis.__tree = treeOf([DMR]);
      const pg3b = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      await pg3b.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
      await pg3b.waitForSelector('.rv-list .ci.top[data-room="' + DMR + '"]', { timeout: 5000 });
      const renamedNm = await pg3b.evaluate((dm) => ((document.querySelector('.rv-list .ci.top[data-room="' + dm + '"] .nm') || {}).textContent || "").trim(), DMR);
      assert.equal(renamedNm, "我起的单聊名", "单聊设置过 room name → 用设置名: " + renamedNm);
      await pg3b.close();
      globalThis.__extraRooms = []; globalThis.__tree = undefined;
    }

    // c) stream 时间轴路径: in / 过程块 / out 气泡都带 data-hl-room, 连续同 room 相连
    const saidMsg = { ...msgs[4], id: "st-said.1", room: DM, roomLabel: "DM" };
    const smFor = (m) => ({ ...m, roomLabel: m.room === G ? "群G" : "DM" });
    globalThis.__wizStream = [
      { id: "st-in.1", kind: "in", ts: T0 + 1000, from: "chat:wrG#guide", fromName: "alice", fromLabel: "alice", room: G, roomLabel: "群G", text: "群里第一句" },
      { id: "st-proc.1", kind: "out", ts: T0 + 2000, from: TB, fromName: "bob", fromLabel: "bob", room: G, roomLabel: "群G", html: "<div class=\"px-step\">step</div>", proc: true, turn: "st-t1", dg: "读 1", era: true },
      { id: "st-said.1", kind: "out", ts: T0 + 3000, from: TB, fromName: "bob", fromLabel: "bob", room: DM, roomLabel: "DM", era: true, said: [smFor(saidMsg)] },
    ];
    const pg3 = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pg3.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=&mrooms=" + enc(G + "," + DM), { waitUntil: "load" });
    await pg3.waitForFunction(() => document.querySelectorAll("#thread-in .room-hl").length >= 3, null, { timeout: 8000 });
    const strm = await pg3.evaluate(() => [...document.querySelectorAll("#thread-in > .room-hl")].map((e) => ({
      tag: e.tagName, cls: e.className, room: e.getAttribute("data-hl-room"),
    })));
    assert.equal(strm.length, 3, "stream 三块都高亮: " + JSON.stringify(strm));
    assert.ok(/rv-msg/.test(strm[0].cls) && /rv-tproc/.test(strm[1].cls) && /rv-msg/.test(strm[2].cls), "in / 过程块 / 气泡都标上: " + JSON.stringify(strm));
    assert.ok(/hl-c0/.test(strm[0].cls) && /hl-c0/.test(strm[1].cls) && /hl-c1/.test(strm[2].cls), "按 room 上色: " + JSON.stringify(strm));
    assert.ok(/hl-cont-bot/.test(strm[0].cls) && /hl-cont-top/.test(strm[1].cls), "连续同 room 的 in 与过程块相连: " + JSON.stringify(strm));
    await pg3.evaluate(() => document.querySelector("#thread-in .rv-tproc-bar").click());
    assert.equal(await pg3.evaluate(() => document.querySelectorAll("#thread-in > .hl-filter-off").length), 0, "点过程块内容不触发背景过滤");
    await pg3.close();
    globalThis.__wizStream = undefined;

    // d) 过滤/恢复锚点 top 保持 + FLIP 动画 + prefers-reduced-motion 降级
    const fkg = (id, room, i, base) => ({ ...base, id, seq: 10 + i, at: T0 + 10000 + i * 1000, room, turn: "ft" + i, text: "flip " + i });
    globalThis.__wizMsgs = [
      fkg("flip000001.1", G, 0, msgs[0]),
      fkg("flip000002.1", DM, 1, msgs[3]),
      fkg("flip000003.1", G, 2, msgs[2]),
      fkg("flip000004.1", DM, 3, msgs[4]),
    ];
    const pgF = await browser.newPage({ viewport: { width: 1200, height: 300 } });
    await pgF.goto(base + "/role?id=t-ticket&role=" + enc(TB) + "&room=&mrooms=" + enc(G + "," + DM), { waitUntil: "load" });
    await pgF.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg.room-hl").length === 4, null, { timeout: 8000 });
    await pgF.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    await pgF.waitForTimeout(200);
    const geomF = await pgF.evaluate(() => ({ scrollH: document.querySelector("#thread").scrollHeight, clientH: document.querySelector("#thread").clientHeight }));
    assert.ok(geomF.scrollH > geomF.clientH, "锚点测试页可滚动: " + JSON.stringify(geomF));
    // 点 G2 (中间夹着 DM1) 过滤: 上面的 DM1 被隐藏, 锚点 G2 top 要保持; 剩余块 G1 做 FLIP 动画
    const flipIn = await pgF.evaluate(() => {
      const inner = document.querySelector("#thread-in");
      const a = inner.querySelector('.rv-msg[data-id="flip000003.1"]');
      const g1 = inner.querySelector('.rv-msg[data-id="flip000001.1"]');
      a.scrollIntoView({ block: "center" });
      const tf = (el) => getComputedStyle(el).transitionTimingFunction;
      const oldTop = a.getBoundingClientRect().top, oldG1 = g1.getBoundingClientRect().top;
      const easeBefore = tf(a);
      a.click();
      const newTop = a.getBoundingClientRect().top;
      const easeSel = tf(a);
      const anims = document.getAnimations();
      const colorEaseSel = anims.filter((x) => x.effect && x.effect.target === a && /background-color/.test(x.transitionProperty || "")).map((x) => x.effect.getTiming().easing)[0];
      const rectOf = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right }; };
      const thr = document.querySelector("#thread"), tr = thr.getBoundingClientRect();
      const ttl = document.querySelector(".chathead .rv-ttl"), tb = ttl.getBoundingClientRect();
      const hits = [tb.left + 5, tb.left + tb.width / 2, tb.right - 5].map((x) => {
        const el = document.elementFromPoint(x, tb.top + tb.height / 2);
        return { insideTitle: !!(el && el.closest && el.closest(".chathead .rv-ttl")), tag: el && el.tagName, cls: el && String(el.className).slice(0, 80) };
      });
      return { oldTop, newTop, oldG1, nAnim: anims.length, g1Anim: anims.some((x) => x.effect && x.effect.target === g1),
        bgTrans: anims.some((x) => x.effect && x.effect.target === a && /background-color/.test(x.transitionProperty || "")),
        ghosts: document.querySelectorAll(".hl-ghost").length,
        ghostAnim: anims.some((x) => x.effect && x.effect.target && x.effect.target.classList && x.effect.target.classList.contains("hl-ghost")),
        bar: getComputedStyle(a).boxShadow, scrollTop: document.querySelector("#thread").scrollTop,
        headRect: rectOf(document.querySelector(".chathead")), titleRect: rectOf(ttl),
        threadRect: { top: tr.top, left: tr.left, right: tr.left + thr.clientWidth, bottom: tr.top + thr.clientHeight },
        ghostRects: [...document.querySelectorAll(".hl-ghost")].map(rectOf), hits, easeBefore, easeSel, colorEaseSel };
    });
    assert.ok(Math.abs(flipIn.newTop - flipIn.oldTop) < 1.5, "过滤时锚点 top 保持: " + JSON.stringify(flipIn));
    assert.ok(flipIn.nAnim > 0 && flipIn.g1Anim, "过滤时剩余块做 FLIP 动画: " + JSON.stringify(flipIn));
    assert.ok(flipIn.bgTrans, "选中过滤时高亮底色走 background-color 过渡 (渐隐): " + JSON.stringify(flipIn));
    assert.ok(flipIn.ghosts >= 2 && flipIn.ghostAnim, "被过滤隐藏的块有淡出层动画: " + JSON.stringify(flipIn));
    assert.equal(flipIn.bar, "none", "选中 (过滤) 的高亮区不再画左侧色条, 底色渐隐到透明 (768b811d: 色条改由 detail 列左分界线承担): " + flipIn.bar);
    // 淡出层被裁在 thread 可见区内, 不盖住 chat detail 标题 (被滚动裁到标题栏后面的块不再重画到上方)
    const hitHead = (r) => r.bottom > flipIn.headRect.top + 0.5 && r.top < flipIn.headRect.bottom - 0.5 && r.right > flipIn.headRect.left + 0.5 && r.left < flipIn.headRect.right - 0.5;
    const hitTitle = (r) => r.bottom > flipIn.titleRect.top + 0.5 && r.top < flipIn.titleRect.bottom - 0.5 && r.right > flipIn.titleRect.left + 0.5 && r.left < flipIn.titleRect.right - 0.5;
    assert.ok(flipIn.ghostRects.length >= 2 && flipIn.ghostRects.every((r) => !hitHead(r) && !hitTitle(r)), "动画中淡出层不盖住标题栏/标题: " + JSON.stringify(flipIn.ghostRects));
    assert.ok(flipIn.ghostRects.every((r) => r.top >= flipIn.threadRect.top - 0.5 && r.left >= flipIn.threadRect.left - 0.5 && r.bottom <= flipIn.threadRect.bottom + 0.5 && r.right <= flipIn.threadRect.right + 0.5), "淡出层裁在 thread 可见区内: " + JSON.stringify(flipIn.ghostRects));
    assert.ok(flipIn.hits.every((h) => h.insideTitle), "动画中标题未被覆盖 (elementFromPoint 命中标题): " + JSON.stringify(flipIn.hits));
    // 底色曲线: 选中渐隐前慢后快 (ease-in); 取消渐显前快后慢 (ease-out)
    assert.ok(/^cubic-bezier\(0\.2, 0\.7, 0\.2, 1\)/.test(flipIn.easeBefore), "取消/默认态底色曲线为前快后慢 ease-out: " + flipIn.easeBefore);
    assert.ok(/^cubic-bezier\(0\.6, 0, 0\.9, 0\.4\)/.test(flipIn.easeSel), "选中态底色曲线为前慢后快 ease-in: " + flipIn.easeSel);
    assert.ok(/^cubic-bezier\(0\.6, 0, 0\.9, 0\.4\)$/.test(flipIn.colorEaseSel), "选中底色过渡实际使用 ease-in 曲线: " + flipIn.colorEaseSel);
    await pgF.waitForFunction(() => document.querySelectorAll(".hl-ghost").length === 0, null, { timeout: 2000 });
    await pgF.waitForTimeout(320);
    const flipInAfter = await pgF.evaluate(() => {
      const inner = document.querySelector("#thread-in");
      const a = inner.querySelector('.rv-msg[data-id="flip000003.1"]');
      const g1 = inner.querySelector('.rv-msg[data-id="flip000001.1"]');
      const alpha = (c) => { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return 1; const p = m[1].split(","); return p.length === 4 ? parseFloat(p[3]) : 1; };
      const cs = getComputedStyle(a);
      return { aTop: a.getBoundingClientRect().top, g1Top: g1.getBoundingClientRect().top, off: inner.querySelectorAll(":scope > .hl-filter-off").length,
        aAlpha: alpha(cs.backgroundColor), g1Alpha: alpha(getComputedStyle(g1).backgroundColor), bar: cs.boxShadow, ghosts: document.querySelectorAll(".hl-ghost").length };
    });
    assert.ok(Math.abs(flipInAfter.aTop - flipIn.oldTop) < 1.5, "过滤动画结束后锚点仍在原位: " + JSON.stringify([flipIn, flipInAfter]));
    assert.ok(flipInAfter.off >= 2 && Math.abs(flipInAfter.g1Top - flipIn.oldG1) > 1, "DM 隐藏 / G1 位置变化后动画落位: " + JSON.stringify([flipIn, flipInAfter]));
    assert.ok(flipInAfter.aAlpha === 0 && flipInAfter.g1Alpha === 0 && flipInAfter.bar === "none", "过滤结束后底色透明, 选中区无左侧色条 (768b811d): " + JSON.stringify(flipInAfter));
    assert.equal(flipInAfter.ghosts, 0, "淡出层动画结束后已清理: " + JSON.stringify(flipInAfter));
    // 再点取消过滤: 锚点 top 保持, 恢复动画存在, 全部块恢复
    const flipOut = await pgF.evaluate(() => {
      const inner = document.querySelector("#thread-in");
      const a = inner.querySelector('.rv-msg[data-id="flip000003.1"]');
      const tf = (el) => getComputedStyle(el).transitionTimingFunction;
      const oldTop = a.getBoundingClientRect().top;
      const easeSelBefore = tf(a);
      a.click();
      const easeAfter = tf(a);
      const newTop = a.getBoundingClientRect().top;
      const anims = document.getAnimations();
      const colorEaseOut = anims.filter((x) => x.effect && x.effect.target === a && /background-color/.test(x.transitionProperty || "")).map((x) => x.effect.getTiming().easing)[0];
      return { oldTop, newTop, nAnim: anims.length, off: inner.querySelectorAll(":scope > .hl-filter-off").length, easeSelBefore, easeAfter, colorEaseOut };
    });
    assert.ok(Math.abs(flipOut.newTop - flipOut.oldTop) < 1.5, "取消过滤时锚点 top 保持: " + JSON.stringify(flipOut));
    assert.ok(flipOut.nAnim > 0 && flipOut.off === 0, "取消过滤有恢复动画且全部块恢复: " + JSON.stringify(flipOut));
    assert.ok(/^cubic-bezier\(0\.6, 0, 0\.9, 0\.4\)/.test(flipOut.easeSelBefore) && /^cubic-bezier\(0\.2, 0\.7, 0\.2, 1\)/.test(flipOut.easeAfter), "取消后底色曲线切回前快后慢 ease-out: " + JSON.stringify([flipOut.easeSelBefore, flipOut.easeAfter]));
    assert.ok(/^cubic-bezier\(0\.2, 0\.7, 0\.2, 1\)$/.test(flipOut.colorEaseOut), "取消选中底色过渡实际使用 ease-out 曲线: " + flipOut.colorEaseOut);
    await pgF.waitForTimeout(320);
    const flipOutBg = await pgF.evaluate(() => {
      const a = document.querySelector('#thread-in .rv-msg[data-id="flip000003.1"]');
      const g1 = document.querySelector('#thread-in .rv-msg[data-id="flip000001.1"]');
      const alpha = (c) => { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return 1; const p = m[1].split(","); return p.length === 4 ? parseFloat(p[3]) : 1; };
      return { a: alpha(getComputedStyle(a).backgroundColor), g1: alpha(getComputedStyle(g1).backgroundColor) };
    });
    assert.ok(Math.abs(flipOutBg.a - 0.05) < 0.005 && Math.abs(flipOutBg.g1 - 0.05) < 0.005, "取消过滤后高亮底色渐显回 .05: " + JSON.stringify(flipOutBg));
    // 恢复显示也做 FLIP: 过滤视图里滚动后取消, 原被隐藏的块从旧屏幕位置 + 淡入过渡回原位 (与选中对称)
    await pgF.evaluate(() => {
      const inner = document.querySelector("#thread-in");
      const a = inner.querySelector('.rv-msg[data-id="flip000003.1"]');
      a.scrollIntoView({ block: "center" });
      a.click();
    });
    await pgF.waitForTimeout(320);
    const restoreFlip = await pgF.evaluate(() => {
      const inner = document.querySelector("#thread-in");
      const a = inner.querySelector('.rv-msg[data-id="flip000003.1"]');
      const dm1 = inner.querySelector('.rv-msg[data-id="flip000002.1"]');
      const dm4 = inner.querySelector('.rv-msg[data-id="flip000004.1"]');
      const g1 = inner.querySelector('.rv-msg[data-id="flip000001.1"]');
      const th = document.querySelector("#thread");
      th.scrollTop = 24;
      const oldTop = a.getBoundingClientRect().top;
      a.click();
      const newTop = a.getBoundingClientRect().top;
      const anims = document.getAnimations();
      const animOf = (el) => {
        const list = anims.filter((x) => x.effect && x.effect.target === el);
        return { n: list.length,
          op: list.flatMap((x) => x.effect.getKeyframes().map((k) => k.opacity)).filter((v) => v !== undefined),
          tr: list.flatMap((x) => x.effect.getKeyframes().map((k) => k.transform)).filter((v) => v !== undefined),
          dur: list.map((x) => x.effect.getTiming().duration), easing: list.map((x) => x.effect.getTiming().easing) };
      };
      return { oldTop, newTop, off: inner.querySelectorAll(":scope > .hl-filter-off").length, dm1: animOf(dm1), dm4: animOf(dm4), g1: animOf(g1) };
    });
    assert.ok(Math.abs(restoreFlip.newTop - restoreFlip.oldTop) < 1.5 && restoreFlip.off === 0, "恢复时锚点 top 保持且全部块恢复: " + JSON.stringify(restoreFlip));
    assert.ok(restoreFlip.dm1.n >= 1 && restoreFlip.dm4.n >= 1, "恢复时原被隐藏的块也有动画 (不只选中时): " + JSON.stringify([restoreFlip.dm1, restoreFlip.dm4]));
    assert.ok(restoreFlip.dm1.tr.some((t) => t && t !== "translate(0px, 0px)") && restoreFlip.dm1.tr.includes("translate(0px, 0px)"), "恢复时新出现的块做 FLIP 位移回原位: " + JSON.stringify(restoreFlip.dm1));
    assert.ok(restoreFlip.dm1.op.includes("0") && restoreFlip.dm1.op.includes("1"), "恢复时新出现的块同时淡入: " + JSON.stringify(restoreFlip.dm1));
    assert.ok(restoreFlip.g1.tr.some((t) => t && t !== "translate(0px, 0px)") && restoreFlip.g1.tr.includes("translate(0px, 0px)"), "恢复时保留可见块同样 FLIP 回位: " + JSON.stringify(restoreFlip.g1));
    await pgF.waitForTimeout(320);
    // prefers-reduced-motion: 跳过动画, 但仍保持锚点位置; 底色直接到位, 无淡出层
    await pgF.emulateMedia({ reducedMotion: "reduce" });
    const flipRed = await pgF.evaluate(() => {
      const inner = document.querySelector("#thread-in");
      const a = inner.querySelector('.rv-msg[data-id="flip000003.1"]');
      const oldTop = a.getBoundingClientRect().top;
      a.click();
      const newTop = a.getBoundingClientRect().top;
      const cs = getComputedStyle(a);
      const alpha = (c) => { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return 1; const p = m[1].split(","); return p.length === 4 ? parseFloat(p[3]) : 1; };
      return { oldTop, newTop, nAnim: document.getAnimations().length, bgAlpha: alpha(cs.backgroundColor), bar: cs.boxShadow, ghosts: document.querySelectorAll(".hl-ghost").length, off: inner.querySelectorAll(":scope > .hl-filter-off").length };
    });
    await pgF.waitForTimeout(50);
    const flipRedAfter = await pgF.evaluate(() => ({ nAnim: document.getAnimations().length, ghosts: document.querySelectorAll(".hl-ghost").length }));
    assert.ok(Math.abs(flipRed.newTop - flipRed.oldTop) < 1.5, "reduced-motion 下仍保持锚点 top: " + JSON.stringify(flipRed));
    assert.equal(flipRed.nAnim + flipRedAfter.nAnim, 0, "reduced-motion 跳过 FLIP 动画: " + JSON.stringify([flipRed, flipRedAfter]));
    assert.ok(flipRed.bgAlpha === 0 && flipRed.bar === "none", "reduced-motion 底色直接到位, 选中区无左侧色条 (768b811d): " + JSON.stringify(flipRed));
    assert.ok(flipRed.ghosts === 0 && flipRedAfter.ghosts === 0, "reduced-motion 不建淡出层: " + JSON.stringify([flipRed, flipRedAfter]));
    await pgF.close();
    globalThis.__wizMsgs = undefined;

    // e) 系统消息: 不算入历史 room 计数 / 不引入假 room; 前后同 room 高亮则并入连续块, 不同则中性
    globalThis.__extraNodes = [{ target: "chat:wrG#sam", kind: "wizard", uid: "w" + "7".padStart(12, "0"), name: "SamDavis0", label: "SamDavis0", base: G, tag: "sam", chat: "群G", cwd: "/w/sam", busy: false, alive: true, lastTs: T0 + 200, rels: [] }];
    const nm = (id, room, base, i, text) => ({ ...base, id, seq: 30 + i, at: T0 + 30000 + i * 1000, room, text, turn: undefined, duties: undefined });
    const sysm = (id, room, i, text) => ({ ...msgs[0], id, seq: 30 + i, at: T0 + 30000 + i * 1000, room, author: { kind: "daemon", id: "daemon" }, authorName: "daemon", kind: "system", text, turn: undefined, duties: undefined });
    globalThis.__wizMsgs = [
      nm("sysg1.1", G, msgs[0], 0, "G 1"),
      sysm("sysg2.1", G, 1, "G 系统"),
      nm("sysg3.1", G, msgs[2], 2, "G 2"),
      sysm("sysmix.1", G, 3, "G/DM 之间系统"),
      nm("sysd4.1", DM, msgs[4], 4, "DM 1"),
      sysm("sysend.1", DM, 5, "末尾系统"),
      { ...sysm("sysrn.1", G, 6, "[corps] ✏️ room 改名: 旧 G → 新 G"), author: { kind: "system", id: "corps" }, authorName: "corps" },
    ];
    const pgS2 = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pgS2.goto(base + "/role?id=t-ticket&role=" + enc("chat:wrG#sam") + "&room=", { waitUntil: "load" });
    await pgS2.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length === 6, null, { timeout: 8000 });
    await pgS2.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    await pgS2.waitForTimeout(350);
    const sysInfo = await pgS2.evaluate(([g, dm]) => {
      const inner = document.querySelector("#thread-in");
      const info = (id) => { const e = inner.querySelector('.rv-msg[data-id="' + id + '"]'); const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); return { cls: e.className, merged: e.getAttribute("data-hl-merged"), x: b.x, w: b.width, top: b.top, bottom: b.bottom, bg: cs.backgroundColor, disp: cs.display }; };
      const th = document.querySelector("#thread"), tb = th.getBoundingClientRect();
      const tags = [...document.querySelectorAll(".rv-ttl .rv-ttl-sum")].map((e) => ({ room: e.getAttribute("data-room-go"), cls: e.className }));
      return {
        g1: info("sysg1.1"), sysG: info("sysg2.1"), g2: info("sysg3.1"),
        mix: info("sysmix.1"), d1: info("sysd4.1"), end: info("sysend.1"),
        rn: (() => { const e = inner.querySelector('.rv-sys[data-id="sysrn.1"]'); return { cls: e.className, bg: getComputedStyle(e).backgroundColor }; })(),
        threadW: th.clientWidth, threadX: tb.x, tags,
      };
    }, [G, DM]);
    assert.deepEqual(sysInfo.tags.map((t) => t.room), [G, DM], "历史 room 从非系统消息收集 (G / DM): " + JSON.stringify(sysInfo.tags));
    assert.ok(/room-hl/.test(sysInfo.sysG.cls) && /hl-c0/.test(sysInfo.sysG.cls) && sysInfo.sysG.merged === G, "前后同为 G 的系统消息并入 G 高亮: " + JSON.stringify(sysInfo.sysG));
    assert.ok(/room-hl/.test(sysInfo.g1.cls) && /room-hl/.test(sysInfo.g2.cls) && /hl-c0/.test(sysInfo.g2.cls), "普通 G 消息高亮 c0: " + JSON.stringify([sysInfo.g1.cls, sysInfo.g2.cls]));
    assert.ok(!/room-hl/.test(sysInfo.mix.cls) && !sysInfo.mix.merged, "前后高亮不同 (G/DM) 的系统消息保持中性: " + JSON.stringify(sysInfo.mix));
    assert.ok(!/room-hl/.test(sysInfo.end.cls) && !sysInfo.end.merged, "一侧无高亮的系统消息保持中性: " + JSON.stringify(sysInfo.end));
    assert.equal(sysInfo.sysG.bg, sysInfo.g1.bg, "并入的系统消息与 G 同底色: " + sysInfo.sysG.bg + " vs " + sysInfo.g1.bg);
    assert.ok(/room-hl/.test(sysInfo.rn.cls) && /hl-c0/.test(sysInfo.rn.cls) && sysInfo.rn.bg === sysInfo.g1.bg, "改名行按自己的 room (G) 上色, 不看邻居 (前面是 DM): " + JSON.stringify([sysInfo.rn, sysInfo.g1.bg]));
    const sysCur = await pgS2.evaluate(() => {
      const s = document.querySelector('#thread-in .rv-sys.room-hl') || document.querySelector('#thread-in .rv-msg.room-hl.by-sys');
      const inner = s.querySelector(".rv-tx") || s.querySelector("span") || s;
      return { self: getComputedStyle(s).cursor, inner: getComputedStyle(inner).cursor };
    });
    assert.equal(sysCur.self, "pointer", "系统消息高亮块背景 cursor=pointer: " + JSON.stringify(sysCur));
    assert.equal(sysCur.inner, "text", "系统消息文本 cursor=text: " + JSON.stringify(sysCur));
    assert.ok(Math.abs(sysInfo.sysG.x - sysInfo.threadX) < 0.6 && Math.abs(sysInfo.sysG.w - sysInfo.threadW) < 0.6, "并入的系统消息高亮也满宽贴边: " + JSON.stringify(sysInfo.sysG));
    assert.ok(Math.abs(sysInfo.sysG.top - sysInfo.g1.bottom) < 1 && Math.abs(sysInfo.g2.top - sysInfo.sysG.bottom) < 1, "G1 / 系统 / G2 连续成片无间隙: " + JSON.stringify([sysInfo.g1.bottom, sysInfo.sysG.top, sysInfo.g2.top, sysInfo.sysG.bottom]));
    // 点并入的系统消息高亮块: 用 data-hl-merged 过滤到 G; 再点恢复
    await pgS2.click('#thread-in .rv-msg[data-id="sysg2.1"] .rv-tx');
    assert.equal(await pgS2.evaluate(() => document.querySelectorAll("#thread-in > .hl-filter-off").length), 0, "点系统消息文本不触发背景过滤");
    await clickBg(pgS2, '#thread-in .rv-msg[data-id="sysg2.1"]');
    const sysPick = await pgS2.evaluate(([dm]) => {
      const inner = document.querySelector("#thread-in");
      const vis = [...inner.querySelectorAll(".rv-msg")].filter((e) => getComputedStyle(e).display !== "none").map((e) => e.getAttribute("data-id"));
      return { vis, rnVis: getComputedStyle(inner.querySelector('.rv-sys[data-id="sysrn.1"]')).display !== "none", dmHid: [...inner.querySelectorAll(".rv-msg")].filter((e) => e.getAttribute("data-hl-room") === dm).every((e) => getComputedStyle(e).display === "none") };
    }, [DM]);
    assert.ok(sysPick.rnVis, "过滤到 G 时 G 的改名行留着: " + JSON.stringify(sysPick));
    assert.ok(sysPick.vis.includes("sysg2.1") && !sysPick.vis.includes("sysd4.1") && sysPick.dmHid, "点并入的系统消息高亮: 过滤到 G, DM 隐藏: " + JSON.stringify(sysPick));
    await clickBg(pgS2, '#thread-in .rv-msg[data-id="sysg2.1"]');
    await pgS2.close();

    // e2) 系统消息不引入假 room: 只有 G 正常消息 + DM 的系统消息 → 仍按单 room, 不高亮
    globalThis.__wizMsgs = [
      nm("onlyg1.1", G, msgs[0], 6, "G only 1"),
      nm("onlyg2.1", G, msgs[2], 7, "G only 2"),
      sysm("fakedm.1", DM, 8, "来自 DM 的系统消息"),
    ];
    const pgS3 = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pgS3.goto(base + "/role?id=t-ticket&role=" + enc("chat:wrG#sam") + "&room=", { waitUntil: "load" });
    await pgS3.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length === 3, null, { timeout: 8000 });
    const fake = await pgS3.evaluate(() => ({
      hl: document.querySelectorAll("#thread-in .room-hl").length,
      ttlHl: document.querySelectorAll(".rv-ttl .rv-ttl-sum.room-ttl-hl").length,
      tags: [...document.querySelectorAll(".rv-ttl .rv-ttl-sum")].map((e) => e.getAttribute("data-room-go")),
    }));
    assert.equal(fake.hl, 0, "系统消息不引入假 room: 仍按单 room 不高亮: " + JSON.stringify(fake));
    assert.equal(fake.ttlHl, 0, "单 room 标题不上底色: " + JSON.stringify(fake));
    assert.deepEqual(fake.tags, [G], "room 列表只剩真实消息所在的 G: " + JSON.stringify(fake));
    await pgS3.close();

    // e3) 改名系统行: 去掉 `[corps]` 头, 主文只说「改名为「新名」」, 旧名 (长摘要) 进下面的灰框; 其余系统行只去头
    const corpsm = (id, i, text) => ({ ...sysm(id, G, i, text), author: { kind: "system", id: "corps" }, authorName: "corps" });
    globalThis.__wizMsgs = [
      nm("rn0.1", G, msgs[0], 9, "G 话"),
      corpsm("rn1.1", 10, "[corps] ✏️ room 改名: 背景: 人在帖子里问 a → b 的事 → 侧栏 idle 改灰点"),
      corpsm("rn2.1", 11, "[corps] ✏️ room 改名: (无名) → 新起的名"),
      corpsm("rn3.1", 12, "[corps] ✏️ room 改名: 旧名 → (清空)"),
      corpsm("rn4.1", 13, "[corps] 会话已结束"),
      corpsm("rn5.1", 14, "[corps] ✏️ room 改名: 旧名 → 群G"),
    ];
    const pgS4 = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await pgS4.goto(base + "/role?id=t-ticket&role=" + enc("chat:wrG#sam") + "&room=", { waitUntil: "load" });
    await pgS4.waitForFunction(() => document.querySelectorAll("#thread-in .rv-sys").length === 5, null, { timeout: 8000 });
    await pgS4.addStyleTag({ content: readFileSync(join(root, "src/web/chat.css"), "utf8") });
    const rn = await pgS4.evaluate(() => ["rn1.1", "rn2.1", "rn3.1", "rn4.1"].map((id) => {
      const e = document.querySelector('#thread-in .rv-sys[data-id="' + id + '"]'), c = e.querySelector(".rv-sys-ctx");
      return { cls: e.className, main: e.querySelector(":scope > span").textContent.replace(/ · 群G$/, ""), ctx: c ? c.textContent : null, ctxBg: c ? getComputedStyle(c).backgroundColor : null, ctxTop: c ? c.getBoundingClientRect().top : 0, mainBottom: e.querySelector(":scope > span").getBoundingClientRect().bottom };
    }));
    assert.equal(rn[0].main, "✏️ 改名为「侧栏 idle 改灰点」", "改名行主文只说新名 (按最后一个 → 切), 不带 [corps]: " + JSON.stringify(rn[0]));
    assert.equal(rn[0].ctx, "原名：背景: 人在帖子里问 a → b 的事", "旧名进灰框: " + JSON.stringify(rn[0]));
    assert.ok(/\brename\b/.test(rn[0].cls) && rn[0].ctxBg !== "rgba(0, 0, 0, 0)" && rn[0].ctxTop >= rn[0].mainBottom - 1, "灰框有底色、在主文下面: " + JSON.stringify(rn[0]));
    assert.deepEqual([rn[1].main, rn[1].ctx], ["✏️ 改名为「新起的名」", null], "原来无名: 不画灰框: " + JSON.stringify(rn[1]));
    assert.deepEqual([rn[2].main, rn[2].ctx], ["✏️ 清掉了 room 名", "原名：旧名"], "清名: " + JSON.stringify(rn[2]));
    assert.deepEqual([rn[3].main, rn[3].ctx, /rename/.test(rn[3].cls)], ["会话已结束", null, false], "其余系统行只去 [corps] 头: " + JSON.stringify(rn[3]));
    // 改名后 room 显示名 = 新名: 跨 room 视图行尾的「 · room 名」与主文重复, 不挂; 其余行照挂
    const rn5 = await pgS4.evaluate(() => ["rn5.1", "rn4.1"].map((id) => document.querySelector('#thread-in .rv-sys[data-id="' + id + '"] > span').textContent));
    assert.deepEqual(rn5, ["✏️ 改名为「群G」", "会话已结束 · 群G"], "新名 = room 显示名时不重复挂: " + JSON.stringify(rn5));
    await pgS4.close();
    globalThis.__wizMsgs = undefined; globalThis.__extraNodes = [];
  }

  // ── 移动端 B5fix: 列表项长按 sheet 接返回栈 (关闭的每条路径之后历史格回到打开前) + 未读角标实际渲染 / 页签标题 (N) 前缀随未读变化 ──
  {
    globalThis.__webMe = { id: "U1", name: "张三", transport: "web" }; globalThis.__webRooms = [G];
    const cssAll = readFileSync(join(root, "src/web/chat.css"), "utf8");
    let seqNow = 5;   // 老群 (OLD) 的 last.seq; 查看者游标首次落在 seq-3 → 未读 3, 之后 seq 涨 = 未读涨
    const pg = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const errs2 = []; pg.on("pageerror", (e) => errs2.push(String(e)));
    await pg.route("**/api/world*", async (route) => {
      const resp = await route.fetch(), j = await resp.json();
      j.rooms.forEach((r) => { if (r.id === OLD) { r.members = [...r.members, { who: who("wizard", A), name: "alice", via: "invite", since: 9, ord: 9, host: false }]; r.unread = 3; r.unreadBy = { [A]: 3 }; r.last = { ...(r.last || {}), seq: seqNow }; } });
      await route.fulfill({ response: resp, json: j });
    });
    const land = async () => {
      await pg.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#guide"), { waitUntil: "load" });
      await pg.addStyleTag({ content: cssAll });
      await pg.waitForSelector("#tb-back", { state: "visible", timeout: 5000 });
      await pg.click("#tb-back");
      await pg.waitForSelector('.rv-list .ci[data-room="' + OLD + '"]', { timeout: 5000 });
    };
    await land();
    // 未读: .ub 实际渲染 ≥11px, 标题带 (N) 前缀
    await pg.waitForFunction((n) => /^\(\d+\) /.test(document.title), null, { timeout: 5000 });
    const ub1 = await pg.evaluate((o) => { const b = document.querySelector('.rv-list .ci[data-room="' + o + '"] .ub'); const q = b && b.getBoundingClientRect(); return { n: b && b.textContent, fs: b && parseFloat(getComputedStyle(b).fontSize), h: q && Math.round(q.height), title: document.title }; }, OLD);
    assert.ok(ub1.n === "3" && ub1.fs >= 11 && ub1.h >= 18 && /^\(3\) /.test(ub1.title), "窄屏未读角标 ≥11px / 18 高, 标题 (3) 前缀: " + JSON.stringify(ub1));
    // 他人未读 .pub 当前没有生产者 (chat.js 不再画), 只验样式: 放进 .nm 里量字号 ≥11
    const pubFs = await pg.evaluate(() => { const n = document.querySelector(".rv-list .ci .nm"); n.insertAdjacentHTML("beforeend", '<b class="pub">2</b>'); const f = parseFloat(getComputedStyle(n.querySelector(".pub")).fontSize); n.querySelector(".pub").remove(); return f; });
    assert.ok(pubFs >= 11, ".nm .pub 触屏 ≥11px: " + pubFs);
    await pg.screenshot({ path: join(process.env.HOME ?? "", ".corps", "shots", "mob-b5fix-390x844-unread.png") }).catch(() => {});
    // 未读涨: 刷新后 seq 涨 2 → (5)
    seqNow = 7; await pg.reload({ waitUntil: "load" }); await pg.addStyleTag({ content: cssAll });
    await pg.waitForFunction(() => /^\(5\) /.test(document.title), null, { timeout: 5000 }).catch(async () => { await pg.click("#tb-back"); await pg.waitForFunction(() => /^\(5\) /.test(document.title), null, { timeout: 5000 }); });
    // ── 长按 sheet 的返回栈 ──
    if (await pg.evaluate(() => document.querySelector("#app").classList.contains("reading"))) await pg.click("#tb-back");
    await pg.waitForSelector(".rv-list .ci.top", { timeout: 5000 });
    const touch = (type, x, y) => pg.evaluate(([type, x, y]) => { const el = document.querySelector(".rv-list .ci.top"); const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y }); el.dispatchEvent(new TouchEvent(type, { touches: type === "touchend" ? [] : [t], changedTouches: [t], bubbles: true, cancelable: true })); }, [type, x, y]);
    const hist = () => pg.evaluate(() => ({ nav: history.state && history.state.nav, rs: history.state && history.state.rs, href: location.href, list: !document.querySelector("#app").classList.contains("reading"), sheet: !!document.getElementById("row-sheet") }));
    const openSheet = async () => { await touch("touchstart", 120, 200); await pg.waitForSelector("#row-sheet", { timeout: 3000 }); await touch("touchend", 120, 200); };
    // 历史回退是异步的 (history.back → popstate): 等到 sheet 没了且历史格回到起点, 再留一拍确认不再变
    const settle = async () => { await pg.waitForFunction((n) => !document.getElementById("row-sheet") && ((history.state && history.state.nav) || null) === n && !(history.state && history.state.rs), h0.nav || null, { timeout: 5000 }).catch(() => {}); await pg.waitForTimeout(150); };
    await pg.evaluate(() => { window.__ev = []; const ps = history.pushState.bind(history), bk = history.back.bind(history); history.pushState = (...a) => { window.__ev.push("push " + JSON.stringify(a[0])); return ps(...a); }; history.back = () => { window.__ev.push("back"); return bk(); }; addEventListener("popstate", () => window.__ev.push("pop " + JSON.stringify(history.state))); });
    const evs = () => pg.evaluate(() => window.__ev.join(" ; "));
    const h0 = await hist();
    assert.ok(h0.list && !h0.sheet, "长按 sheet 测试起点: 在列表页: " + JSON.stringify(h0));
    for (const [name, close] of [["遮罩", () => pg.evaluate(() => document.querySelector(".ras-scrim").click())], ["取消", () => pg.click(".ras-x")], ["Esc", () => pg.keyboard.press("Escape")], ["系统返回", () => pg.goBack()], ["选了动作", () => pg.click('.ras-b[data-i="0"]')]]) {
      await openSheet();
      const open = await hist();
      assert.ok(open.sheet && open.rs === 1 && open.nav === (h0.nav || 0) + 1, name + ": 打开后压了一格 (rs 标记, nav+1): " + JSON.stringify([h0, open]) + " 事件: " + await evs());
      await close(); await settle();
      const after = await hist();
      assert.ok(!after.sheet && after.list && after.href === h0.href && after.nav === h0.nav && !after.rs, name + ": 关闭后 sheet 没了, 仍在列表页, 历史格回到打开前: " + JSON.stringify([h0, after]));
    }
    assert.ok((await pg.evaluate(() => document.querySelectorAll(".ci-pin-ic.on").length)) >= 1, "选了动作 = 置顶生效");
    // 已有 sheet 时再开一张 (理论上遮罩挡着, 万一): 同步换掉旧的, 历史格原地沿用 —— 不异步 back 再 push (那会把新 sheet 当旧格弹掉, 留下僵尸历史格)
    {
      await openSheet(); const first = await hist();
      await pg.evaluate(() => { window.__ev.length = 0; });
      await touch("touchstart", 120, 200); await pg.waitForTimeout(800); await touch("touchend", 120, 200);   // 第二次长按, 第一张还开着
      await pg.waitForTimeout(400);   // 留足异步 popstate 的时间, 有 bug 的话新 sheet 此刻已被弹掉
      const two = await hist(), n = await pg.evaluate(() => document.querySelectorAll("#row-sheet").length), ev2 = await evs();
      assert.ok(n === 1 && two.sheet && two.rs === 1 && two.nav === first.nav, "第二张 sheet 还在 / 只有一张 / 历史格没多没少: " + JSON.stringify([first, two, n]) + " 事件: " + ev2);
      assert.ok(!/\bback\b/.test(ev2) && !/push/.test(ev2) && !/pop/.test(ev2), "换 sheet 不动历史 (无 back / push / popstate): " + ev2);
      await pg.click(".ras-x"); await settle();
      const end = await hist();
      assert.ok(!end.sheet && end.list && end.nav === h0.nav && !end.rs && end.href === h0.href, "关掉后历史格回到起点, 没有僵尸格: " + JSON.stringify([h0, end]));
    }
    // 旧 sheet 开着时长按一个没有任何动作的行 (acts 为空 → openRowSheet 返回 false): 旧 sheet 保持, 历史格与 sheet 状态一致 (先收旧再 return 会删掉 sheet 却留着历史格 = 僵尸格)
    {
      await openSheet(); const first = await hist(), len0 = await pg.evaluate(() => history.length);
      await pg.evaluate(() => { window.__ev.length = 0; window.__rm = [...document.querySelectorAll(".rv-list .ci.top [data-cpin], .rv-list .ci.top [data-cdone], .rv-list .ci.top .ub")].map((el) => ({ el, parent: el.parentNode, next: el.nextSibling })); window.__rm.forEach((r) => r.el.remove()); });
      await touch("touchstart", 120, 200); await pg.waitForTimeout(800); await touch("touchend", 120, 200);
      await pg.waitForTimeout(400);
      const two = await hist(), len1 = await pg.evaluate(() => history.length), n = await pg.evaluate(() => document.querySelectorAll("#row-sheet").length), ev2 = await evs();
      await pg.evaluate(() => { [...window.__rm].reverse().forEach((r) => r.parent.insertBefore(r.el, r.next)); window.__rm = null; });
      // 不比 history.state (轮询里的 syncUrl 会 replaceState(null) 抹掉 rs 标记, 与本用例无关): 比 sheet 数与历史条数 —— 旧 sheet 在 = 格在; 旧顺序下 sheet 被删而格还在 → n===0 变红
      assert.ok(n === 1 && two.sheet && len1 === len0, "空动作行长按: 旧 sheet 仍在 (sheet 与历史格同在, 不是 sheet 没了格还在): " + JSON.stringify([first, two, n, len0, len1]) + " 事件: " + ev2);
      assert.ok(!/\bback\b/.test(ev2) && !/push/.test(ev2) && !/pop/.test(ev2), "空动作行长按不动历史: " + ev2);
      await pg.click(".ras-x"); await settle();
      const end = await hist();
      assert.ok(!end.sheet && end.list && end.nav === h0.nav && !end.rs && end.href === h0.href, "关掉后历史格回到起点, 没有僵尸格: " + JSON.stringify([h0, end]));
    }
    // 轮询 (tick → loadWizard → syncUrl) 会 replaceState(null) 抹掉 sheet 格上的 {rs:1} 标记; popstate 只认 S.stack 不读 history.state, 所以抹掉后系统返回仍只关 sheet、一下就够
    {
      await pg.evaluate(() => { window.__sameDoc3 = 1; });
      await openSheet();
      const wiped = await pg.waitForFunction(() => !(history.state && history.state.rs), null, { timeout: 12000 }).then(() => true, () => false);
      if (!wiped) await pg.evaluate(() => history.replaceState(null, "", location.href));   // 轮询没赶上就手工抹 (等价于 syncUrl 的动作)
      await pg.goBack(); await settle();
      const w = await hist(), same = await pg.evaluate(() => window.__sameDoc3 === 1);
      assert.ok(!w.sheet && w.list && same && w.href === h0.href, "sheet 格 state 被抹掉后系统返回一下就只关 sheet (同一文档, 仍在列表): " + JSON.stringify([wiped, h0, w, same]));
      await openSheet(); await pg.click(".ras-x"); await settle();   // 之后照常再开 / 关: 栈与历史没错位
      const w2 = await hist();
      assert.ok(!w2.sheet && w2.list && w2.href === h0.href, "再开再关仍对齐: " + JSON.stringify(w2));
    }
    // 读掉: 点进老群 → 角标没了, 标题前缀没了 (等过长按「吞 click」标记的有效期)
    await pg.waitForTimeout(800);
    await pg.click('.rv-list .ci[data-room="' + OLD + '"] .nm');
    await pg.waitForFunction(() => !/^\(\d+\) /.test(document.title), null, { timeout: 5000 }).catch(async (e) => { throw new Error("读掉后标题仍带前缀: " + JSON.stringify(await pg.evaluate(() => ({ title: document.title, reading: document.querySelector("#app").className, ub: [...document.querySelectorAll(".ub")].map((b) => b.textContent), seen: localStorage.getItem("corps.role.seenSeq.v2") })))); });
    await pg.click("#tb-back"); await pg.waitForSelector(".rv-list .ci.top", { timeout: 5000 });
    const gone = await pg.evaluate((o) => ({ ub: !!document.querySelector('.rv-list .ci[data-room="' + o + '"] .ub'), title: document.title }), OLD);
    assert.ok(!gone.ub && !/^\(\d+\) /.test(gone.title), "读掉后角标消失、标题无前缀: " + JSON.stringify(gone));
    assert.deepEqual(errs2, [], "页面无报错: " + errs2.join("|"));
    await pg.close();
    globalThis.__webMe = undefined; globalThis.__webRooms = undefined;
  }

} finally {
  // 收尾放在最末: 前半 / 后半用例任何一处断言失败都关浏览器与 server (之前 finally 夹在中间, 后半用例是 finally 里的普通代码, 前半的首个失败被后半的失败盖住, 还会漏关浏览器)。
  await browser.close();
  server.close();
}
