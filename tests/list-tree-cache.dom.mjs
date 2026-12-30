// rolepage 进展树: 本地缓存乐观首屏 + 前 30 条带详情 / 其余点开按需补 + treeLimit 加载更多 DOM 回归。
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
  console.log("list-tree-cache.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const CSS = readFileSync(join(root, "src", "web", "chat.css"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0");
const ROLE = "w-test#guide";
const T0 = Date.now() - 60_000;
const N = 65;
const rooms = Array.from({ length: N }, (_, i) => "chat:r" + i);
const member = { who: { kind: "wizard", id: A }, name: "alice", via: "founder", since: 1, ord: 1, host: true };
// 私有 room (不是 peopleRoom): 列表行只来自进展树, 不来自「没有树的 room」兜底, 缓存乐观首屏才验得出来。
const roomDef = (id) => ({ id, kind: "dm", transport: "wecom", kindLabel: "单聊", kindShort: "单", title: "房间 " + id.slice(-3), bound: false, host: { kind: "wizard", id: A }, members: [member], openDuties: 0, last: { seq: 1, at: T0 + 1000 } });
const world = () => ({
  ok: true, at: Date.now(), base: rooms[0], self: ROLE, rooms: rooms.map(roomDef), uidTargets: { [A]: ROLE },
  nodes: [{ target: ROLE, kind: "wizard", uid: A, name: "alice", label: "alice", base: rooms[0], tag: "guide", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] }],
  plans: [], schedules: [], chatNames: {}, names: { [A]: "alice" }, humanNames: {}, degraded: false,
});
const roomResp = (id) => {
  const rf = roomDef(rooms.includes(id) ? id : rooms[0]);
  return { ok: true, at: Date.now(), room: rf, label: rf.title, members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }], duties: [], createdAt: T0, msgs: [], total: 0 };
};
const wizardOf = () => ({
  ok: true, at: Date.now(), role: { id: ROLE, kind: "wizard", name: "alice", label: "alice", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
  uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, all: false, msgs: [], total: 0, rooms: rooms.map(roomDef),
});
const nodeOf = (i) => {
  const k = "c" + i, room = rooms[i];
  const card = { key: k, msg: k, room, holder: { kind: "wizard", id: A }, holderName: "alice", title: "任务 " + i, openedAt: T0, closedAt: T0 + 1, closedAt2: 0, blocker: "done", closeStatus: "done", column: "done" };
  if (i < 30) card.dg = "过程摘要 " + i;
  return { card, children: [], summary: "done", descendants: 0, closed: 0 };
};
const reqs = [];
let dutiesDelay = 0;
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json(roomResp(u.searchParams.get("room") || ""));
  if (u.pathname === "/api/wizard") return json(wizardOf());
  if (u.pathname === "/api/web/me") return json({ ok: false });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/steps") return json({ ok: true, turn: "", line: "", live: false, steps: [] });
  if (u.pathname === "/api/search") return json({ ok: true, q: "", rooms: [], members: [], msgs: [], msgTotal: 0 });
  if (u.pathname === "/api/duties") {
    const keys = (u.searchParams.get("keys") || "").split(",").filter(Boolean);
    const rec = { keys, enrich: u.searchParams.get("enrich"), treeLimit: u.searchParams.get("treeLimit"), treeOffset: u.searchParams.get("treeOffset"), q: decodeURIComponent(u.search.slice(1)) };
    reqs.push(rec);
    const reply = () => {
      if (keys.length) {
        const details = {};
        for (const k of keys) details[k] = { dg: "按需详情:" + k };
        return json({ ok: true, at: Date.now(), details });
      }
      const lim = Math.max(1, Math.floor(Number(u.searchParams.get("treeLimit")) || 60));
      const off = Math.max(0, Math.floor(Number(u.searchParams.get("treeOffset")) || 0));
      const roots = Array.from({ length: Math.max(0, Math.min(N, off + lim) - off) }, (_, i) => nodeOf(off + i));
      return json({ ok: true, at: Date.now(), tree: { roots, total: N, counts: {} }, columns: { overdue: { total: 0, cards: [] }, open: { total: 0, cards: [] }, done: { total: 0, cards: [] }, dropped: { total: 0, cards: [] }, stale: { total: 0, cards: [] } }, enriched: Math.min(30, roots.length), loaded: N, archived: 0 });
    };
    return dutiesDelay ? setTimeout(reply, dutiesDelay) : reply();
  }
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
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 60, null, { timeout: 10000 });
  const first = reqs.find((r) => !r.keys.length);
  assert.ok(first, "发了树请求");
  assert.equal(first.enrich, "30", "初始请求带 enrich=30");
  assert.equal(first.treeLimit, "60", "初始 treeLimit=60");
  assert.equal(first.treeOffset, "0", "初始 treeOffset=0");
  assert.equal(await page.locator(".tg-cut[data-tgmore]").count(), 1, "有「加载更多」");
  assert.ok(await page.evaluate(() => !!localStorage.getItem("corps.role.listTreeCache.v1")), "树快照落本地缓存");
  // 样式: 不带头浏览器原生按钮边框底色
  await page.addStyleTag({ content: CSS });
  const cutCss = await page.locator(".tg-cut").evaluate((e) => { const c = getComputedStyle(e); return { bg: c.backgroundColor, bw: parseFloat(c.borderTopWidth), cursor: c.cursor }; });
  assert.equal(cutCss.bg, "rgba(0, 0, 0, 0)", "加载更多无默认底色: " + JSON.stringify(cutCss));
  assert.equal(cutCss.bw, 0, "加载更多无默认边框");
  assert.equal(cutCss.cursor, "pointer", "加载更多可点");

  // 加载更多: 按 offset 取下一页 (treeOffset=60, treeLimit=60), 追加后 65 棵全部出现; 等待回包期间立刻显示「加载中…」
  dutiesDelay = 400;
  await page.locator(".tg-cut[data-tgmore]").click();
  await page.waitForTimeout(80);
  assert.match(await page.locator(".tg-cut").innerText(), /加载中/, "点加载更多立即有进行中提示");
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 65, null, { timeout: 10000 });
  dutiesDelay = 0;
  assert.ok(reqs.some((r) => r.treeOffset === "60" && r.treeLimit === "60"), "加载更多按 offset 翻页: " + JSON.stringify(reqs.map((r) => [r.treeOffset, r.treeLimit])));

  // 第 65 张卡 (c64) 首屏没带 dg: 点开时按 keys 按需补
  const before = reqs.filter((r) => r.keys.length).length;
  await page.locator('.ci.top[data-room="' + rooms[64] + '"]').click();
  await page.waitForTimeout(300);
  const keyReq = reqs.slice().reverse().find((r) => r.keys.length);
  assert.ok(keyReq && keyReq.keys.includes("c64"), "点第 65 行触按需详情请求 keys=c64: " + JSON.stringify(keyReq));
  assert.ok(reqs.find((r) => r.keys.length) && !reqs.find((r) => r.keys.length).q.includes("since="), "按需详情请求不再带 since (时间筛选器已移除)");
  // 按需返回后写进详情缓存 (下次点开直接用)
  await page.waitForTimeout(100);
  const det = await page.evaluate(() => JSON.parse(localStorage.getItem("corps.role.listTreeDetail.v1") || "{}").map || {});
  assert.equal(det.c64 && det.c64.dg, "按需详情:c64", "详情写入本地缓存");
  const keysCount = reqs.filter((r) => r.keys.length).length;
  assert.equal(keysCount, before + 1, "同一条卡只补一次");

  // 再次打开 (本地快照过期): 先立即显示缓存行, 后台再刷新 (stale-while-revalidate)
  await page.evaluate(() => {
    const k = "corps.role.listTreeCache.v1";
    const o = JSON.parse(localStorage.getItem(k) || "{}");
    Object.keys(o.buckets || {}).forEach((b) => { o.buckets[b].at = Date.now() - 60_000; });
    localStorage.setItem(k, JSON.stringify(o));
  });
  dutiesDelay = 800;
  const reqBefore = reqs.filter((r) => !r.keys.length).length;
  const t0 = Date.now();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".ci.top", { timeout: 400 });
  const shownAt = Date.now() - t0;
  assert.ok(shownAt < 600, "缓存行在接口回包前就画出来了: " + shownAt + "ms");
  assert.equal(await page.locator(".ci.top").count(), 65, "缓存快照 65 行");
  await page.waitForFunction((n) => document.querySelectorAll(".ci.top").length === 65, null, { timeout: 5000 });
  await page.waitForTimeout(1200);
  assert.ok(reqs.filter((r) => !r.keys.length).length > reqBefore, "后台仍发一次刷新请求");
  assert.equal(await page.evaluate(() => { const c = JSON.parse(localStorage.getItem("corps.role.listTreeCache.v1") || "{}"); const b = Object.values(c.buckets || {})[0] || {}; return b.lazy; }), true, "缓存快照记住 lazy 能力");
  // 缓存仍在有效期: 再次 reload 不发主请求, 但点未带详情的行仍要发 keys (lazy 从快照恢复)
  const reqFresh = reqs.length;
  dutiesDelay = 0;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".ci.top", { timeout: 1000 });
  await page.waitForTimeout(400);
  assert.equal(reqs.length, reqFresh, "快照新鲜时 reload 不重发主请求");
  const r40 = page.locator('.ci.top[data-room="' + rooms[40] + '"]');
  await r40.click();
  await page.waitForTimeout(400);
  const keyReq2 = reqs.slice(reqFresh).find((r) => r.keys.length);
  assert.ok(keyReq2 && keyReq2.keys.includes("c40"), "缓存 reload 后点第 41 行仍按需补详情: " + JSON.stringify(keyReq2));
  assert.ok(!keyReq2.q.includes("since="), "按需请求不再带 since");
  assert.deepEqual(errs, [], "页面无 JS 报错");
  await ctx.close();
  console.log("list-tree-cache.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
