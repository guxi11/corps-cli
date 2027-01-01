// rolepage 进展树: 一棵树里每位成员只占一行, 位置取最新的依赖边 (人报: 成员给自己派的 plan 步骤在它自己那一行下又长出一行它)。
// 起本地 http 服务 (最小 fixture + 真实 web/chat.js), 不碰线上 daemon / svr。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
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
  console.log("list-tree-sole.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const CSS = readFileSync(join(root, "src", "web", "chat.css"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const uid = (n) => "w" + String(n).padStart(12, "0");
const [A, B, C, D, E, F] = [1, 2, 3, 4, 5, 6].map(uid);
const ROLE = "w-test#lord";
const T = "chat:topic", X = "adhoc:bc", Y = "adhoc:dc";
const T0 = Date.now() - 60_000;
const roomDef = (id) => ({ id, kind: id === T ? "wecom-group" : "adhoc", transport: id === T ? "wecom" : undefined, kindLabel: "群", kindShort: "群", title: id === T ? "多部署" : "临时", bound: id === T, host: { kind: "wizard", id: A }, members: [], openDuties: 1, last: { at: T0, preview: "p", author: { kind: "human", id: "z" } } });
const EMO = { [A]: "🦋", [B]: "🦓", [C]: "🐸", [D]: "🦊", [E]: "🐼", [F]: "🐯" };
const node = (u) => ({ target: u === A ? ROLE : "t#" + u, kind: "wizard", uid: u, name: "m" + u.slice(-1), label: EMO[u], base: T, tag: "x", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] });
const world = () => ({
  ok: true, at: Date.now(), base: T, self: ROLE, rooms: [roomDef(T), roomDef(X), roomDef(Y)], uidTargets: Object.fromEntries([A, B, C, D, E, F].map((u) => [u, node(u).target])),
  nodes: [A, B, C, D, E, F].map(node), plans: [], schedules: [], chatNames: {}, names: Object.fromEntries([A, B, C, D, E, F].map((u) => [u, "m" + u.slice(-1)])), humanNames: {}, degraded: false,
});
const w = (id) => ({ kind: "wizard", id });
const card = (key, holder, asker, forMsg, dt, room = T) => ({ key, msg: key, room, holder: w(holder), holderName: "", asker, askerName: "", ...(forMsg ? { for: forMsg } : {}), title: key, openedAt: T0 + dt, blocker: "running", column: "open" });
const nd = (c, children = []) => ({ card: c, children, summary: "running", descendants: children.length, closed: 0 });
// r1 (A) 下:
//  - B 自派两步 s3 / s4 (for = B 自己那条 c2): 修前 B 行下又挂一行 B; s4 再派 C (t+30)
//  - D 也派 C (t+40, 更新): C 只挂在 D 下, 行的 room / 已完成键取 D 派的那张 (c7 @ Y), 不取更早的 c5 @ X
//  - E → F → E (F 反问回 E, t+50 最新): 收「F → E」, F 改挂顶层, E 在 F 下, 不成环
const tree = () => ({
  roots: [nd(card("r1", A, { kind: "human", id: "z" }, "", 0), [
    nd(card("c2", B, w(A), "r1", 0), [nd(card("s3", B, w(B), "c2", 10)), nd(card("s4", B, w(B), "c2", 20), [nd(card("c5", C, w(B), "s4", 30, X))])]),
    nd(card("c6", D, w(A), "r1", 5), [nd(card("c7", C, w(D), "c6", 40, Y))]),
    nd(card("c8", E, w(A), "r1", 1), [nd(card("c9", F, w(E), "c8", 2), [nd(card("c10", E, w(F), "c9", 50))])]),
  ])], total: 1, counts: {},
});
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json({ ok: true, at: Date.now(), room: roomDef(T), label: "多部署", members: [], duties: [], createdAt: T0, msgs: [], total: 0 });
  if (u.pathname === "/api/wizard") return json({ ok: true, at: Date.now(), role: { id: ROLE, kind: "wizard", name: "m1", label: "🦋", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false }, uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, all: false, msgs: [], total: 0, rooms: [roomDef(T), roomDef(X), roomDef(Y)] });
  if (u.pathname === "/api/web/me") return json({ ok: false });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/steps") return json({ ok: true, turn: "", line: "", live: false, steps: [] });
  if (u.pathname === "/api/search") return json({ ok: true, q: "", rooms: [], members: [], msgs: [], msgTotal: 0 });
  if (u.pathname === "/api/duties") return json({ ok: true, at: Date.now(), tree: tree(), columns: { overdue: { total: 0, cards: [] }, open: { total: 0, cards: [] }, done: { total: 0, cards: [] }, dropped: { total: 0, cards: [] }, stale: { total: 0, cards: [] } } });
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ channel: "chrome", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }).catch(() => chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }));
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".ci.kid", { timeout: 10000 });
  const keys = await page.evaluate(() => [...document.querySelectorAll(".ci.kid")].map((e) => e.getAttribute("data-k")));
  const k = (...us) => [T, ...us.map((u) => "wizard:" + u)].join(">");
  assert.deepEqual(keys.slice().sort(), [k(B), k(D), k(D, C), k(F), k(F, E)].sort(), "每位成员一行, 位置取最新依赖边: " + JSON.stringify(keys));
  const cRow = await page.evaluate((key) => { const e = [...document.querySelectorAll(".ci.kid")].find((x) => x.getAttribute("data-k") === key); return e && { dkey: e.getAttribute("data-dkey"), rooms: e.getAttribute("data-rooms") }; }, k(D, C));
  assert.ok(cRow && cRow.dkey.endsWith(" » " + Y), "C 行的 room / 已完成键跟收下的那条边 (D 派的 c7 @ Y), 不是更早别的父派的 c5 @ X: " + JSON.stringify(cRow));
  assert.deepEqual(errs, [], "页面无 JS 报错");
  await ctx.close();
  console.log("list-tree-sole.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
