// 完整上下文历史 (B) + 转发去向跳转 (C) 的 DOM 验收 —— 起本地 http 夹具 (下面的 fixture 是 room-graph.dom.mjs 同名夹具的拷贝 + /api/transcript),
// playwright 直接加载本 worktree 的 src/web/chat.js / chat.css, 不碰线上 daemon。playwright 不在 node_modules 就跳过。
// 截图: WZ_SHOT_DIR=<目录> 时把 b-timeline / b-mobile / c-fwd-chip / c-fwd-landed 存进去。
// 跑法: LD_LIBRARY_PATH=$HOME/.cache/corps-shot-libs/root/usr/lib/x86_64-linux-gnu node tests/ctx-jump.dom.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { demoChannelWorld } from "./fixture-channel-world.mjs";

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
// 时间用「刚才」—— rolepage 默认时间范围 2d, 下面另一间 3 天前的 room 只在「全部」下出现。
const T0 = Date.now() - 60_000;
const msgs = [
  { id: "aa000001.1", seq: 1, at: T0 + 1000, room: G, author: who("human", "U1"), authorName: "张三", ord: 3, speak: "human", kind: "say", text: "谁来搭把手", origin: "inbound", wakeTo: [who("wizard", A)] },
  { id: "aa000001.2", seq: 2, at: T0 + 2000, room: G, author: who("wizard", A), authorName: "alice", ord: 1, speak: "member", kind: "reply", text: "我来", to: undefined, re: ["aa000001.1"], status: "done", origin: "tool", turn: "t1" },
  { id: "aa000001.3", seq: 3, at: T0 + 3000, room: G, author: who("wizard", A), authorName: "alice", ord: 1, speak: "member", kind: "ask", text: "查一下配置", to: [who("wizard", B)], origin: "tool", turn: "t1" },
  { id: "aa000001.4", seq: 4, at: T0 + 4000, room: G, author: who("wizard", B), authorName: "bob", ord: 2, speak: "member", kind: "reply", text: "查完了", re: ["aa000001.3"], status: "done", origin: "tool", turn: "t2" },
  { id: "bb000002.1", seq: 1, at: T0 + 5000, room: DM, author: who("wizard", B), authorName: "bob", ord: 2, speak: "member", kind: "say", text: "私聊一句", origin: "tool", turn: "t2" },
];
const HM = "user:U1";
const OLD = "chat:wrOld";   // 3 天前有动静: 默认 2d 不画, 选「全部」才出来
const ROOMS = [
  roomFact(G, "wecom-group", [
    { who: who("wizard", A), name: "alice", via: "founder", since: 1, ord: 1, host: true },
    { who: who("wizard", B), name: "bob", via: "invite", since: 2, ord: 2, host: false },
    { who: who("human", "U1"), name: "张三", via: "inbound", since: 3, ord: 3, host: false },
  ], who("wizard", A)),
  roomFact(DM, "dm", [
    { who: who("wizard", A), name: "alice", via: "founder", since: 4, ord: 1, host: true },
    { who: who("wizard", B), name: "bob", via: "invite", since: 5, ord: 2, host: false },
  ], who("wizard", A)),
  roomFact(OLD, "wecom-group", [
    { who: who("human", "U2"), name: "李四", via: "inbound", since: 6, ord: 1, host: false },
  ], undefined, T0 - 3 * 86400000),
];
const LAST_AT = { [A]: T0 + 3000, [B]: T0 + 4000, U1: T0 + 1000 };   // 每成员最近发言 (服务端 lastSaidAt)
const memberViews = ROOMS[0].members.map((m) => ({ id: m.who.id, kind: m.who.kind, name: m.name, label: m.name, via: m.via, ord: m.ord, since: m.since, host: m.host, lastAt: LAST_AT[m.who.id] }));
// 待交代: alice 问 bob 的一条 (服务端 dutyFacts: holderName / summary 为只读展示字段)
const DUTIES = [{ key: "aa000001.3@wizard:" + B, msg: "aa000001.3", seq: 3, kind: "ask", at: T0 + 3000, asker: who("wizard", A), askerName: "alice", holder: who("wizard", B), holderName: "bob", slot: "wizard:" + B, summary: "查一下配置", title: "查一下配置", last: { status: "progress", seq: 4 } }];
const WORLD = {
  ok: true, at: Date.now(), base: G, self: "chat:wrG#guide",
  rooms: ROOMS,   // 用例想加 room / 节点: 给 globalThis.__extraRooms / __extraNodes (见 /api/world), 不动这份基线
  uidTargets: { [A]: "chat:wrG#guide", [B]: "chat:wrG#worker" },
  nodes: [
    { target: "chat:wrG#guide", kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群G", busy: false, alive: true, lastTs: T0 + 4000, rels: [] },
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
const ROOM = { ok: true, at: Date.now(), room: ROOMS[0], label: "群G", members: memberViews, duties: DUTIES, createdAt: T0, msgs: msgs.filter((m) => m.room === G).map((m) => (reQuoteOf(m) ? { ...m, reQuote: reQuoteOf(m) } : m)), total: 4 };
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
  const isBob = /worker|bob/.test(role);
  const id = isBob ? "chat:wrG#worker" : "chat:wrG#guide";
  const name = isBob ? "bob" : "alice";
  const full = { ok: true, at: Date.now(), role: { id, kind: "wizard", name, label: name, description: name + " 的职责", cwd: "/w/" + name, model: "m", bornAt: 1, chat: "群G", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
    uid: isBob ? B : A, ledger: true, sessions: [{ sessionId: "s1", start: T0, end: 0, turns: 2, lastTs: T0 + 4000 }], session: "all", all: false, msgs: msgs.map((m) => ({ ...m, roomLabel: m.room === G ? "群G" : DM })), total: 5, rooms: ROOMS, plans: [], schedules: [], stats: undefined,
    charter: { tokens: 1234, at: T0 },
    ...(globalThis.__doing ? { doing: globalThis.__doing } : {}),
    ...(globalThis.__landing ? { landingRoom: globalThis.__landing } : {}),
    ...(globalThis.__debts ? { debts: globalThis.__debts } : {}) };
  if (!card) return full;
  // card=1: 只回名片 (与 shared/chat-http.ts 一致: 不带 msgs / total / rooms / stream)。
  const { msgs: _m, total: _t, rooms: _r, all: _a, ...rest } = full;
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
  // 私聊 room (C 的落点): 只有它自己的行 (夹具原版对任何 room 都回群 G 的那份)。
  if (u.pathname === "/api/room" && u.searchParams.get("room") === DM) {
    const dmMembers = ROOMS[1].members.map((m) => ({ id: m.who.id, kind: m.who.kind, name: m.name, label: m.name, via: m.via, ord: m.ord, since: m.since, host: m.host, lastAt: T0 + 5000 }));
    return send("application/json", JSON.stringify({ ...ROOM, room: ROOMS[1], label: "alice ↔ bob", members: dmMembers, duties: [], createdAt: T0, msgs: msgs.filter((m) => m.room === DM), total: 1 }));
  }
  if (u.pathname === "/api/room") {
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
    if (globalThis.__duties || globalThis.__closedMarks || globalThis.__dutyMarks) return send("application/json", JSON.stringify({ ...ROOM, duties: [...DUTIES, ...(globalThis.__duties || [])],
      msgs: ROOM.msgs.map((m) => ({ ...m, ...((globalThis.__closedMarks || {})[m.id] ? { closed: globalThis.__closedMarks[m.id] } : {}), ...((globalThis.__dutyMarks || {})[m.id] ? { duties: globalThis.__dutyMarks[m.id] } : {}) })) }));
    return send("application/json", JSON.stringify(ROOM));
  }
  if (u.pathname === "/api/wizard" && u.searchParams.get("card") === "1" && globalThis.__cardDelay) { globalThis.__cardReqs = (globalThis.__cardReqs || 0) + 1; return setTimeout(() => send0("application/json", JSON.stringify(wizardOf(u.searchParams.get("role") || "", true))), globalThis.__cardDelay); }
  if (u.pathname === "/api/wizard") {
    const w = wizardOf(u.searchParams.get("role") || "", u.searchParams.get("card") === "1");
    // __landRows: 已落账的人话行 (发话后「轮询到真行」)
    return send("application/json", JSON.stringify(w.msgs && globalThis.__landRows ? { ...w, msgs: [...w.msgs, ...globalThis.__landRows] } : w));
  }
  // P3: 过程在右栏, 数据是结构化的 /api/steps (一步一行); 步骤正文仍走 /api/tool 懒加载。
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
  if (u.pathname === "/api/web/say" && req.method === "POST") {
    let raw = ""; req.on("data", (c) => { raw += c; });
    req.on("end", () => { const b = JSON.parse(raw || "{}"); (globalThis.__says = globalThis.__says || []).push(b); send0("application/json", JSON.stringify({ ok: true, id: "zz" + globalThis.__says.length + ".1" })); });
    return;
  }
  if (u.pathname === "/api/turn") return send("application/json", JSON.stringify({ ok: true, html: '<section class="turn-group" data-key="t:t1">box</section>' }));
  if (u.pathname === "/api/tool") return send("application/json", JSON.stringify({ ok: true, html: "tool" }));
  if (u.pathname === "/api/search") return send("application/json", JSON.stringify(SEARCH(u.searchParams.get("q") || "")));
  // 完整上下文历史: 两个会话 (新 = 120 条, 旧 = 6 条), 带一条被截断的长回复; before 游标 = 行序号 (夹具自己的编码, 与线上的字节偏移无关)。
  if (u.pathname === "/api/transcript") {
    globalThis.__trReqs = (globalThis.__trReqs || []).concat(u.search);
    if (globalThis.__trOff) return send("application/json", JSON.stringify({ ok: true, available: false }));
    const SESS = [{ sid: "bbbb2222-0000", age: 0, current: true, at: T0, size: 52_000 }, { sid: "aaaa1111-0000", age: 1, current: false, at: T0 - 86400000, size: 9000 }];
    const sid = u.searchParams.get("sid") || SESS[0].sid;
    if (u.searchParams.get("at")) return send("application/json", JSON.stringify({ ok: true, item: { at: 1, i: 0, ts: T0, k: u.searchParams.get("i") === "2" ? "tool" : "text", text: u.searchParams.get("i") === "2" ? '{\n  "command": "ls -la"\n}' : "长回复全文 " + "字".repeat(1800) } }));
    const all = sid.startsWith("aaaa")
      ? Array.from({ length: 6 }, (_, i) => ({ at: i, i: 0, ts: T0 - 86400000 + i * 1000, k: i % 2 ? "text" : "user", text: "旧会话第 " + i + " 条" }))
      : [{ at: 0, i: 0, ts: T0, k: "user", text: "", tags: ["charter"] }, { at: 0, i: 1, ts: T0, k: "user", text: "你好" },
         ...Array.from({ length: 117 }, (_, i) => ({ at: i + 1, i: i % 3 === 2 ? 2 : 0, ts: T0 + (i + 1) * 1000, k: i % 3 === 0 ? "user" : i % 3 === 1 ? "text" : "tool", name: i % 3 === 2 ? "Bash" : undefined, text: i === 100 ? "长回复开头 " + "字".repeat(200) : "第 " + i + " 条" + (i % 3 === 2 ? " ls" : ""), ...(i === 100 ? { more: 1806 } : {}) })),
         { at: 200, i: 0, ts: T0 + 200000, k: "result", name: "Bash", id: "x", text: "total 8" }];
    const before = Number(u.searchParams.get("before") || all.length), limit = 60;
    const page = all.slice(Math.max(0, before - limit), before);
    return send("application/json", JSON.stringify({ ok: true, available: true, role: u.searchParams.get("role"), sessions: SESS, sid, items: page, prev: Math.max(0, before - limit), size: 1 }));
  }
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

const css = readFileSync(join(root, "src/web/chat.css"), "utf8");
const enc = encodeURIComponent;
try {
  // ── C: 转发 / 派活 —— 群 G 里的人话行带 fwd 指针, 点了跳到 dm 里被转发后的那一行 ──
  {
    const human = { ...msgs[0], id: "aa000001.1", fwd: [{ id: "bb000002.1", room: DM, roomLabel: "alice ↔ bob", kind: "task", toNames: ["bob"], at: T0 + 5000 }] };
    globalThis.__extraMsgs = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(base + "/role?id=t-ticket&room=" + enc(G), { waitUntil: "load" });
    await page.addStyleTag({ content: css });
    await page.waitForSelector('.rv-msg[data-id="aa000001.1"]', { timeout: 8000 });
    assert.equal(await page.evaluate(() => document.querySelectorAll(".rv-fwdb").length), 0, "没有 fwd 的行不画转发钮");
    await page.close();

    // 重新起一个页面: 服务端给 aa000001.1 挂上 fwd (夹具: 改 ROOM 的第一条)
    msgs[0].fwd = human.fwd;
    const p2 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    p2.on("pageerror", (e) => errs.push(String(e)));
    await p2.goto(base + "/role?id=t-ticket&room=" + enc(G), { waitUntil: "load" });
    await p2.addStyleTag({ content: css });
    await p2.waitForSelector(".rv-fwdb", { timeout: 8000 });
    const fb = await p2.evaluate(() => { const b = document.querySelector(".rv-fwdb"); return { t: b.textContent, qid: b.getAttribute("data-qid"), qroom: b.getAttribute("data-qroom"), turn: b.getAttribute("data-qturn") }; });
    assert.deepEqual(fb, { t: "bob派活", qid: "bb000002.1", qroom: DM, turn: "1" }, "转发钮: 去处 + 指针");
    await p2.screenshot({ path: process.env.WZ_SHOT_DIR ? join(process.env.WZ_SHOT_DIR, "c-fwd-chip.png") : "/dev/null" }).catch(() => {});
    await p2.click(".rv-fwdb");
    await p2.waitForFunction((id) => { const r = document.querySelector('.rv-msg[data-id="' + id + '"]'); return r && r.classList.contains("hit"); }, "bb000002.1", { timeout: 8000 });
    const landed = await p2.evaluate(() => ({ title: document.querySelector(".rv-ttl")?.textContent || "", url: location.search }));
    assert.ok(/alice|bob/.test(landed.title), "跳进了 dm room: " + landed.title);
    assert.ok(landed.url.includes(enc(DM)), "地址栏跟着换成 dm room");
    await p2.screenshot({ path: process.env.WZ_SHOT_DIR ? join(process.env.WZ_SHOT_DIR, "c-fwd-landed.png") : "/dev/null" }).catch(() => {});

    // wizard 页: 私聊行在自己 room 之外带 ↗, 点了同样落到那一行
    const p3 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    p3.on("pageerror", (e) => errs.push(String(e)));
    await p3.goto(base + "/role?id=t-ticket&role=" + enc("chat:wrG#worker") + "&room=", { waitUntil: "load" });
    await p3.addStyleTag({ content: css });
    await p3.waitForSelector(".rv-pjump", { timeout: 8000 });
    await p3.screenshot({ path: process.env.WZ_SHOT_DIR ? join(process.env.WZ_SHOT_DIR, "c-wizard-page.png") : "/dev/null" }).catch(() => {});
    assert.equal(await p3.evaluate(() => document.querySelector(".rv-pjump").getAttribute("data-qroom")), DM);
    // 不用 locator.click: 鼠标移上去会弹出行的 hover 工具条 (既有设计, 压在头行上沿), 盖住小图标的中心点。
    await p3.evaluate(() => document.querySelector(".rv-pjump").click());
    await p3.waitForFunction(() => document.querySelector(".rv-msg.hit"), null, { timeout: 8000 });
    assert.ok((await p3.evaluate(() => location.search)).includes(enc(DM)), "↗ 跳进 dm room");
    await p3.close();
    await p2.close();
    delete msgs[0].fwd;
    assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
  }

  // ── B: 完整上下文历史 —— 名片「上下文」钮 → 浮层时间线 / 翻页 / 展开 / 旧会话 / 不可用降级 ──
  {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(base + "/role?id=t-ticket&role=" + enc("chat:wrG#guide") + "&room=", { waitUntil: "load" });
    await page.addStyleTag({ content: css });
    await page.waitForSelector("#rb-ctx", { timeout: 8000 });
    await page.click("#rb-ctx");
    await page.waitForSelector(".tlv .tl-it", { timeout: 8000 });
    const first = await page.evaluate(() => ({
      n: document.querySelectorAll(".tlv .tl-it").length,
      opts: [...document.querySelectorAll(".tl-sess option")].map((o) => o.textContent),
      older: !!document.querySelector("[data-tl-older]"),
      atBottom: (() => { const b = document.querySelector(".tl-body"); return b.scrollHeight - b.scrollTop - b.clientHeight < 4; })(),
      last: document.querySelector(".tlv .tl-it:last-child")?.textContent || "",
    }));
    assert.equal(first.n, 60, "只给最新一页");
    assert.ok(first.older && first.atBottom, "有「更早」钮, 视口在底部");
    assert.ok(/当前 · bbbb2222/.test(first.opts[0]) && /往前第 1 个 · aaaa1111/.test(first.opts[1]), "会话下拉: 当前 + 旧会话: " + first.opts.join(" | "));
    assert.ok(/total 8/.test(first.last), "最后一项是最新的");
    await page.screenshot({ path: process.env.WZ_SHOT_DIR ? join(process.env.WZ_SHOT_DIR, "b-timeline.png") : "/dev/null" }).catch(() => {});

    // 翻页: 滚到顶、以首条为锚点, 点「更早」→ 条数涨、锚点在视口里没动 (新页接在它上面, 不把人弹走)
    const before = await page.evaluate(() => { const b = document.querySelector(".tl-body"); b.scrollTop = 0; const it = b.querySelector(".tl-it"); return { n: b.querySelectorAll(".tl-it").length, top: it.getBoundingClientRect().top, txt: it.textContent }; });
    await page.evaluate(() => document.querySelector("[data-tl-older]").click());
    await page.waitForFunction((n) => document.querySelectorAll(".tlv .tl-it").length > n, before.n, { timeout: 8000 });
    const after = await page.evaluate((txt) => { const it = [...document.querySelectorAll(".tlv .tl-it")].find((x) => x.textContent === txt); return it ? it.getBoundingClientRect().top : null; }, before.txt);
    assert.ok(after !== null && Math.abs(after - before.top) < 3, "翻页后原来的首条没动: " + before.top + " → " + after);
    assert.equal(await page.evaluate(() => document.querySelectorAll(".tlv .tl-it").length), 120 - 0, "两页接起来 = 全部 (无重复)");
    const endState = await page.evaluate(() => ({ older: !!document.querySelector("[data-tl-older]"), end: /会话开头/.test(document.querySelector(".tl-body").textContent), head: document.querySelector(".tl-body").textContent.slice(0, 80) }));
    assert.ok(!endState.older && endState.end, "翻到头: 「会话开头」 " + JSON.stringify(endState));
    assert.ok(await page.evaluate(() => /charter/.test(document.querySelector(".tl-it .rv-chip")?.textContent || "") && !/你是 corps/.test(document.querySelector(".tl-body").textContent)), "charter 折成标签, 不铺原文");

    // 展开: 被截断的长文 → 取全文; tool → 入参全文
    await page.click('[data-tl-more]');
    await page.waitForFunction(() => /长回复全文 字{1800}/.test(document.querySelector(".tl-body").textContent) && !document.querySelector("[data-tl-more]"), null, { timeout: 8000 });
    await page.click("[data-tl-tool]");
    await page.waitForFunction(() => /"command": "ls -la"/.test(document.querySelector("pre.tl-tx")?.textContent || ""), null, { timeout: 8000 });

    // 旧会话
    await page.selectOption(".tl-sess", { index: 1 });
    await page.waitForFunction(() => /旧会话第 5 条/.test(document.querySelector(".tl-body").textContent), null, { timeout: 8000 });
    assert.equal(await page.evaluate(() => document.querySelectorAll(".tlv .tl-it").length), 6);
    assert.ok((globalThis.__trReqs || []).some((q) => q.includes("sid=aaaa1111-0000")), "旧会话按 sid 请求");

    // Esc 关闭; 再开 = 回最新会话
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => !!document.querySelector(".tlv")), false, "Esc 关浮层");

    // 降级: 读口不可用
    globalThis.__trOff = true;
    await page.click("#rb-ctx");
    await page.waitForFunction(() => /此处不可用/.test(document.querySelector(".tlv .tl-body")?.textContent || ""), null, { timeout: 8000 });
    await page.keyboard.press("Escape");
    globalThis.__trOff = false;

    // 窄屏: 浮层铺满, 会话下拉另起一行
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.querySelector("#rb-ctx") && document.querySelector("#rb-ctx").click());
    await page.waitForSelector(".tlv .tl-it", { timeout: 8000 }).catch(() => {});
    await page.screenshot({ path: process.env.WZ_SHOT_DIR ? join(process.env.WZ_SHOT_DIR, "b-mobile.png") : "/dev/null" }).catch(() => {});
    assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
    await page.close();
  }
  console.log("ctx-jump.dom ok");
} finally {
  await browser.close();
  server.close();
}
