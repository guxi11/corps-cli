// rolepage 成员状态: 刚创建 / 启动中 (服务端 starting) 不能画成「休眠」; 真正的休眠 (pane 不在、有过会话) 保持休眠。
// 列表行 (BK starting → 启动中) + 关系图节点 (st-starting) + 成员栏 (启动中) 同口径。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) {
  console.log("member-starting.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0"), B = "w" + "2".padStart(12, "0"), C = "w" + "3".padStart(12, "0");
const G = "chat:wrG4";
const GUIDE = "chat:wrG4#guide", DAVE = "chat:wrG4#dave", CAROL = "chat:wrG4#carol";
const T0 = Date.now() - 60_000;
const who = (kind, id) => ({ kind, id });
const roomMembers = [
  { who: who("wizard", A), name: "alice", via: "founder", since: 1, ord: 1, host: true },
  { who: who("wizard", B), name: "dave", via: "spawn", since: 2, ord: 2, host: false },
  { who: who("wizard", C), name: "carol", via: "invite", since: 3, ord: 3, host: false },
  { who: who("human", "U1"), name: "张三", via: "invite", since: 4, ord: 4, host: false },
];
const ROOM_DEF = { id: G, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "新会话群", summary: "", bound: true, host: who("wizard", A), members: roomMembers, openDuties: 3, last: { seq: 3, at: T0 + 2000 } };
const world = () => ({
  ok: true, at: Date.now(), base: G, self: GUIDE, rooms: [ROOM_DEF], uidTargets: { [A]: GUIDE, [B]: DAVE, [C]: CAROL },
  nodes: [
    { target: GUIDE, kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群", cwd: "/w", busy: false, alive: true, known: true, lastTs: T0 + 1000, rels: [DAVE, CAROL] },
    { target: DAVE, kind: "wizard", uid: B, name: "dave", label: "dave", base: G, tag: "dave", chat: "群", cwd: "/w", busy: false, alive: false, starting: true, known: true, bornAt: T0, lastTs: T0, rels: [GUIDE] },
    { target: CAROL, kind: "wizard", uid: C, name: "carol", label: "carol", base: G, tag: "carol", chat: "群", cwd: "/w", busy: false, alive: false, known: true, lastTs: T0 - 3600_000, rels: [GUIDE] },
  ],
  plans: [], schedules: [], chatNames: { [G]: "新会话群" }, names: { [A]: "alice", [B]: "dave", [C]: "carol" }, humanNames: { "human:U1": "张三" }, degraded: false,
});
const card = (holder, holderName, title, blocker) => ({
  key: "k:" + holderName, msg: "g." + holderName, seq: 2, room: G, roomLabel: "新会话群", kind: "ask",
  asker: who("wizard", A), askerName: "alice", holder: who("wizard", holder), holderName, summary: title, title,
  blocker, openedAt: T0 + 1000, idleMs: 1000,
});
const tree = {
  roots: [{
    card: { key: "k:g", msg: "g.root", seq: 1, room: G, roomLabel: "新会话群", kind: "human", asker: who("human", "U1"), askerName: "张三", holder: who("wizard", A), holderName: "alice", summary: "主持对话", title: "主持对话", blocker: "idle", openedAt: T0, idleMs: 1000 },
    children: [
      { card: card(B, "dave", "新会话第一件", "starting"), children: [], summary: "starting", descendants: 0, closed: 0 },
      { card: card(C, "carol", "老会话休眠", "cold"), children: [], summary: "cold", descendants: 0, closed: 0 },
    ],
    summary: "cold", descendants: 2, closed: 0,
  }],
  total: 3, counts: { human: 0, approval: 0, cold: 1, idle: 0, peer: 0, running: 0, starting: 1, stale: 0, done: 0, dropped: 0 },
};
const msgs = [{ id: "g.1", seq: 1, room: G, author: who("human", "U1"), authorName: "张三", kind: "say", text: "开始聊", at: T0, origin: "inbound" }];
const roomResp = () => ({
  ok: true, at: Date.now(), room: ROOM_DEF, label: ROOM_DEF.title,
  members: roomMembers.map((m) => ({ id: m.who.id, kind: m.who.kind, name: m.name, label: m.name, via: m.via, ord: m.ord, since: m.since, host: m.host, ...(m.who.kind === "wizard" ? { alive: m.who.id === A, busy: false, ...(m.who.id === B ? { starting: true } : {}) } : {}) })),
  duties: [], createdAt: T0, msgs, total: msgs.length,
});
const wizardOf = (role) => ({
  ok: true, at: Date.now(), role: { id: role || GUIDE, kind: "wizard", name: "alice", label: "alice", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
  uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, charters: {}, all: false, msgs: [], total: 0, rooms: [ROOM_DEF],
});
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json(roomResp());
  if (u.pathname === "/api/wizard") return json(wizardOf(u.searchParams.get("role") || ""));
  if (u.pathname === "/api/charter") return json({ ok: true, role: GUIDE, at: T0 + 960, tokens: 1234, sections: [] });
  if (u.pathname === "/api/duties") return json({ ok: true, at: Date.now(), tree, columns: {}, loaded: 1, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: true, who: { id: "U1", name: "张三", transport: "wecom" }, rooms: [G], anyAgent: true, perMinute: 20 });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/steps") return json({ ok: true, turn: "", line: "", live: false, steps: [] });
  if (u.pathname === "/api/search") return json({ ok: true, q: "", rooms: [], members: [], msgs: [], msgTotal: 0 });
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(GUIDE) + "&room=" + encodeURIComponent(G), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".ci.kid", { timeout: 10000 });
  await page.waitForTimeout(300);
  const rows = await page.evaluate(() => [...document.querySelectorAll(".ci.kid")].map((e) => ({
    text: e.innerText.replace(/\n/g, " | "), pv: (e.querySelector(".pv") || {}).textContent || "",
    bk: [...e.querySelectorAll(".ci-bk")].map((x) => x.className.replace("ci-bk", "").trim()),
  })));
  const dave = rows.find((r) => r.text.includes("dave"));
  const carol = rows.find((r) => r.text.includes("carol"));
  assert.ok(dave && carol, "两行成员行都在: " + JSON.stringify(rows));
  assert.equal(dave.pv.trim(), "启动中", "新会话 (starting) 显示启动中, 不是休眠: " + JSON.stringify(dave));
  assert.ok(!/休眠/.test(dave.text), "新会话不出现休眠: " + dave.text);
  assert.deepEqual(dave.bk, ["starting"], "状态点按 starting 着色: " + JSON.stringify(dave.bk));
  assert.equal(carol.pv.trim(), "休眠", "真休眠 (pane 不在、有过会话) 仍显示休眠: " + JSON.stringify(carol));
  assert.deepEqual(carol.bk, ["cold"], "真休眠点仍是 cold: " + JSON.stringify(carol.bk));

  await page.waitForSelector(".gs-mem", { timeout: 5000 }).catch(() => {});
  const members = await page.evaluate(() => [...document.querySelectorAll("#gside .gs-row")].map((e) => e.innerText.replace(/\n/g, " | ")));
  const md = members.find((t) => t.includes("dave")), mc = members.find((t) => t.includes("carol"));
  if (md) assert.ok(/启动中/.test(md) && !/休眠/.test(md), "成员栏 dave = 启动中: " + md);
  if (mc) assert.ok(/休眠/.test(mc), "成员栏 carol = 休眠: " + mc);

  await page.click('[data-nav="graph"]');
  await page.waitForSelector(".rv-person", { timeout: 5000 });
  await page.waitForTimeout(200);
  const cls = await page.evaluate(() => {
    const g = (n) => (document.querySelector('.rv-person[data-node="' + n + '"]') || {}).className || "";
    const du = (n) => { const e = document.querySelector('.rv-person[data-node="' + n + '"]'); return e ? String(e.getAttribute("class")) : ""; };
    return { dave: du("chat:wrG4#dave"), carol: du("chat:wrG4#carol") };
  });
  assert.match(cls.dave, /st-starting/, "图节点: 启动中 = st-starting: " + cls.dave);
  assert.ok(!/st-asleep/.test(cls.dave), "图节点: 新会话不是 st-asleep: " + cls.dave);
  assert.match(cls.carol, /st-asleep/, "图节点: 真休眠仍是 st-asleep: " + cls.carol);
  assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join("; "));
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
console.log("member-starting.dom ok");
