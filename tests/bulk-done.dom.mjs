// rolepage profile 浮层「标记 2 天前的为已完成」DOM 回归: 确认框 (带数量) / 排除置顶与仍有未结 duty 的对话 / 撤销:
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
  console.log("bulk-done.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const CSS = readFileSync(join(root, "src", "web", "chat.css"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0");
const ROLE = "chat:wrN#guide";
const NOW = Date.now(), DAY = 86400000;
const member = { who: { kind: "wizard", id: A }, name: "alice", via: "founder", since: 1, ord: 1, host: true };
// OLD_OK 两个 = 候选; OLD_PIN 置顶; OLD_RUN 有未结 duty; FRESH 太新
const IDS = { OK1: "chat:wrK1", OK2: "chat:wrK2", PIN: "chat:wrPin", RUN: "chat:wrRun", FRESH: "chat:wrNew" };
const AT = { OK1: NOW - 3 * DAY, OK2: NOW - 4 * DAY, PIN: NOW - 5 * DAY, RUN: NOW - 6 * DAY, FRESH: NOW - 60_000 };
const roomDefs = () => Object.fromEntries(Object.entries(IDS).map(([k, id]) => [id, { id, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: k, bound: true, host: { kind: "wizard", id: A }, members: [member], openDuties: 0, last: { seq: 1, at: AT[k] } }]));
const world = () => ({
  ok: true, at: Date.now(), base: IDS.FRESH, self: ROLE, rooms: Object.values(roomDefs()), uidTargets: { [A]: ROLE },
  nodes: [{ target: ROLE, kind: "wizard", uid: A, name: "alice", label: "alice", base: IDS.FRESH, tag: "guide", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: NOW, rels: [] }],
  plans: [], schedules: [], chatNames: {}, names: { [A]: "alice" }, humanNames: {}, degraded: false,
});
const roomResp = (id) => {
  const rf = roomDefs()[id] || roomDefs()[IDS.FRESH];
  return { ok: true, at: Date.now(), room: rf, label: rf.title, members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }], duties: [], createdAt: NOW - 9 * DAY, msgs: [], total: 0 };
};
const wizardOf = () => ({
  ok: true, at: Date.now(), role: { id: ROLE, kind: "wizard", name: "alice", label: "alice", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
  uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, all: false, msgs: [], total: 0, rooms: Object.values(roomDefs()),
});
const node = (key, room, at, open) => ({
  card: { key, msg: key, room, holder: { kind: "wizard", id: A }, holderName: "alice", title: key, openedAt: at, ...(open ? { blocker: "running", column: "open" } : { blocker: "done", closedAt: at + 1, closeStatus: "done" }) },
  children: [], summary: open ? "running" : "done", descendants: 0, closed: 0,
});
const tree = () => ({ roots: Object.entries(IDS).map(([k, id]) => node("root" + k, id, AT[k], k === "RUN")), total: 5 });
const posts = [];
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json(roomResp(u.searchParams.get("room") || ""));
  if (u.pathname === "/api/wizard") return json(wizardOf());
  if (u.pathname === "/api/duties") return json({ ok: true, at: Date.now(), tree: tree(), columns: {}, loaded: 5, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: true, who: { id: "U1", name: "张三", transport: "wecom" }, rooms: Object.values(IDS), anyAgent: true, perMinute: 20 });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/web/list-prefs" && req.method === "GET") return json({ ok: true, prefs: { done: {}, pin: { [IDS.PIN]: { at: NOW - DAY } } } });
  if (u.pathname === "/api/web/list-prefs" && req.method === "POST") {
    let raw = ""; req.on("data", (c) => { raw += c; });
    req.on("end", () => { posts.push(JSON.parse(raw || "{}")); json({ ok: true, prefs: { done: {}, pin: {} } }); });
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
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length >= 4, null, { timeout: 10000 });
  await page.waitForSelector(".web-avatar", { timeout: 10000 });
  const rooms = () => page.evaluate(() => Array.from(document.querySelectorAll(".ci.top")).map((e) => e.getAttribute("data-room")));
  const openDlg = async () => { await page.locator(".web-avatar").first().click(); await page.locator('[data-web="done-old"]').first().click(); await page.waitForSelector(".web-modal .wm-card", { timeout: 3000 }); };
  await page.waitForTimeout(1500);   // 启动时拉到服务端 prefs 会回推一次 merge (pin), 等它落完再清零计数
  posts.length = 0;
  const before = await rooms();
  assert.equal(before.length, 5, "5 个顶层对话都在: " + before);

  // 1) 点按钮只开确认框, 不直接改 (文案带数量: 候选 = OK1 / OK2 两个); 取消 = 什么都不变
  await openDlg();
  const title = await page.locator(".web-modal h3").innerText();
  assert.match(title, /标记 2 个对话为已完成/, "确认框标题带数量 (置顶 / 有未结 duty / 太新的不算): " + title);
  assert.equal(await page.locator(".web-modal .wm-ok").innerText(), "标记 2 个");
  assert.deepEqual(await rooms(), before, "确认前列表不变");
  assert.equal(posts.length, 0, "确认前没有任何 POST");
  await page.locator(".web-modal .wm-cancel").click();
  assert.equal(await page.locator(".web-modal").count(), 0, "取消关框");
  assert.deepEqual(await rooms(), before, "取消后列表不变");
  assert.equal(posts.length, 0, "取消后仍没有 POST");

  // 2) 确认: 只有 OK1 / OK2 收进「已完成」, 置顶 / 有未结 duty / 太新的留在原处
  await openDlg();
  await page.locator(".web-modal .wm-ok").click();
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 3, null, { timeout: 5000 });
  const after = await rooms();
  assert.deepEqual(after.slice().sort(), [IDS.PIN, IDS.RUN, IDS.FRESH].sort(), "留下: 置顶 / 有未结 duty / 太新: " + after);
  const toast = await page.locator(".web-toast.on").innerText();
  assert.match(toast, /已标记 2 个/, toast);
  assert.equal(await page.locator(".web-toast.on .web-toast-act").innerText(), "撤销");
  const marked = posts.filter((b) => b.op === "merge").at(-1);
  assert.deepEqual(Object.keys(marked.prefs.done).sort(), [IDS.OK1, IDS.OK2].sort(), "merge 推到服务端的 done 恰为这两个");

  // 3) 撤销: 两个都回到列表, 并对服务端逐个推 done=null
  await page.locator(".web-toast.on .web-toast-act").click();
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 5, null, { timeout: 5000 });
  assert.deepEqual((await rooms()).slice().sort(), before.slice().sort(), "撤销后列表复原");
  for (let i = 0; i < 50 && posts.filter((b) => b.op === "done" && b.value === null).length < 2; i++) await page.waitForTimeout(100);   // 推送队列逐条串行
  const undone = posts.filter((b) => b.op === "done" && b.value === null).map((b) => b.room).sort();
  assert.deepEqual(undone, [IDS.OK1, IDS.OK2].sort(), "撤销逐个推 done=null: " + JSON.stringify(posts));

  // 4) 撤销后再点: 候选又是 2 个 (没有残留标记)
  await openDlg();
  assert.match(await page.locator(".web-modal h3").innerText(), /标记 2 个对话/);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".web-modal").count(), 0, "Esc 关框");
  assert.deepEqual(errs, [], "页面无 JS 报错");
  console.log("bulk-done.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
