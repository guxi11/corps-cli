// web 会话发首条消息后侧栏 chatitem 立即按这一行更新 (预览 / 时间 / 排序), 不等 /api/world; 滞后回包不盖回, 账本追上后以账本为准。
// 起本地 http 服务 (最小 fixture + 真实 web/chat.js), 不碰线上 daemon / svr。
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
  console.log("web-say-side.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0"), B = "w" + "2".padStart(12, "0");
const WEB = "web:U1|" + A, G = "chat:wrG";
const T0 = Date.now() - 60_000;
const mem = (id, name) => ({ who: { kind: "wizard", id }, name, via: "founder", since: 1, ord: 1, host: true });
const human = { who: { kind: "human", id: "U1" }, name: "张三", via: "inbound", since: 2, ord: 2, host: false };
// 群 G 有一条较新的话; WEB = 刚建好的 web 会话 (还没有消息, 侧栏排在最后)。
// world 一直回这份 (模拟滞后 / 在途的旧回包): 侧栏要靠 say 回包自己改写, 不等它。
const ROOMS = {
  [G]: { id: G, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "群G", bound: true, host: { kind: "wizard", id: B }, members: [mem(B, "bob")], openDuties: 0, last: { seq: 3, at: T0 + 5000, author: { kind: "wizard", id: B }, authorName: "bob", preview: "群里较新的一句" } },
  [WEB]: { id: WEB, kind: "web", transport: "web", kindLabel: "web", kindShort: "web", title: "新会话", bound: false, host: { kind: "wizard", id: A }, members: [mem(A, "alice"), human], openDuties: 0 },
};
let landed = null;   // 账本追上之后 world 带的那一行 last
const world = () => ({
  ok: true, at: Date.now(), base: G, self: "chat:wrG#a", rooms: [ROOMS[G], landed ? { ...ROOMS[WEB], last: landed } : ROOMS[WEB]], uidTargets: { [A]: "chat:wrG#a", [B]: "chat:wrG#b" },
  nodes: [A, B].map((uid, i) => ({ target: "chat:wrG#" + "ab"[i], kind: "wizard", uid, name: ["alice", "bob"][i], label: ["alice", "bob"][i], base: G, tag: "ab"[i], chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0, rels: [] })),
  plans: [], schedules: [], chatNames: { [G]: "群G" }, names: { [A]: "alice", [B]: "bob" }, humanNames: { U1: "张三" }, degraded: false,
});
const roomResp = (id) => ({ ok: true, at: Date.now(), room: ROOMS[id] || ROOMS[G], label: (ROOMS[id] || ROOMS[G]).title,
  members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }], duties: [], createdAt: T0, msgs: [], total: 0 });
const wizardOf = (role, card) => ({
  ok: true, at: Date.now(), role: { id: role || "chat:wrG#a", kind: "wizard", name: "alice", label: "alice", description: "", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
  uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null,
  ...(card ? {} : { all: false, msgs: [], total: 0, rooms: Object.values(ROOMS) }),
});
const SAY_AT = Date.now();
const says = [];
let worldCalls = 0;
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") { worldCalls++; return json(world()); }
  if (u.pathname === "/api/room") return json(roomResp(u.searchParams.get("room") || ""));
  if (u.pathname === "/api/wizard") return json(wizardOf(u.searchParams.get("role") || "", u.searchParams.get("card") === "1"));
  if (u.pathname === "/api/duties") return json({ ok: true, tree: { roots: [], total: 0 }, columns: [], loaded: 0, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: true, who: { id: "U1", name: "张三", transport: "web" }, rooms: [G, WEB], anyAgent: true, perMinute: 20 });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/web/say" && req.method === "POST") {
    let raw = ""; req.on("data", (c) => { raw += c; });
    req.on("end", () => { says.push(JSON.parse(raw || "{}")); json({ ok: true, id: "ww.1", at: SAY_AT, seq: 1 }); });
    return;
  }
  if (u.pathname === "/api/steps") return json({ ok: true, turn: "", line: "", live: false, steps: [] });
  if (u.pathname === "/api/search") return json({ ok: true, q: "", rooms: [], members: [], msgs: [], msgTotal: 0 });
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const shotLibsOf = (brand) => join(process.env.HOME ?? "", ".cache", brand + "-shot-libs", "root", "usr", "lib", "x86_64-linux-gnu");
const shotLibs = ["corps", "wezard"].map(shotLibsOf).find(existsSync) ?? shotLibsOf("corps");
const launchOpts = existsSync(shotLibs)
  ? { env: { ...process.env, LD_LIBRARY_PATH: [shotLibs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") }, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }
  : { args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] };
const browser = await chromium.launch({ channel: "chrome", ...launchOpts }).catch(() => chromium.launch(launchOpts));
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#a") + "&room=" + encodeURIComponent(WEB), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length >= 2 && document.querySelector(".wc-form") && !document.querySelector(".wc-form").hidden, null, { timeout: 10000 });
  const side = () => page.evaluate(() => [...document.querySelectorAll(".ci.top")].map((e) => [e.getAttribute("data-room"), ((e.querySelector(".pv") || {}).textContent || "").trim()]));
  const before = await side();
  assert.deepEqual(before.map((x) => x[0]), [G, WEB], "发话前: 新 web 会话没有消息, 排在群 G 之后: " + JSON.stringify(before));
  const calls0 = worldCalls;
  const ta = page.locator("#web-composer textarea");
  await ta.fill("第一条消息 你好");
  await ta.press("Enter");
  await page.waitForFunction((w) => { const e = document.querySelector(".ci.top"); return e && e.getAttribute("data-room") === w; }, WEB, { timeout: 1500 });
  const after = await side();
  assert.equal(says.length, 1, "发出了一次");
  assert.deepEqual(after[0], [WEB, "第一条消息 你好"], "say 回包一到: 新会话立即排到最上、预览 = 这条消息 (不等 world): " + JSON.stringify(after));
  await page.waitForTimeout(300);
  assert.ok(worldCalls > calls0, "发话后立即补拉一次 world 对齐账本");
  // 滞后的 world (仍没有这一行) 不把它盖回去
  await page.waitForTimeout(6500);
  assert.deepEqual((await side())[0], [WEB, "第一条消息 你好"], "滞后的 world 回包不把侧栏盖回旧状态: " + JSON.stringify(await side()));
  // 账本追上: world 带真 last, 以它为准 (乐观值作废)
  landed = { seq: 1, at: SAY_AT, author: { kind: "human", id: "U1" }, authorName: "张三", preview: "第一条消息 你好 (账本)" };
  await page.waitForFunction((w) => { const e = document.querySelector('.ci.top[data-room="' + w + '"] .pv'); return e && /账本/.test(e.textContent); }, WEB, { timeout: 8000 });
  assert.equal((await side())[0][0], WEB, "账本对齐后仍排在最上");
  assert.deepEqual(errs, [], "页面无脚本错误");
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
console.log("web-say-side.dom ok");
