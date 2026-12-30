// rolepage 进展树竞态: 刷新与「加载更多」共用一把请求序号 + 加载更多在途时不发刷新。慢加载更多 + 并发轮询不缩回; 过期的加载更多 (旧 base) 不覆盖更新的刷新结果。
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
  console.log("tree-race.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const CSS = readFileSync(join(root, "src", "web", "chat.css"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0");
const ROLE = "w-test#guide";
const T0 = Date.now() - 60_000;
const N = 200;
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
  const card = { key: k, msg: k, room, holder: { kind: "wizard", id: A }, holderName: "alice", title: "任务 " + i + " g" + gen, openedAt: T0, closedAt: T0 + 1, closedAt2: 0, blocker: "done", closeStatus: "done", column: "done" };
  if (i < 30) card.dg = "过程摘要 " + i;
  return { card, children: [], summary: "done", descendants: 0, closed: 0 };
};
const reqs = [];
let dutiesDelay = 0, delayFn = null, gen = 0;   // gen: 每次 offset=0 的树请求 +1, 写进卡标题, 用来认「哪一次刷新的结果」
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
    if (!keys.length && (rec.treeOffset === "0" || rec.treeOffset === null)) gen++;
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
    const d = delayFn ? delayFn(rec) : dutiesDelay;
    return d ? setTimeout(reply, d) : reply();
  }
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ channel: "chrome", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }).catch(() => chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }));const cached = (pg) => pg.evaluate(() => { const c = JSON.parse(localStorage.getItem("corps.role.listTreeCache.v1") || "{}"); const b = Object.values(c.buckets || {})[0] || {}; const r = (b.tree && b.tree.roots) || []; return { n: r.length, first: r[0] && r[0].card.title }; });
const fresh = async () => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
  await page.clock.install();   // 之后用 fastForward 拨快页面时钟, 让 15s 的轮询门槛过去
  gen = 0; reqs.length = 0; delayFn = null;
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 60, null, { timeout: 10000 });
  return { ctx, page, errs };
};
const rowsOf = (page) => page.locator(".ci.top").count();
try {
  // A) 慢「加载更多」(1.5s) + 并发轮询 (刷新要 2.5s 才回): 以前刷新用旧长度 (60) 在加载更多之后落地, 把 120 棵顶回 60 棵。现在在途时不发刷新, 树不缩回。
  {
    const { ctx, page, errs } = await fresh();
    delayFn = (r) => (r.treeOffset === "60" ? 1500 : 2500);
    await page.locator(".tg-cut[data-tgmore]").click();
    await page.waitForTimeout(300);
    await page.clock.fastForward(20000);   // 轮询门槛 (15s) 过去, 下一次渲染 / tick 就会尝试刷新
    await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 120, null, { timeout: 10000 });
    await page.clock.fastForward(1000);
    await page.waitForTimeout(3500);   // 够慢刷新 (2.5s) 落地
    assert.equal(await rowsOf(page), 120, "加载更多之后 (及并发轮询落地之后) 仍是 120 棵, 没缩回 60");
    assert.equal((await cached(page)).n, 120, "缓存里也是 120 棵");
    assert.deepEqual(errs, [], "A: 页面无 JS 报错");
    await ctx.close();
  }
  // B) 反向: 加载更多挂得太久 (>30s, 视为挂死) 时刷新放行, 刷新 (新) 先落地, 那次过期的加载更多 (旧 base) 后落地 —— 不得覆盖刷新结果, 且「加载更多」随后仍可再点。
  {
    const { ctx, page, errs } = await fresh();
    delayFn = (r) => (r.treeOffset === "60" ? 4000 : 0);
    await page.locator(".tg-cut[data-tgmore]").click();
    await page.waitForTimeout(300);
    await page.clock.fastForward(40000);   // 加载更多已「在途 40s」: 刷新放行
    for (let i = 0; i < 40 && !reqs.some((r) => !r.keys.length && r.treeOffset === "0" && reqs.indexOf(r) > 0); i++) { await page.clock.fastForward(1000); await page.waitForTimeout(100); }
    assert.ok(reqs.filter((r) => !r.keys.length && r.treeOffset === "0").length >= 2, "挂死的加载更多不拦刷新: 又发了一次 offset=0 的刷新");
    await page.waitForTimeout(4500);   // 过期的加载更多落地
    const after = await cached(page);
    assert.ok(/ g(?!1$)\d+$/.test(after.first) && after.first !== "任务 0 g1", "刷新结果 (gen≥2) 没被过期的加载更多覆盖: " + JSON.stringify(after));
    assert.equal(await rowsOf(page), 60, "过期的加载更多被丢弃: 仍是刷新回来的 60 棵");
    // 「加载更多」没有卡死: 再点一次能追加
    delayFn = null;
    await page.locator(".tg-cut[data-tgmore]").click();
    await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 120, null, { timeout: 10000 });
    assert.deepEqual(errs, [], "B: 页面无 JS 报错");
    await ctx.close();
  }
  // C) 加载更多的 fetch 挂死: 按钮一直「加载中」会卡死 → 30s 超时后按钮恢复可点; 之后点出的新一次加载更多正常追加, 那次挂死请求迟到 (6s 后才回) 的旧结果按序号丢弃, 不得把树整页替换成一页。
  {
    const { ctx, page, errs } = await fresh();
    delayFn = (r) => (r.treeOffset === "60" ? 6000 : 0);
    await page.locator(".tg-cut[data-tgmore]").click();
    await page.waitForTimeout(200);
    assert.match(await page.locator(".tg-cut").innerText(), /加载中/, "点后显示加载中");
    await page.clock.fastForward(20000);
    assert.match(await page.locator(".tg-cut").innerText(), /加载中/, "20s 时仍在等 (没到 30s 超时)");
    await page.clock.fastForward(12000);   // 超过 30s: 视为挂死
    assert.equal(await page.locator(".tg-cut[data-tgmore]").count(), 1, "30s 后按钮恢复可点 (不再是「加载中」)");
    delayFn = null;
    await page.locator(".tg-cut[data-tgmore]").click();
    await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 120, null, { timeout: 10000 });
    await page.waitForTimeout(6500);   // 挂死的那次现在才回
    assert.equal(await rowsOf(page), 120, "迟到的旧回包被丢弃: 仍是 120 棵");
    assert.equal((await cached(page)).n, 120, "缓存里也是 120 棵");
    assert.deepEqual(errs, [], "C: 页面无 JS 报错");
    await ctx.close();
  }
  console.log("tree-race.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
