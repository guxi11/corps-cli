// rolepage profile 浮层「本地缓存」面板 DOM 回归: 按 CACHES 列条数 / 大小 (非 0)、localStorage 键的用途 (认不出标「未知」)、
// 单项清理、关开关后不再写入、全部清理 (二次确认, 缓存开关保留)。起本地 http 服务 (最小 fixture + 真实 web/chat.js), 不碰线上 daemon / svr。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { idbFirst, until } from "./support/web-idb.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) {
  console.log("cache-panel.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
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
  await page.addStyleTag({ content: CSS });
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length >= 4, null, { timeout: 10000 });
  await page.waitForSelector(".web-avatar", { timeout: 10000 });
  // 世界快照要等登录人确认后的下一拍才写 (6s 一拍); 树快照有合并窗口: 都等落盘
  assert.ok(await until(() => idbFirst(page, "world|"), 15000), "世界快照落进 IndexedDB");
  assert.ok(await until(() => idbFirst(page, "tree|"), 15000), "树快照落进 IndexedDB");
  await page.evaluate(() => localStorage.setItem("zz.unknown.key", "x".repeat(100)));
  const flush = () => page.evaluate(() => window.dispatchEvent(new Event("pagehide")));   // 把合并窗口里的快照立刻写掉 (flushCaches)
  const open = async () => {
    await page.locator(".web-avatar").first().click();
    await page.locator('[data-web="cache"]').first().click();
    await page.waitForSelector('.wm-cache .lc-row[data-cache="world"]', { timeout: 5000 });
  };
  const stat = (k) => page.evaluate((k) => { const r = document.querySelector('.wm-cache .lc-row[data-cache="' + k + '"]'); return r && { n: Number((r.querySelector(".lc-n") || {}).textContent.replace(/\D/g, "")), size: r.querySelector(".lc-size").textContent, on: r.querySelector(".lc-on").checked }; }, k);
  const lsRow = (k) => page.evaluate((k) => { const r = [...document.querySelectorAll(".wm-cache .lc-row[data-ls]")].find((e) => e.getAttribute("data-ls") === k); return r && { what: r.querySelector(".lc-what").textContent, unk: r.querySelector(".lc-what").classList.contains("unk"), size: r.querySelector(".lc-size").textContent }; }, k);

  // 1) 查看: 登记表的每一类都在 (含内存预取), IndexedDB 里的两类条数 / 大小非 0; localStorage 按键列, 认得的写用途, 认不出的标「未知」
  await open();
  const kinds = await page.evaluate(() => [...document.querySelectorAll(".wm-cache .lc-row[data-cache]")].map((e) => e.getAttribute("data-cache")));
  assert.deepEqual(kinds, ["world", "tree", "detail", "prefetch"], "按 CACHES 登记表逐类列出: " + kinds);
  const w0 = await stat("world"), t0 = await stat("tree");
  assert.ok(w0.n >= 1 && !/^0 B/.test(w0.size) && w0.on, "世界快照: 条数 / 大小非 0, 开关开: " + JSON.stringify(w0));
  assert.ok(t0.n >= 1 && t0.on, "树快照条数非 0: " + JSON.stringify(t0));
  const who = await lsRow("corps.web.who");
  assert.ok(who && !who.unk && /登录人/.test(who.what), "认得的键写用途: " + JSON.stringify(who));
  const unk = await lsRow("zz.unknown.key");
  assert.ok(unk && unk.unk && unk.what === "未知" && /B/.test(unk.size), "认不出的键标「未知」并给大小: " + JSON.stringify(unk));

  // 2) 单项清理: 只清那一类 / 那一个键, 数字当场刷新
  await page.locator('.wm-cache .lc-row[data-cache="world"] .lc-clr').click();
  await page.waitForFunction(() => /^0 条/.test(document.querySelector('.wm-cache .lc-row[data-cache="world"] .lc-size').textContent), null, { timeout: 5000 });
  assert.equal(await idbFirst(page, "world|"), null, "世界快照已从 IndexedDB 清掉");
  assert.ok(await idbFirst(page, "tree|"), "树快照不受影响");
  await page.locator('.wm-cache .lc-row[data-ls="zz.unknown.key"] .lc-clr').click();
  await page.waitForFunction(() => !document.querySelector('.wm-cache .lc-row[data-ls="zz.unknown.key"]'), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => localStorage.getItem("zz.unknown.key")), null, "那个 localStorage 键已删");
  // 开着时清掉的会被下一拍重新写回 (证明写入路径是通的, 下面关开关的断言才有意义)
  await page.waitForTimeout(6500); await flush();
  assert.ok(await until(() => idbFirst(page, "world|"), 5000), "开关开着: 下一拍世界快照又写回来");

  // 3) 关开关: 记 corps.cache.world=0, 当场清掉已存的; 之后几拍都不再写
  await page.locator('.wm-cache .lc-row[data-cache="world"] .lc-on').uncheck();
  await page.waitForFunction(() => /^0 条/.test(document.querySelector('.wm-cache .lc-row[data-cache="world"] .lc-size').textContent), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => localStorage.getItem("corps.cache.world")), "0", "开关键记 0");
  assert.equal(await idbFirst(page, "world|"), null, "关的那一刻清掉已存的");
  await page.waitForTimeout(6500); await flush(); await page.waitForTimeout(500);
  assert.equal(await idbFirst(page, "world|"), null, "关了之后再来一拍也不写");
  assert.match((await stat("world")).on ? "" : "off", /off/, "开关显示为关");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".web-modal").count(), 0, "Esc 关面板");

  // 4) 全部清理: 先要二次确认 (取消 = 什么都不动), 确认后 IndexedDB 与 localStorage 全清, 缓存开关保留, 数字当场归零
  await open();
  await page.locator(".wm-cache .lc-all").click();
  assert.match(await page.locator(".wm-cache .lc-ask").innerText(), /清掉全部/, "先问一句");
  await page.locator(".wm-cache .wm-btns .wm-cancel").click();
  assert.ok(await idbFirst(page, "tree|"), "取消: 树快照还在");
  assert.ok(await page.evaluate(() => localStorage.getItem("corps.web.who") !== null), "取消: localStorage 还在");
  await page.locator(".wm-cache .lc-all").click();
  await page.locator(".wm-cache .lc-go").click();
  await page.waitForFunction(() => [...document.querySelectorAll(".wm-cache .lc-row[data-cache]")].every((r) => /^0 条/.test(r.querySelector(".lc-size").textContent)), null, { timeout: 5000 });
  assert.equal(await idbFirst(page, ""), null, "IndexedDB 一条不剩");
  const left = await page.evaluate(() => Object.keys(localStorage));
  assert.deepEqual(left, ["corps.cache.world"], "localStorage 只留缓存开关: " + left);
  assert.match(await page.locator(".web-toast.on").innerText(), /已清理/);

  // 5) 再打开开关: 开关键删掉 (缺省就是开)
  await page.locator('.wm-cache .lc-row[data-cache="world"] .lc-on').check();
  await page.waitForFunction(() => localStorage.getItem("corps.cache.world") === null, null, { timeout: 5000 });
  assert.deepEqual(errs, [], "页面无 JS 报错");
  console.log("cache-panel.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
