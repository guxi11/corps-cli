// rolepage 进展树超过 200 棵 (服务端单页上界) 之后: 加载更多翻到 300 棵、轮询刷新按页回放不缩回 200、点第 250 棵之后的卡仍按 keys 补详情。
// 起本地 http 服务 (最小 fixture + 真实 web/chat.js), 不碰线上 daemon / svr。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { idbFirst, idbPatch, until } from "./support/web-idb.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) {
  console.log("tree-pages.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const CSS = readFileSync(join(root, "src", "web", "chat.css"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0");
const ROLE = "w-test#guide";
const T0 = Date.now() - 60_000;
const N = 330;   // > 200: 超过服务端单页上界 (TREE_LIMIT_MAX)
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
      const lim = Math.min(200, Math.max(1, Math.floor(Number(u.searchParams.get("treeLimit")) || 60)));   // 模拟服务端封顶 200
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
  const rows = () => page.locator(".ci.top").count();
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 60, null, { timeout: 10000 });

  // 1) 加载更多 4 次: 60 → 300 棵 (每次 60 棵, 追加)
  for (const want of [120, 180, 240, 300]) {
    await page.locator(".tg-cut[data-tgmore]").click();
    await page.waitForFunction((n) => document.querySelectorAll(".ci.top").length === n, want, { timeout: 10000 });
  }
  assert.equal(await rows(), 300, "加载更多翻到 300 棵");

  // 2) 缓存快照过期后 reload: 先摆 300 行缓存, 后台刷新必须按页回放 (offset 0 / limit 200, offset 200 / limit 100), 刷新完仍是 300 棵 —— 不缩回 200
  await until(async () => { const b = await idbFirst(page, "tree|"); return b && b.tree.roots.length === 300; });
  await idbPatch(page, "tree|", "return Object.assign({}, v, { at: Date.now() - 60000 });");
  const mark = reqs.length;
  dutiesDelay = 300;   // 让缓存行先摆一会儿, 再看刷新回包后的结果
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length >= 300, null, { timeout: 5000 });
  // 分页回放只数按页取的 (带 treeOffset); 按 room 补树 (treeRooms=, tgEnsureRooms) 是另一条线, 不在这里数。
  const paged = (r) => !r.keys.length && r.treeOffset !== null;
  for (let i = 0; i < 50 && reqs.slice(mark).filter(paged).length < 2; i++) await page.waitForTimeout(100);
  await page.waitForTimeout(900);
  dutiesDelay = 0;
  const refresh = reqs.slice(mark).filter(paged).map((r) => [r.treeOffset, r.treeLimit, r.enrich]);
  assert.deepEqual(refresh.map((r) => r.slice(0, 2)), [["0", "200"], ["200", "100"]], "刷新按页回放: " + JSON.stringify(refresh));
  assert.equal(refresh[1][2], "0", "后续页不再要求补过程摘要 (enrich=0)");
  assert.equal(await rows(), 300, "刷新后仍是 300 棵, 没缩回 200");
  assert.equal(await until(async () => { const b = await idbFirst(page, "tree|"); return b && Date.now() - b.at < 5000 ? b : null; }).then((b) => b && b.tree.roots.length), 300, "缓存里也是 300 棵");

  // 3) 第 250 棵 (在第 200 棵之后) 点开: 发 keys 请求补详情 (服务端在整片森林里找, 见 tests/duties-tree-page.test.ts)
  const far = page.locator('.ci.top[data-room="' + rooms[249] + '"]');
  const km = reqs.length;
  await far.click();
  await page.waitForTimeout(500);
  const kreq = reqs.slice(km).find((r) => r.keys.length);
  assert.ok(kreq && kreq.keys.includes("c249"), "点第 250 棵触发 keys=c249: " + JSON.stringify(kreq));
  const det = await until(async () => { const d = await idbFirst(page, "detail|"); return d && d.map && d.map.c249 ? d.map : null; }) || {};
  assert.equal(det.c249 && det.c249.dg, "按需详情:c249", "第 250 棵的详情补到了");

  assert.deepEqual(errs, [], "页面无 JS 报错");
  await ctx.close();
  console.log("tree-pages.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
