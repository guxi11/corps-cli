// rolepage 对话列表偏好 (pin 置顶 / 已完成 done 跨设备持久 / 新消息不自动取消) DOM 回归:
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
  console.log("list-prefs.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const CSS = readFileSync(join(root, "src", "web", "chat.css"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0");
const P = "chat:wrP", G = "chat:wrG";
const OLD = "chat:wrO", OLD2 = "chat:wrO2";
const ROLE = "chat:wrG#guide";
const T0 = Date.now() - 60_000;
const OLD_AT = T0 - 3 * 3600_000;
let withOld = false;
let withKid = false;
const B = "w" + "2".padStart(12, "0");
const ROLE_B = "chat:wrG#bob";
const member = { who: { kind: "wizard", id: A }, name: "alice", via: "founder", since: 1, ord: 1, host: true };
let msgAt = T0 + 1000, msgSeq = 1;
const roomDefs = () => {
  const m = {
    [P]: { id: P, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "便宜房间", bound: true, host: { kind: "wizard", id: A }, members: [member], openDuties: 0, last: { seq: msgSeq, at: msgAt } },
    [G]: { id: G, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "新房间", bound: true, host: { kind: "wizard", id: A }, members: [member], openDuties: 0, last: { seq: msgSeq, at: T0 + 5000 } },
  };
  if (withOld) {
    m[OLD] = { id: OLD, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "旧房间", bound: true, host: { kind: "wizard", id: A }, members: [member], openDuties: 0, last: { seq: 1, at: OLD_AT } };
    m[OLD2] = { id: OLD2, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "旧房间2", bound: true, host: { kind: "wizard", id: A }, members: [member], openDuties: 0, last: { seq: 1, at: OLD_AT - 1000 } };
  }
  return m;
};
const world = () => ({
  ok: true, at: Date.now(), base: G, self: ROLE, rooms: Object.values(roomDefs()), uidTargets: withKid ? { [A]: ROLE, [B]: ROLE_B } : { [A]: ROLE },
  nodes: [{ target: ROLE, kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] }]
    .concat(withKid ? [{ target: ROLE_B, kind: "wizard", uid: B, name: "bob", label: "bob", base: G, tag: "bob", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] }] : []),
  plans: [], schedules: [], chatNames: { [G]: "群" }, names: { [A]: "alice" }, humanNames: {}, degraded: false,
});
const roomResp = (id) => {
  const rf = roomDefs()[id] || roomDefs()[G];
  return {
    ok: true, at: Date.now(), room: rf, label: rf.title,
    members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }],
    duties: [], createdAt: T0, msgs: [], total: 0,
  };
};
const wizardOf = () => ({
  ok: true, at: Date.now(), role: { id: ROLE, kind: "wizard", name: "alice", label: "alice", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
  uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, all: false, msgs: [], total: 0, rooms: Object.values(roomDefs()),
});
const node = (key, room, title, at) => ({ card: { key, msg: key, room, holder: { kind: "wizard", id: A }, holderName: "alice", title, openedAt: at, closedAt: at + 1, blocker: "done", closedAt: at + 1, closeStatus: "done" }, children: [], summary: "done", descendants: 0, closed: 0 });
const tree = () => {
  const roots = [node("rootP", P, "便宜任务", T0), node("rootG", G, "新任务", T0 + 5000)];
  if (withKid) {
    const kid = node("kidB", G, "子任务", T0 + 6000);
    kid.card.holder = { kind: "wizard", id: B }; kid.card.holderName = "bob"; kid.card.asker = { kind: "wizard", id: A };
    roots[1].children.push(kid); roots[1].descendants = 1; roots[1].card.blocker = "run"; delete roots[1].card.closedAt; delete roots[1].card.closeStatus;
  }
  if (withOld) roots.push(node("rootO", OLD, "旧任务", OLD_AT), node("rootO2", OLD2, "旧任务2", OLD_AT - 1000));
  return { roots, total: roots.length };
};
// 服务端 prefs 内存 (模拟 list-prefs.json); key = viewer
let store = { viewers: {} };
const prefsOf = (k) => (store.viewers[k] || { done: {}, pin: {} });
const mergePrefs = (base, inc) => {
  const out = { done: { ...base.done }, pin: { ...base.pin } };
  for (const [r, d] of Object.entries(inc.done || {})) { const cur = out.done[r]; if (!cur || d.seq > cur.seq || (d.seq === cur.seq && d.at > cur.at)) out.done[r] = d; }
  for (const [r, p] of Object.entries(inc.pin || {})) { const cur = out.pin[r]; if (!cur || p.at < cur.at) out.pin[r] = p; }
  return out;
};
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
  if (u.pathname === "/api/duties") return json({ ok: true, tree: tree(), columns: [], loaded: 0, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: false });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/web/list-prefs" && req.method === "GET") {
    const k = u.searchParams.get("viewer") || "";
    if (!k.startsWith("role:")) return json({ ok: false, reason: "未登录" });
    return json({ ok: true, prefs: prefsOf(k) });
  }
  if (u.pathname === "/api/web/list-prefs" && req.method === "POST") {
    let raw = ""; req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const b = JSON.parse(raw || "{}"); posts.push(b);
      const k = b.viewer || "";
      if (!k.startsWith("role:")) { res.statusCode = 401; return json({ ok: false, reason: "未登录" }); }
      const cur = prefsOf(k);
      let next;
      if (b.op === "merge") next = mergePrefs(cur, b.prefs || {});
      else if (b.op === "done") { next = mergePrefs(cur, {}); if (b.value === null) delete next.done[b.room]; else next.done[b.room] = b.value; }
      else if (b.op === "pin") { next = mergePrefs(cur, {}); if (b.value === null) delete next.pin[b.room]; else next.pin[b.room] = b.value; }
      else { res.statusCode = 400; return json({ ok: false }); }
      store = { viewers: { ...store.viewers, [k]: next } };
      json({ ok: true, prefs: next });
    });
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
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
  const order = () => page.evaluate(() => Array.from(document.querySelectorAll(".ci.top")).map((e) => e.getAttribute("data-room")));
  const topRooms = (pg) => pg.evaluate(() => Array.from(document.querySelectorAll(".ci.top")).map((e) => e.getAttribute("data-room")));
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".ci.top", { timeout: 10000 });
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length === 2, null, { timeout: 10000 });
  assert.deepEqual(await order(), [G, P], "初始按最新消息时刻: 新房间在前");

  // 1) 点 pin: P 置顶, 排序变成 [P, G]; POST 带 op=pin / value.at
  const pinP = page.locator('.ci.top[data-room="' + P + '"] .ci-done');
  await page.hover('.ci.top[data-room="' + P + '"]');
  await page.locator('.ci.top[data-room="' + P + '"] [data-cpin]').click();
  await page.waitForFunction((p) => {
    const first = document.querySelector(".ci.top");
    return first && first.getAttribute("data-room") === p;
  }, P, { timeout: 5000 });
  assert.deepEqual(await order(), [P, G], "置顶后 P 排到最前");
  assert.ok(posts.some((b) => b.op === "pin" && b.room === P && b.value && typeof b.value.at === "number"), "pin 变更 POST 到服务端: " + JSON.stringify(posts));
  assert.ok(await page.locator('.ci.top[data-room="' + P + '"] [data-cpin].on').count() === 1, "置顶按钮回显 .on");
  // 键盘 Enter 取消置顶
  await page.hover('.ci.top[data-room="' + P + '"]');
  await page.locator('.ci.top[data-room="' + P + '"] [data-cpin]').focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction((g) => { const first = document.querySelector(".ci.top"); return first && first.getAttribute("data-room") === g; }, G, { timeout: 5000 });
  assert.deepEqual(await order(), [G, P], "键盘 Enter 取消置顶后恢复 lastAt 排序");
  // 再置顶 P 留着做跨上下文验证
  await page.hover('.ci.top[data-room="' + P + '"]');
  await page.locator('.ci.top[data-room="' + P + '"] [data-cpin]').click();
  await page.waitForFunction((p) => { const first = document.querySelector(".ci.top"); return first && first.getAttribute("data-room") === p; }, P, { timeout: 5000 });

  // 2) 换一个全新浏览器上下文 (无 localStorage): 置顶从服务端 prefs 拉回, 仍 [P, G]
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page2 = await ctx2.newPage();
  await page2.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page2.waitForSelector(".ci.top", { timeout: 10000 });
  await page2.waitForFunction((p) => { const first = document.querySelector(".ci.top"); return first && first.getAttribute("data-room") === p && document.querySelectorAll(".ci.top").length === 2; }, P, { timeout: 10000 });
  assert.equal(await page2.locator('.ci.top[data-room="' + P + '"] [data-cpin].on').count(), 1, "新环境 pin 状态来自服务端");
  // 置顶区: 位于列表最上方且有独立置顶区包裹; sticky 吸顶样式生效
  assert.equal(await page2.locator('.rv-pinned [data-room="' + P + '"]').count(), 1, "置顶行在置顶区内");
  assert.equal(await page2.locator('.rv-pin-hd').count(), 0, "置顶区不再显示「置顶」小标题");
  assert.equal((await page2.locator('.rv-pinned').innerText()).trim().startsWith("置顶"), false, "置顶区顶部没有「置顶」二字");
  await page2.addStyleTag({ content: CSS });   // fixture 外壳不带 chat.css, 这里补上量 sticky
  assert.equal(await page2.locator('.rv-pinned').evaluate((e) => getComputedStyle(e).position), "static", "置顶区不吸顶, 随列表滚动");   // fixture 外壳不带 chat.css, 这里补上量样式
  // 置顶区下方有清晰 separator 元素, 且在吸顶容器内 (滚动吸顶时仍可见)
  assert.equal(await page2.locator('.rv-pinned > .rv-pin-sep').count(), 1, "置顶区底部有 separator");
  const sepInfo = await page2.locator('.rv-pinned > .rv-pin-sep').evaluate((e) => {
    const cs = getComputedStyle(e);
    const h = Math.max(parseFloat(cs.height) || 0, parseFloat(cs.borderTopWidth) || 0);
    return { h, display: cs.display, bg: cs.backgroundColor, bt: cs.borderTopStyle, btw: parseFloat(cs.borderTopWidth) || 0 };
  });
  assert.ok(sepInfo.display !== "none" && sepInfo.h >= 1 && sepInfo.h <= 1.5 && sepInfo.bt === "dashed" && sepInfo.btw >= 1, "separator 可见且为虚线细线 1px: " + JSON.stringify(sepInfo));
  assert.equal(await page2.evaluate(() => {
    const p = document.querySelector('.rv-pinned');
    const sep = p && p.querySelector('.rv-pin-sep');
    const list = document.querySelector('.rv-list');
    const firstNormal = list && list.querySelector(':scope > .tg');
    return !!(p && sep && p.parentNode === list && firstNormal && (p.compareDocumentPosition(firstNormal) & Node.DOCUMENT_POSITION_FOLLOWING));
  }), true, "separator 位于置顶区与下方列表之间");
  // 图标两态可区分: 已置顶 = 实心, 未置顶 = 细线描边空心
  assert.equal(await page2.locator('.ci.top[data-room="' + P + '"] [data-cpin].on svg path[fill="currentColor"]').count(), 1, "已置顶图标实心");
  assert.equal(await page2.locator('.ci.top[data-room="' + G + '"] [data-cpin]:not(.on) svg[fill="none"]').count(), 1, "未置顶图标描边空心");
  // pin 图标尺寸与「已完成」勾子相当, 且不溢出 22x22 热区
  const iconSizes = await page2.evaluate(() => {
    const box = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { w: b.width, h: b.height }; };
    return { pin: box('.ci-pin-ic svg'), pinBtn: box('.ci-pin-ic'), done: box('.ci-done-ic i') };
  });
  assert.ok(iconSizes.pin && iconSizes.done, "能量到 pin 与勾子图标尺寸");
  assert.ok(Math.abs(iconSizes.pin.h - iconSizes.done.h) <= 1 && Math.abs(iconSizes.pin.w - iconSizes.done.h) <= 2, "pin 图标与勾子尺寸相当: " + JSON.stringify(iconSizes));
  assert.ok(iconSizes.pin.w <= iconSizes.pinBtn.w && iconSizes.pin.h <= iconSizes.pinBtn.h, "pin 图标不溢出热区: " + JSON.stringify(iconSizes));
  // pin 之间按 pin 时间降序: 后 pin 的 G 排到 P 前面
  await page2.waitForTimeout(30);
  await page2.hover('.ci.top[data-room="' + G + '"]');
  await page2.locator('.ci.top[data-room="' + G + '"] [data-cpin]').click();
  await page2.waitForFunction((g) => {
    const first = document.querySelector('.rv-pinned .ci.top');
    return first && first.getAttribute("data-room") === g && document.querySelectorAll(".rv-pinned .ci.top").length === 2;
  }, G, { timeout: 5000 });
  assert.deepEqual(await topRooms(page2), [G, P], "置顶区按 pin 时间降序: 最近 pin 的在前");
  assert.equal(await page2.locator('.rv-pinned').count(), 1, "置顶区与普通列表分隔");
  // 再取消 G 置顶, 恢复只置顶 P, 供后续步骤沿用
  await page2.hover('.ci.top[data-room="' + G + '"]');
  await page2.locator('.ci.top[data-room="' + G + '"] [data-cpin]').click();
  await page2.waitForFunction((p) => {
    const rows = Array.from(document.querySelectorAll(".rv-pinned .ci.top"));
    return rows.length === 1 && rows[0].getAttribute("data-room") === p && document.querySelectorAll(".ci.top").length === 2;
  }, P, { timeout: 5000 });

  // 3) 已完成: 在 page2 标 G 已完成 → 从「全部」消失, 「已完成」筛选可见; 新上下文仍保留
  await page2.hover('.ci.top[data-room="' + G + '"]');
  await page2.locator('.ci.top[data-room="' + G + '"] [data-cdone]').click();
  await page2.waitForFunction(() => document.querySelectorAll(".ci.top").length === 1, null, { timeout: 5000 });
  assert.deepEqual(await topRooms(page2), [P], "标记完成后 G 从全部列表收起");
  assert.ok(posts.some((b) => b.op === "done" && b.room === G && b.value && b.value.seq >= 1), "done POST 带 {at,seq} 基线");
  await page2.click('[data-lf="completed"]');
  await page2.waitForFunction((g) => { const rows = Array.from(document.querySelectorAll(".ci.top")); return rows.length === 1 && rows[0].getAttribute("data-room") === g; }, G, { timeout: 5000 });
  const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page3 = await ctx3.newPage();
  await page3.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page3.waitForSelector(".ci.top", { timeout: 10000 });
  await page3.waitForTimeout(500);
  assert.deepEqual(await topRooms(page3), [P], "新环境 done 状态来自服务端 (G 仍收起)");
  await page3.click('[data-lf="completed"]');
  await page3.waitForFunction((g) => { const rows = Array.from(document.querySelectorAll(".ci.top")); return rows.length === 1 && rows[0].getAttribute("data-room") === g; }, G, { timeout: 5000 });
  // 4) 新消息来了 (room last seq/at 增长): 已完成不被自动取消, 仍在「已完成」
  msgSeq += 3; msgAt = T0 + 60_000;
  await page3.waitForTimeout(200);
  await page3.reload({ waitUntil: "domcontentloaded" });
  await page3.waitForSelector(".ci.top", { timeout: 10000 });
  await page3.waitForTimeout(500);
  await page3.click('[data-lf="all"]');   // 上一轮停在「已完成」筛选 (localStorage), 切回全部
  await page3.waitForFunction(() => document.querySelectorAll(".ci.top").length === 1, null, { timeout: 5000 });
  assert.deepEqual(await topRooms(page3), [P], "新消息不自动取消已完成");
  await page3.click('[data-lf="completed"]');
  await page3.waitForFunction((g) => { const rows = Array.from(document.querySelectorAll(".ci.top")); return rows.length === 1 && rows[0].getAttribute("data-room") === g; }, G, { timeout: 5000 });
  assert.deepEqual(errs, [], "页面无 JS 报错");
  await ctx.close(); await ctx2.close(); await ctx3.close();

  // 5) 时间筛选器已移除: 旧 room 不再被时间窗过滤, 全部可见; 置顶区随列表一起滚动 (不吸顶)
  const vk = "role:" + ROLE;
  store.viewers[vk] = { ...prefsOf(vk), pin: {} };   // 清掉前面 P 的 pin, 本轮只验证 OLD 置顶
  withOld = true;
  const ctx4 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page4 = await ctx4.newPage();
  const errs4 = []; page4.on("pageerror", (e) => errs4.push(String(e)));
  await page4.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page4.waitForSelector(".ci.top", { timeout: 10000 });
  await page4.waitForFunction(() => document.querySelectorAll(".ci.top").length === 3, null, { timeout: 10000 });
  assert.equal(await page4.locator('.sp[data-dd="win"]').count(), 0, "时间筛选器已移除");
  assert.equal(await page4.locator('.ci.top[data-room="' + OLD + '"]').count(), 1, "旧 room 不再被时间窗过滤");
  assert.equal(await page4.locator('.ci.top[data-room="' + OLD2 + '"]').count(), 1, "更旧的 room 也不被过滤");
  await page4.hover('.ci.top[data-room="' + OLD + '"]');
  await page4.locator('.ci.top[data-room="' + OLD + '"] [data-cpin]').click();
  await page4.waitForFunction((o) => !!document.querySelector('.rv-pinned .ci.top[data-room="' + o + '"]'), OLD, { timeout: 5000 });
  assert.equal(await page4.locator('.rv-pinned > .rv-pin-sep').count(), 1, "置顶行下方有 separator");
  assert.equal(await page4.locator('.rv-pinned [data-room="' + P + '"]').count(), 0, "未置顶房间不在置顶区");
  await page4.addStyleTag({ content: CSS });
  assert.equal(await page4.locator('.rv-pinned').evaluate((e) => getComputedStyle(e).position), "static", "置顶区不吸顶, 随列表滚动");
  assert.equal(await page4.locator('.rv-list').evaluate((e) => getComputedStyle(e).overflowY), "auto", "列表区 (.rv-list) 才是滚动容器");
  assert.equal(await page4.locator('.rv-pinned [data-room="' + OLD + '"] [data-cpin].on').count(), 1, "置顶行图标仍为已置顶态");
  assert.deepEqual(errs4, [], "第 5 步页面无 JS 报错");
  await ctx4.close();
  // 6) 嵌套 chat item 标记已完成: 键 <成员, room>, 与顶层是否被标无关; 老键 (裸 room id) 仍可读
  withOld = false; withKid = true;
  store.viewers[vk] = { done: {}, pin: {} };
  const ctx5 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page5 = await ctx5.newPage();
  const errs5 = []; page5.on("pageerror", (e) => errs5.push(String(e)));
  await page5.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page5.waitForSelector(".ci.kid", { timeout: 10000 });
  await page5.click('[data-lf="all"]');
  const KEY = ROLE_B + " » " + G;
  const kidSel = '.ci.kid[data-dkey="' + KEY + '"]';
  assert.equal(await page5.locator(kidSel).count(), 1, "嵌套行带 <成员, room> 键");
  assert.equal(await page5.locator(kidSel + " [data-cpin]").count(), 0, "嵌套行不给置顶");
  await page5.hover(kidSel);
  await page5.locator(kidSel + " [data-cdone]").click();
  assert.ok(posts.some((b) => b.op === "done" && b.room === KEY && b.value && b.value.seq >= 1), "嵌套项 done POST 的键 = <成员, room>: " + JSON.stringify(posts.slice(-3)));
  await page5.waitForFunction((k) => !document.querySelector('.ci.kid[data-dkey="' + k + '"]'), KEY, { timeout: 5000 });
  assert.equal(await page5.locator('.ci.top[data-room="' + G + '"]').count(), 1, "标嵌套项不连带顶层: 顶层仍在全部里");
  await page5.click('[data-lf="completed"]');
  await page5.waitForFunction((k) => !!document.querySelector('.ci[data-dkey="' + k + '"]'), KEY, { timeout: 5000 });
  assert.equal(await page5.locator('.ci.top').count(), 0, "顶层没标记, 不在已完成里; 只有嵌套项单独出现");
  assert.equal(await page5.locator('.ci[data-dkey="' + KEY + '"] [data-cdone].on').count(), 1, "已完成里的嵌套项勾子为已标记态");
  // 取消: 回到全部里它的树下
  await page5.hover('.ci[data-dkey="' + KEY + '"]');
  await page5.locator('.ci[data-dkey="' + KEY + '"] [data-cdone]').click();
  await page5.waitForFunction(() => document.querySelectorAll(".ci").length === 0, null, { timeout: 5000 });
  assert.ok(posts.some((b) => b.op === "done" && b.room === KEY && b.value === null), "取消 POST value=null");
  // 老数据: 裸 room id 的顶层标记仍然生效, 与嵌套标记并存
  store.viewers[vk] = { done: { [G]: { at: T0, seq: 1 } }, pin: {} };
  const ctx6 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page6 = await ctx6.newPage();
  await page6.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE), { waitUntil: "domcontentloaded" });
  await page6.waitForSelector(".ci", { timeout: 10000 });
  await page6.waitForTimeout(500);
  await page6.click('[data-lf="completed"]');
  await page6.waitForFunction((g) => !!document.querySelector('.ci.top[data-room="' + g + '"]'), G, { timeout: 5000 });
  assert.equal(await page6.locator(".ci.kid").count(), 1, "顶层(老键)已完成, 其下游仍随它显示, 不丢");
  assert.deepEqual(errs5, [], "第 6 步页面无 JS 报错");
  await ctx5.close(); await ctx6.close();
  console.log("list-prefs.dom.mjs ok");
} finally {
  await browser.close();
  server.close();
}
