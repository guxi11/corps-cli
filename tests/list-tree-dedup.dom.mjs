// rolepage 进展树: 同一棵子树不重复画 (顶层 room 里持有人 ≠ 顶层持有人的根, 它的下游只出现在它自己那一行下) + 「我」分身用主人首字头像。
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
  console.log("list-tree-dedup.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const CSS = readFileSync(join(root, "src", "web", "chat.css"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0"), ME = "w" + "2".padStart(12, "0"), C = "w" + "3".padStart(12, "0");
const ROLE = "w-test#guide";
const T = "chat:topic", X = "adhoc:x1";
const T0 = Date.now() - 60_000;
const enc = Buffer.from("feishu:ou_abc").toString("base64url");
const roomDef = (id) => ({ id, kind: id === T ? "wecom-group" : "adhoc", transport: id === T ? "wecom" : undefined, kindLabel: "群", kindShort: "群", title: id === T ? "宪章瘦身" : "临时", bound: id === T, host: { kind: "wizard", id: A }, members: [], openDuties: 1, last: { at: T0, preview: "p", author: { kind: "human", id: "z" } } });
const node = (target, uid, name, label, extra = {}) => ({ target, kind: "wizard", uid, name, label, base: T, tag: "x", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [], ...extra });
const world = () => ({
  ok: true, at: Date.now(), base: T, self: ROLE, rooms: [roomDef(T), roomDef(X)], uidTargets: { [A]: ROLE, [ME]: "user:~" + enc + "#me", [C]: "t#carol" },
  nodes: [node(ROLE, A, "corps-45", "🦋", { tag: "guide" }), node("user:~" + enc + "#me", ME, "me-z", "🦊", { tag: "me", base: "user:~" + enc }), node("t#carol", C, "Carol", "🐸")],
  plans: [], schedules: [], chatNames: {}, names: { [A]: "corps-45", [ME]: "me-z", [C]: "Carol", "feishu:ou_abc": "Kay" }, humanNames: {}, degraded: false,
});
const card = (key, room, holder, asker, forMsg, title, extra = {}) => ({ key, msg: key, room, holder: { kind: "wizard", id: holder }, holderName: "", asker, askerName: "", ...(forMsg ? { for: forMsg } : {}), title, openedAt: T0, blocker: "running", column: "open", ...extra });
const nd = (c, children = []) => ({ card: c, children, summary: "running", descendants: children.length, closed: 0 });
const human = { kind: "human", id: "z" };
// 服务端的树本来就没有重复: r17 (me-z) → c18 (corps-45) → c22 (Carol); r1 是顶层持有人 corps-45 自己的根。
const tree = () => ({
  roots: [
    nd(card("r17", T, ME, human, "", "问题17"), [nd(card("c18", T, A, { kind: "wizard", id: ME }, "r17", "派给45"), [nd(card("c22", X, C, { kind: "wizard", id: A }, "c18", "青蛙任务", { topRoom: T }))])]),
    nd(card("r1", T, A, human, "", "要求1")),
  ], total: 2, counts: {},
});
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json({ ok: true, at: Date.now(), room: roomDef(T), label: "宪章瘦身", members: [], duties: [], createdAt: T0, msgs: [], total: 0 });
  if (u.pathname === "/api/wizard") return json({ ok: true, at: Date.now(), role: { id: ROLE, kind: "wizard", name: "corps-45", label: "🦋", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false }, uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, all: false, msgs: [], total: 0, rooms: [roomDef(T), roomDef(X)] });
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
  await page.waitForSelector(".ci.top", { timeout: 10000 });
  await page.waitForSelector(".ci.kid", { timeout: 10000 });
  await page.addStyleTag({ content: CSS });
  const kids = await page.evaluate(() => [...document.querySelectorAll(".ci.kid")].map((e) => ({ av: e.querySelector(".av.mem")?.textContent, me: !!e.querySelector(".av.mem.av-me"), txt: e.innerText })));
  // 顶层 corps-45 → me-z → corps-45 → Carol: 3 个成员行, Carol 只画一次 (修前顶层下还有一份 corps-45 → Carol)
  assert.equal(kids.length, 3, "成员行 3 个 (me-z / corps-45 / Carol): " + JSON.stringify(kids));
  assert.equal(kids.filter((k) => k.av === "🐸").length, 1, "Carol 只出现一次");
  assert.equal(kids.filter((k) => k.av === "🦋").length, 1, "corps-45 的成员行只出现一次");
  // me 分身: 主人名 (名册里 feishu:ou_abc = Kay) 首字 + 所属领主的领地色圆角方块 (副本行一律用领主色, 不再金底); 其他成员仍是名册 emoji
  const mine = kids.filter((k) => k.me);
  assert.equal(mine.length, 1, "只有 me 分身用主人头像");
  assert.equal(mine[0].av, "K", "首字取自主人名 (Kay), 不是随机动物 emoji");
  assert.deepEqual(kids.filter((k) => !k.me).map((k) => k.av).sort(), ["🐸", "🦋"].sort(), "其他成员头像不变");
  const css = await page.locator(".ci.kid .av.mem.av-me").evaluate((e) => { const c = getComputedStyle(e), top = e.closest(".ci.kid").parentElement.querySelector(".ci.top > .av.lord"); return { bg: c.backgroundColor, lord: top ? getComputedStyle(top).backgroundColor : "", r: c.borderTopLeftRadius, color: c.color }; });
  assert.ok(css.bg === css.lord && css.bg !== "rgb(242, 176, 30)", "领主色底 (同顶层领地头像): " + JSON.stringify(css));
  assert.equal(css.r, "8px", "圆角矩形 (不是圆形): " + JSON.stringify(css));
  assert.equal(css.color, "rgb(255, 255, 255)", "白字");
  assert.deepEqual(errs, [], "页面无 JS 报错");
  await ctx.close();
  console.log("list-tree-dedup.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
