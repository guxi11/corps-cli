// rolepage 列表顶层会话行: 领主是「我」的分身 (tag=me) 时用主人首字 + 金底圆角方块, 普通领主仍是领地头像 (按工作区), 不误伤。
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
  console.log("list-tree-me-top.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const CSS = readFileSync(join(root, "src", "web", "chat.css"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0"), ME = "w" + "2".padStart(12, "0");
const ROLE = "w-test#guide", MEROLE = "user:~" + Buffer.from("feishu:ou_abc").toString("base64url") + "#me";
const T = "chat:topic", M = "chat:mine";
const T0 = Date.now() - 60_000;
const roomDef = (id) => ({ id, kind: "wecom-group", transport: "wecom", kindLabel: "群", kindShort: "群", title: id === T ? "普通群" : "我的分身对话", bound: true, host: { kind: "wizard", id: id === T ? A : ME }, members: [], openDuties: 1, last: { at: T0, preview: "p", author: { kind: "human", id: "z" } } });
const node = (target, uid, name, label, cwd, extra = {}) => ({ target, kind: "wizard", uid, name, label, base: T, tag: "x", chat: "群", cwd, busy: false, alive: true, lastTs: T0 + 1000, rels: [], ...extra });
const world = () => ({
  ok: true, at: Date.now(), base: T, self: ROLE, rooms: [roomDef(T), roomDef(M)], uidTargets: { [A]: ROLE, [ME]: MEROLE },
  nodes: [node(ROLE, A, "corps-45", "🦋", "/home/u/proj/wezard", { tag: "guide" }), node(MEROLE, ME, "me-z", "🦊", "/home/u/.corps", { tag: "me", base: MEROLE.replace(/#me$/, "") })],
  plans: [], schedules: [], chatNames: {}, names: { [A]: "corps-45", [ME]: "me-z", "feishu:ou_abc": "Kay" }, humanNames: {}, degraded: false,
});
const human = { kind: "human", id: "z" };
const rootNode = (key, room, holder, title) => ({ card: { key, msg: key, room, holder: { kind: "wizard", id: holder }, holderName: "", asker: human, askerName: "", title, openedAt: T0, blocker: "running", column: "open" }, children: [], summary: "running", descendants: 0, closed: 0 });
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json({ ok: true, at: Date.now(), room: roomDef(T), label: "普通群", members: [], duties: [], createdAt: T0, msgs: [], total: 0 });
  if (u.pathname === "/api/wizard") return json({ ok: true, at: Date.now(), role: { id: ROLE, kind: "wizard", name: "corps-45", label: "🦋", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false }, uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, all: false, msgs: [], total: 0, rooms: [roomDef(T), roomDef(M)] });
  if (u.pathname === "/api/web/me") return json({ ok: false });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/steps") return json({ ok: true, turn: "", line: "", live: false, steps: [] });
  if (u.pathname === "/api/search") return json({ ok: true, q: "", rooms: [], members: [], msgs: [], msgTotal: 0 });
  if (u.pathname === "/api/duties") return json({ ok: true, at: Date.now(), tree: { roots: [rootNode("rA", T, A, "普通任务"), rootNode("rM", M, ME, "分身任务")], total: 2, counts: {} }, columns: { overdue: { total: 0, cards: [] }, open: { total: 0, cards: [] }, done: { total: 0, cards: [] }, dropped: { total: 0, cards: [] }, stale: { total: 0, cards: [] } } });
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
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 2, null, { timeout: 10000 });
  await page.addStyleTag({ content: CSS });
  const top = (room) => page.locator('.ci.top[data-room="' + room + '"] > .av.lord');
  // 普通领主: 领地头像 (按工作区末段 wezard), 不带 me 标记
  assert.equal(await page.locator('.ci.top[data-room="' + T + '"] > .av.lord.av-me').count(), 0, "普通领地行不被误伤");
  assert.match(await top(T).innerText(), /wezard/, "普通领地行仍画领地名 (wezard)");
  // me 分身持有的顶层: 主人名首字 + 金底圆角方块, 不再是领地头像 (.corps)
  const me = top(M);
  assert.equal(await page.locator('.ci.top[data-room="' + M + '"] > .av.lord.av-me').count(), 1, "me 顶层行用 me 头像");
  assert.equal((await me.innerText()).trim(), "K", "首字取自主人名 (Kay), 不是领地名 .corps");
  assert.equal(await me.locator(".tx").count(), 0, "不再有领地文字排版");
  const css = await me.evaluate((e) => { const c = getComputedStyle(e); return { bg: c.backgroundColor, r: c.borderTopLeftRadius, color: c.color, w: c.width }; });
  assert.equal(css.bg, "rgb(242, 176, 30)", "金底: " + JSON.stringify(css));
  assert.equal(css.color, "rgb(255, 255, 255)", "白字");
  assert.equal(css.r, "10px", "圆角矩形 (不是圆形), 与领地头像同尺寸同圆角: " + JSON.stringify(css));
  assert.equal(css.w, (await top(T).evaluate((e) => getComputedStyle(e).width)), "与领地头像同宽");
  assert.deepEqual(errs, [], "页面无 JS 报错");
  await ctx.close();
  console.log("list-tree-me-top.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
