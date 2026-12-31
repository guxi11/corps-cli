// DOM 验收 (手动跑, 不进 CI): 抽屉 / 依赖树 / 统计 / 我 面板的手机适配 (B6 · M-18 / M-19 / M-21 / M-24) ——
//   依赖树抽屉 (成员 / 依赖页签 · 默认进行中 · 页签热区 · 一屏卡数 · 字号地板 · 系统返回只关抽屉) · 统计 / 我 面板 (只留一个返回 · 副标题单行 · 触摸读图 · 表格右缘渐隐 · 字号) · 面板进返回栈。
// 真实 chat-http 路由 + 真实 web/chat.js (登录态由夹具 /api/web/me 给), 390 / 360 两档。
// 跑法: LD_LIBRARY_PATH=$HOME/.cache/corps-shot-libs/root/usr/lib/x86_64-linux-gnu node --import tsx tests/mobile-panels.dom.mjs
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) { console.log("mobile-panels: 跳过 (playwright 不在 node_modules)"); process.exit(0); }
const { createChatRoutes, chatRouteTable } = await import("../src/shared/chat-http.ts");
const { buildRoomFacts } = await import("../src/shared/room-view.ts");
const { applyOp, DAEMON, emptyRoom, dutyKey, whoKey } = await import("../src/shared/room.ts");
const { createMeReader } = await import("../src/shared/me-view.ts");
const { meUser } = await import("../src/shared/user-id.ts");
const { appendStat, createStatsReader } = await import("../src/shared/stats-store.ts");

const H1 = { kind: "human", id: "U1" }, G = "chat:wrG", now = Date.now();
const names = ["alice", "bob", "carol", "dave", "erin", "frank"];
const W = names.map((_, i) => "w" + String(i + 1).padStart(12, "0"));
const wz = (i) => ({ kind: "wizard", id: W[i] });
const room = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: now - 90000000, room: G, kind: "wecom-group", by: DAEMON });
  W.forEach((id, i) => applyOp(s, { op: "join", at: now - 89000000 + i, room: G, who: wz(i), ord: i + 1, via: "founder", by: DAEMON }));
  applyOp(s, { op: "join", at: now - 88000000, room: G, who: H1, ord: 9, via: "founder", by: DAEMON });
  let seq = 1;
  const ask = (id, from, to, at, text, extra = {}) => applyOp(s, { op: "msg", at, room: G, id, seq: seq++, author: from, ord: 1, speak: "member", kind: "ask", text, to: [to], wake: [to], ...extra });
  const done = (id, re, from, to, at, st = "done") => applyOp(s, { op: "msg", at, room: G, id, seq: seq++, author: from, ord: 1, speak: "member", kind: "reply", status: st, re: [re], to: [to], text: "已完成, 见 commit abc1234", wake: [], closes: [dutyKey(re, whoKey(from))] });
  // 40 条已交代 + 3 取消 + 8 条进行中 (其中 2 条是子件) + 1 条人开给 wizard 的
  for (let i = 0; i < 40; i++) { const a = wz(i % 6), b = wz((i + 1) % 6), at = now - 80000000 + i * 1000000; ask("d" + i + ".1", a, b, at, "第 " + i + " 项: 把模块 " + i + " 的窄屏适配做完并自验"); done("d" + i + ".2", "d" + i + ".1", b, a, at + 500000); }
  for (let i = 0; i < 3; i++) { const at = now - 30000000 + i * 1000000; ask("c" + i + ".1", wz(0), wz(2), at, "已取消的事项 " + i); done("c" + i + ".2", "c" + i + ".1", wz(0), wz(2), at + 1000, "canceled"); }
  for (let i = 0; i < 8; i++) { const a = i % 3 === 0 ? H1 : wz(i % 6), b = wz((i + 2) % 6), at = now - 3600000 * (i + 1); ask("o" + i + ".1", a, b, at, "进行中: 第 " + i + " 件, 需要给移动端抽屉做触屏适配并写测试"); }
  ask("o8.1", wz(1), wz(3), now - 600000, "子件: 补测试", { for: "o0.1" });
  applyOp(s, { op: "msg", at: now - 500000, room: G, id: "n1.1", seq: seq++, author: wz(2), ord: 1, speak: "member", kind: "reply", status: "need", re: ["o0.1"], to: [H1], text: "方案 A 还是 B?", wake: [] });
  return s;
})();
// 同一个群 G 的「没有任何 duty」版本 (S.gsTab 跨 room 记忆回退用例: 页面开着时把 facts 换成它, 等轮询刷新)
const roomBare = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: now - 90000000, room: G, kind: "wecom-group", by: DAEMON });
  W.forEach((id, i) => applyOp(s, { op: "join", at: now - 89000000 + i, room: G, who: wz(i), ord: i + 1, via: "founder", by: DAEMON }));
  applyOp(s, { op: "join", at: now - 88000000, room: G, who: H1, ord: 9, via: "founder", by: DAEMON });
  applyOp(s, { op: "msg", at: now - 7000, room: G, id: "q1.1", seq: 1, author: wz(0), ord: 1, speak: "member", kind: "say", text: "这个群还没派过活", wake: [] });
  return s;
})();
const records = [{ kind: "chat", id: "tk", createdAt: now - 9000, target: "chat:wrG#alice" }];
const store = { get: (id) => records.find((r) => r.id === id), list: () => records };
const NAMES = { nameOf: (w) => (w.kind === "human" ? "张一" : names[W.indexOf(w.id)] ?? "x"), roomLabel: (r) => r };
const facts = {
  wizards: W.map((id, i) => ({ target: "chat:wrG#" + names[i], name: names[i], uid: id, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy: i < 2, alive: true, bornAt: now - 9000, lastActivity: now - 100 * i, summary: "" })),
  rooms: buildRoomFacts([room], NAMES), plans: [], schedules: [], chatNames: { [G]: "群G" }, names: { ...Object.fromEntries(W.map((id, i) => [id, names[i]])), U1: "张一" }, humanNames: { "human:U1": "张一" },
};
// 我面板
const usersDir = mkdtempSync(join(tmpdir(), "b6-me-"));
{ const dir = join(usersDir, meUser(H1.id)); mkdirSync(dir, { recursive: true }); const h = (n) => now - n * 3600_000;
  const P = (k, at, cls, prediction, rule) => ({ t: "predict", at, key: k + "@human:U1", room: G, cls, prediction, ...(rule ? { rule } : {}) });
  const O = (k, at, verdict, actual, affirm) => ({ t: "outcome", at, key: k + "@human:U1", verdict, actual, affirm });
  const rows = [P("m1.1", h(5), "A2", "选 A: 改动面小, 先落地再说", "R1"), O("m1.1", h(4.9), "agree", "好, 就 A", true), P("m4.2", h(4), "A3", "会让它先 push 到 main 再发版"), O("m4.2", h(3.9), "opposite", "先别推, 等我看完 diff", false), P("m5.3", h(3), "A2", "选 B (保持现状, 不加兼容层)", "R2"), O("m5.3", h(2.9), "partial", "B, 但命名要改成 meView", false)];
  writeFileSync(join(dir, "decisions.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(dir, "profile.md"), ["# 已采纳的规则", "- R1 · 情境: 成员给出 A/B 方案, 其中一个是继续推进 · 选择: 选推进落地的那个 · 范围: 全部 · 档位: 建议 · 证据: m1.1,m2.3,m9.1", "- R2 · 情境: 命名 / 兼容层的取舍 · 选择: 不留旧名, 不加兼容层 · 范围: corps 仓库 · 档位: 自动 · 证据: m3.2,m3.5"].join("\n"));
  writeFileSync(join(dir, "candidates.jsonl"), JSON.stringify({ id: "C1", at: h(6), situation: "git pull 被未提交改动拦住", choice: "stash 后对齐 origin", scope: "全部", evidence: ["x.1", "x.2", "x.3"], status: "briefed" }) + "\n");
  writeFileSync(join(dir, "state.json"), JSON.stringify({ start: h(7), hours: 24, ruleStats: { R1: { hit: 2, overturned: 0 } } })); }
// 统计
const sdir = mkdtempSync(join(tmpdir(), "b6-st-"));
for (let i = 0; i < 160; i++) { const t = now - i * 120000; const m = i % 3 ? "claude-sonnet-5-5" : "claude-opus-5-5"; const w = "chat:wrG#" + names[i % 6];
  appendStat(sdir, { k: "c", t, id: "m" + i, w, m, d: 2000 + (i * 137) % 9000, f: 600 + (i * 53) % 1500, i: 3, o: 200 + (i * 31) % 900, cr: 40000 + i * 100, cw: 2000 });
  appendStat(sdir, { k: "t", s: t - 90000, e: t, w, m, n: 3, id: "t" + i, x: "s" + (i % 6) });
  appendStat(sdir, { k: "s", t, wk: i % 4, pk: i % 3 === 0 ? 1 : 0, id: 2, cd: 3, ow: i % 5 === 0 ? 1 : 0 }); }
let roomNow = room;   // 测试里可换成 roomBare (无 duty 版)
const rooms = { ids: () => [G], get: () => roomNow };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, createStatsReader(sdir), undefined, { authn: () => ({ who: H1 }) }, createMeReader(usersDir));
const table = chatRouteTable(routes);
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  if (u.pathname === "/api/web/me") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ok: true, who: { id: "U1", name: "张一", transport: "web" }, rooms: [G], anyAgent: true, perMinute: 6 })); }
  const h = table["GET " + u.pathname] ?? (u.pathname === "/api/me" ? routes.me : undefined);
  if (!h) { res.statusCode = 404; res.end("no"); return; }
  h(req, res, u);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const css = readFileSync(new URL("../src/web/chat.css", import.meta.url), "utf8");
const roomUrl = base + "/role?id=tk&role=" + encodeURIComponent("human:U1") + "&room=" + encodeURIComponent(G);
const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
const fails = [];
const check = (name, fn) => { try { fn(); } catch (e) { fails.push(name + ": " + e.message.split("\n")[0]); } };
// 字号体检: 元素自己有文字且字号 < floor 的 (svg <text> 同样算), 返回 "标签.类 字号" 列表
const smallOf = (page, root, floor, skip) => page.evaluate(([root, floor, skip]) => {
  const out = {};
  document.querySelectorAll(root + " *").forEach((e) => {
    if (skip && e.closest(skip)) return;
    if (![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) return;
    const fs = parseFloat(getComputedStyle(e).fontSize);
    if (fs < floor) { const k = e.tagName.toLowerCase() + "." + String(e.getAttribute("class") || "").split(" ")[0] + " " + fs; out[k] = (out[k] || 0) + 1; }
  });
  return out;
}, [root, floor, skip || ""]);
try {
  for (const vp of [[390, 844], [360, 780]]) {
    const tag = vp.join("x") + " ";
    const ctx = await browser.newContext({ viewport: { width: vp[0], height: vp[1] }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    const errs = []; page.on("pageerror", (e) => errs.push(String(e)));

    // ── 1. 依赖树抽屉 (room) ──
    await page.goto(roomUrl, { waitUntil: "load" });
    await page.waitForSelector(".rv-msg", { timeout: 8000 });
    const h0 = await page.evaluate(() => history.length);
    await page.click("#gs-open");
    await page.waitForSelector(".gside.sheet .gs-tabs", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(500);   // 抽屉滑入动画 (.18s) 走完再量
    const d = await page.evaluate(() => {
      const r = (e) => { const b = e.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), h: Math.round(b.height), w: Math.round(b.width) }; };
      const vis = (e) => !!e && getComputedStyle(e).display !== "none" && e.getBoundingClientRect().height > 0;
      const tabs = [...document.querySelectorAll(".gside.sheet .gs-tabs [data-gstab]")];
      const segs = [...document.querySelectorAll(".gside.sheet .dag-seg button")];
      const cards = [...document.querySelectorAll(".gside.sheet .du-card")].filter(vis);
      const hot = (b) => { const q = b.getBoundingClientRect(), x = (q.left + q.right) / 2; return [q.top - 5, q.bottom + 5].map((y) => { const e = document.elementFromPoint(x, y); return !!(e && e.closest("button") === b); }); };
      const sheet = document.querySelector(".gside.sheet"), cs = getComputedStyle(sheet);
      return {
        tabs: tabs.map((t) => ({ k: t.getAttribute("data-gstab"), sel: t.getAttribute("aria-selected"), ...r(t) })),
        segOn: (document.querySelector(".gside.sheet .dag-seg button.on") || {}).textContent || "",
        segHot: segs.map((b) => ({ h: r(b).h, hot: hot(b) })),
        membersVisible: vis(document.querySelector(".gside.sheet .cx-members")),
        dutiesVisible: vis(document.querySelector("#cx-duties")),
        firstCardTop: cards.length ? r(cards[0]).t : -1,
        cardsInScreen: cards.filter((c) => r(c).b <= innerHeight).length,
        sheetMaxH: cs.maxHeight, sheetRadius: cs.borderRadius, sheetPos: cs.position,
        sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
      };
    });
    check(tag + "抽屉有「成员 / 依赖」页签", () => assert.deepEqual(d.tabs.map((t) => t.k), ["members", "duties"], JSON.stringify(d.tabs)));
    check(tag + "页签热区 ≥40px", () => assert.ok(d.tabs.length === 2 && d.tabs.every((t) => t.h >= 40), JSON.stringify(d.tabs)));
    check(tag + "有进行中的事: 默认落在「依赖」页签, 成员段收起", () => { assert.equal((d.tabs.find((t) => t.sel === "true") || {}).k, "duties"); assert.equal(d.membersVisible, false); assert.equal(d.dutiesVisible, true); });
    check(tag + "依赖默认「进行中」(没人选过时)", () => assert.match(d.segOn, /进行中/, d.segOn));
    check(tag + "全部 / 进行中 页签点击热区 ≥40px (上下各外撑)", () => assert.ok(d.segHot.length === 2 && d.segHot.every((s) => s.hot[0] && s.hot[1]), JSON.stringify(d.segHot)));
    check(tag + "依赖卡紧跟页签 / 过滤条 (首卡 <260px), 一屏 ≥7 张 (780 高的机型 ≥6)", () => { assert.ok(d.firstCardTop > 0 && d.firstCardTop < 260, "first top " + d.firstCardTop); assert.ok(d.cardsInScreen >= (vp[1] >= 800 ? 7 : 6), "cards " + d.cardsInScreen); });
    check(tag + "抽屉不横向溢出; 是右侧全高抽屉 (旧 72vh 底部 sheet 规则不生效)", () => { assert.equal(d.sw, d.cw); assert.equal(d.sheetMaxH, "none"); assert.equal(d.sheetRadius, "0px"); assert.equal(d.sheetPos, "fixed"); });
    const small1 = await smallOf(page, ".gside.sheet", 12, ".cx-hn, .av-x, .du-pill, .dag-seg b, .gs-n, .smi, .gs-gear");
    check(tag + "抽屉内元信息字号 ≥12px (徽标 / 头像字例外)", () => assert.deepEqual(small1, {}));
    const grow = await page.evaluate(() => { const e = document.querySelector(".gside.sheet .du-m"); return e ? parseFloat(getComputedStyle(e).fontSize) : 0; });
    check(tag + ".du-m 12px", () => assert.ok(grow >= 12, String(grow)));
    // 页签切换: 成员页签 → 成员段可见、依赖段收起; 再切回
    await page.click('.gside.sheet [data-gstab="members"]', { timeout: 2000 }).catch(() => {});
    const m = await page.evaluate(() => ({ mem: document.querySelectorAll(".gside.sheet .gs-mem").length, memVis: getComputedStyle(document.querySelector(".gside.sheet .cx-members")).display !== "none", dutiesHidden: getComputedStyle(document.querySelector("#cx-duties")).display === "none", sel: (document.querySelector(".gs-tabs [aria-selected=true]") || {}).dataset?.gstab }));
    check(tag + "切到「成员」: 成员段可见 / 依赖段收起", () => { assert.ok(m.mem >= 7 && m.memVis && m.dutiesHidden && m.sel === "members", JSON.stringify(m)); });
    const smallM = await smallOf(page, ".gside.sheet", 12, ".cx-hn, .av-x, .du-pill, .dag-seg b, .gs-n, .smi, .gs-gear");
    check(tag + "成员页签字号 ≥12px", () => assert.deepEqual(smallM, {}));
    await page.click('.gside.sheet [data-gstab="duties"]', { timeout: 2000 }).catch(() => {});
    // 系统返回只关抽屉
    const h1 = await page.evaluate(() => history.length);
    check(tag + "开抽屉压一格历史", () => assert.equal(h1, h0 + 1));
    await page.goBack(); await page.waitForTimeout(300);
    const b = await page.evaluate(() => ({ sheet: !!document.querySelector(".gside.sheet:not([hidden])"), room: !!document.querySelector(".rv-msg"), path: location.pathname }));
    check(tag + "系统返回只关抽屉, 留在聊天里", () => assert.deepEqual(b, { sheet: false, room: true, path: "/role" }));
    // 轮询里的 syncUrl 会 replaceState(null) 抹掉抽屉格上的 {sheet:1} 标记; popstate 只认 S.stack (不读 history.state), 所以抹掉后系统返回仍只关抽屉、一下就够
    {
      await page.evaluate(() => { window.__sameDoc2 = 1; });
      await page.click("#gs-open"); await page.waitForTimeout(300);
      const wiped = await page.waitForFunction(() => !(history.state && history.state.sheet), null, { timeout: 12000 }).then(() => true, () => false);
      if (!wiped) await page.evaluate(() => history.replaceState(null, "", location.href));   // 轮询没赶上就手工抹 (等价于 syncUrl 的动作)
      const len = await page.evaluate(() => history.length);
      await page.goBack(); await page.waitForTimeout(400);
      const w = await page.evaluate(() => ({ sheet: !!document.querySelector(".gside.sheet:not([hidden])"), room: !!document.querySelector(".rv-msg"), same: window.__sameDoc2 === 1, path: location.pathname }));
      check(tag + "抽屉格 state 被轮询抹掉后: 系统返回一下就只关抽屉 (同一文档)" + (wiped ? "" : " [手工抹]"), () => assert.deepEqual(w, { sheet: false, room: true, same: true, path: "/role" }, JSON.stringify([wiped, len])));
    }
    // S.gsTab 跨 room 记忆: 上面最后点的是「依赖」(S.gsTab='duties'); 换成一个没有 duty 的 room 视图 (这里让事实源把 duty 清空, 等轮询刷新),
    // 抽屉不能停在空白的依赖页签上, 要回退「成员」
    await page.click("#gs-open"); await page.waitForTimeout(400);
    const factsFull = facts.rooms;
    roomNow = roomBare; facts.rooms = buildRoomFacts([roomBare], NAMES);
    const g2ok = await page.waitForFunction(() => { const t = document.querySelector(".gs-tabs [aria-selected=true]"); return t && t.dataset.gstab === "members"; }, null, { timeout: 20000 }).then(() => true, () => false);
    roomNow = room; facts.rooms = factsFull;
    const g2 = await page.evaluate(() => ({ sel: (document.querySelector(".gs-tabs [aria-selected=true]") || {}).dataset?.gstab, body: document.querySelector("#cx-body")?.getAttribute("data-gtab"), memVis: getComputedStyle(document.querySelector(".gside.sheet .cx-members")).display !== "none", duty: (document.querySelector('.gs-tabs [data-gstab="duties"] b') || {}).textContent }));
    check(tag + "无 duty 的 room: 抽屉回退「成员」页签 (不落空白的「依赖」)", () => assert.ok(g2ok && g2.sel === "members" && g2.body === "members" && g2.memVis && g2.duty === "0", JSON.stringify(g2)));
    await page.goBack(); await page.waitForTimeout(300);
    // 窄屏安全区: 抽屉正文右侧留出横屏刘海
    check("css: 抽屉正文有 safe-area 右 / 底留白", () => assert.match(css, /\.gside\.sheet \.cx-body\s*\{[^}]*safe-area-inset-right/));

    // ── 2. 统计 / 我 面板 ──
    for (const pane of ["stats", "me"]) {
      await page.goto("about:blank");   // 只差 #hash 的跳转不会重载页面 (BOOT_HASH 只在启动时读)
      await page.goto(roomUrl + "#" + pane, { waitUntil: "load" });
      await page.waitForSelector(pane === "stats" ? ".st-sec" : ".me-sec", { timeout: 8000 });
      await page.waitForTimeout(600);
      const p = await page.evaluate(() => {
        const r = (e) => { const b = e.getBoundingClientRect(); return { h: Math.round(b.height), w: Math.round(b.width) }; };
        const vis = (e) => !!e && getComputedStyle(e).display !== "none" && e.getBoundingClientRect().height > 0;
        const sub = document.querySelector(".chathead .rv-sub");
        return { rvBack: vis(document.querySelector("#rv-back")), tbBack: vis(document.querySelector("#tb-back")), head: r(document.querySelector(".chathead")).h, sub: sub ? r(sub).h : -1, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
      });
      check(tag + pane + ": 只留一个返回 (顶栏左上 ‹)", () => { assert.equal(p.rvBack, false); assert.equal(p.tbBack, true); });
      check(tag + pane + ": 副标题单行, 顶栏 ≤76px", () => { assert.ok(p.sub > 0 && p.sub <= 24, "sub " + p.sub); assert.ok(p.head <= 76, "head " + p.head); });
      check(tag + pane + ": 不横向溢出", () => assert.equal(p.sw, p.cw));
      const sm = await smallOf(page, pane === "stats" ? "#stats-in" : "#me-in", 12, ".me-chip, .st-d, .st-ax, .st-sw, small");
      check(tag + pane + ": 元信息字号 ≥12px (芯片 / 角标 / 轴例外)", () => assert.deepEqual(sm, {}));
      if (pane === "stats") {
        const ax = await page.evaluate(() => { const t = document.querySelector(".st-ax"); return t ? parseFloat(getComputedStyle(t).fontSize) : 0; });
        check(tag + "统计轴字 ≥11px", () => assert.ok(ax >= 11, String(ax)));
        // 触摸读图: 点一下图, 十字线出现、读数有值 (只绑 mousemove 时点按不会触发)
        const c = page.locator(".st-chart").first();
        await c.scrollIntoViewIfNeeded();
        const bb = await c.boundingBox();
        await page.touchscreen.tap(bb.x + bb.width * 0.8, bb.y + bb.height / 2);
        await page.waitForTimeout(200);
        const t1 = await page.evaluate(() => { const cur = document.querySelector(".st-chart .st-cur"); return { cur: !!cur && cur.style.display !== "none", ro: [...document.querySelectorAll("[data-ro]")].map((e) => e.textContent.trim()).filter(Boolean).length, ta: getComputedStyle(document.querySelector(".st-chart")).touchAction }; });
        check(tag + "触摸点按统计图: 十字线 + 读数", () => assert.ok(t1.cur && t1.ro >= 1, JSON.stringify(t1)));
        check(tag + "统计图 touch-action 放行竖滚 (pan-y)", () => assert.equal(t1.ta, "pan-y"));
        // 点图外 = 收起
        await page.touchscreen.tap(bb.x + 4, Math.max(8, bb.y - 40));
        await page.waitForTimeout(200);
        const t2 = await page.evaluate(() => { const cur = document.querySelector(".st-chart .st-cur"); return !!cur && cur.style.display !== "none"; });
        check(tag + "点图外收起十字线", () => assert.equal(t2, false));
        // 表格右缘渐隐 (内容比容器宽时)
        const tb = await page.evaluate(() => { const w = document.querySelector(".st-tblw"); return { over: w.scrollWidth > w.clientWidth + 1, more: w.classList.contains("more") }; });
        check(tag + "宽表右缘有渐隐提示 (.more)", () => assert.ok(!tb.over || tb.more, JSON.stringify(tb)));
        await page.evaluate(() => { const w = document.querySelector(".st-tblw"); w.scrollLeft = w.scrollWidth; w.dispatchEvent(new Event("scroll")); });
        const tb2 = await page.evaluate(() => document.querySelector(".st-tblw").classList.contains("more"));
        check(tag + "滚到底渐隐消失", () => assert.equal(tb2, false));
      }
    }
    // ── 3. 面板进返回栈: 从列表点「统计」后系统返回 = 回列表 (不是把人带出页面) ──
    await page.goto(base + "/role?id=tk&role=" + encodeURIComponent("human:U1"), { waitUntil: "load" });
    await page.waitForSelector("#tb-back", { timeout: 8000 });
    await page.tap("#tb-back"); await page.waitForTimeout(400);   // 窄屏启动即在 detail: 先回列表
    await page.waitForSelector('.nav-tool[data-nav="stats"]', { state: "visible", timeout: 8000 });
    await page.evaluate(() => { window.__sameDoc = 1; });   // 返回后这个标还在 = 没离开页面 (整页重载 / 退到上一个文档会丢)
    await page.tap('.nav-tool[data-nav="stats"]', { timeout: 3000 });
    await page.waitForSelector(".st-sec", { timeout: 8000 });
    await page.goBack(); await page.waitForTimeout(400);
    const bk = await page.evaluate(() => ({ sameDoc: window.__sameDoc === 1, reading: document.querySelector(".app").classList.contains("reading"), path: location.pathname }));
    check(tag + "从列表点「统计」后系统返回 = 回列表 (同一文档, 不是退出页面)", () => assert.deepEqual(bk, { sameDoc: true, reading: false, path: "/role" }));
    // ── 3b. 返回后再点一次能打开 (回列表要把面板态一并收掉, 否则列表上的钮仍亮着, 第一下点它 = 「关面板」什么都不发生) ──
    for (const pane of ["stats", "me"]) {
      for (const via of ["系统返回", "顶栏 ‹"]) {
        const sel = '.nav-tool[data-nav="' + pane + '"]', panel = pane === "stats" ? ".st-sec" : ".me-sec";
        const shown = () => page.waitForSelector(panel, { state: "visible", timeout: 3000 }).then(() => true, () => false);
        // 每例都从干净的列表态起 (整页重载, 不让上一例的残留态影响这一例)
        await page.goto(base + "/role?id=tk&role=" + encodeURIComponent("human:U1"), { waitUntil: "load" });
        await page.waitForSelector("#tb-back", { timeout: 8000 });
        await page.tap("#tb-back"); await page.waitForTimeout(400);
        await page.waitForSelector(sel, { state: "visible", timeout: 8000 });
        await page.tap(sel, { timeout: 3000 });
        const first = await shown();
        if (via === "系统返回") await page.goBack(); else await page.tap("#tb-back");
        await page.waitForTimeout(400);
        const st = await page.evaluate((s) => { const b = document.querySelector(s); return { on: b.classList.contains("on"), pressed: b.getAttribute("aria-pressed"), reading: document.querySelector(".app").classList.contains("reading") }; }, sel);
        check(tag + pane + " " + via + "回列表: 面板钮不再亮着", () => { assert.equal(first, true); assert.deepEqual(st, { on: false, pressed: "false", reading: false }); });
        await page.tap(sel, { timeout: 3000 });
        const reopened = await shown();
        check(tag + pane + " " + via + "回列表后第一下点钮就能打开面板", () => assert.equal(reopened, true));
      }
    }
    // ── 3b2. 顶栏 ‹ 的 else 分支 (栈顶不是 'list' 格 = 没有可 history.back() 的格): 也要收掉面板态 —— 钮不亮、URL 去掉 #、第一下点钮就打开 ──
    // 入口两种: ① 窄屏深链 #stats / #me 且不带 room (启动栈里是否有 list 格以实测为准, 两种都得对) ② 宽屏打开面板后缩到窄屏 (宽屏 pushNav 不压 list 格, 栈空)
    for (const pane of ["stats", "me"]) {
      for (const how of ["窄屏无 room 深链", "宽屏开面板后缩窄"]) {
        const sel = '.nav-tool[data-nav="' + pane + '"]', panel = pane === "stats" ? ".st-sec" : ".me-sec";
        await page.goto("about:blank");
        if (how === "宽屏开面板后缩窄") await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(base + "/role?id=tk&role=" + encodeURIComponent("human:U1") + (how === "窄屏无 room 深链" ? "" : "&room=" + encodeURIComponent(G)) + "#" + pane, { waitUntil: "load" });
        await page.waitForSelector(panel, { state: "visible", timeout: 8000 });
        if (how === "宽屏开面板后缩窄") { await page.setViewportSize({ width: vp[0], height: vp[1] }); await page.waitForTimeout(300); }
        await page.waitForSelector("#tb-back", { state: "visible", timeout: 8000 });
        await page.tap("#tb-back"); await page.waitForTimeout(500);
        const st = await page.evaluate((s) => { const b = document.querySelector(s); return { on: b.classList.contains("on"), pressed: b.getAttribute("aria-pressed"), reading: document.querySelector(".app").classList.contains("reading"), hash: location.hash }; }, sel);
        check(tag + how + " #" + pane + " 点顶栏 ‹: 钮不亮 / URL 去掉 # / 回到列表", () => assert.deepEqual(st, { on: false, pressed: "false", reading: false, hash: "" }));
        await page.tap(sel, { timeout: 3000 });
        const opened = await page.waitForSelector(panel, { state: "visible", timeout: 3000 }).then(() => true, () => false);
        check(tag + how + " #" + pane + " 回列表后第一下点钮就打开", () => assert.equal(opened, true));
      }
    }
    await page.setViewportSize({ width: vp[0], height: vp[1] });
    // ── 3c. 「我」面板数字字段统一 Number(): 字符串 / 带标签的值不能原样进 HTML ──
    {
      const EVIL = '<i id="meN-evil">9</i>';
      await page.route(/\/api\/me(\?|$)/, async (route) => {
        const r = await route.fetch(); const j = await r.json();
        if (j.shadow) j.shadow.hours = EVIL;
        if (j.stats) { j.stats.waiting = EVIL; j.stats.lapsed = "7"; Object.values(j.stats.byClass || {}).forEach((v) => { v.n = EVIL; v.agree = EVIL; }); }
        (j.rules || []).forEach((x) => { x.hit = EVIL; x.overturned = "3"; });
        await route.fulfill({ response: r, json: j });
      });
      await page.goto("about:blank");
      await page.goto(roomUrl + "#me", { waitUntil: "load" });
      await page.waitForSelector(".me-sec", { timeout: 8000 });
      await page.waitForTimeout(600);
      const nn = await page.evaluate(() => ({ evil: document.querySelectorAll("#meN-evil").length, txt: document.querySelector("#me-in").innerText, rule: (document.querySelectorAll("#me-in .me-sec")[1] || {}).innerText || "" }));
      check(tag + "我面板: 数字字段带标签的值不进 HTML (Number() 后输出)", () => { assert.equal(nn.evil, 0); assert.ok(!nn.txt.includes("meN-evil")); });
      check(tag + "我面板: 字符串数字照常当数字显示 / 非数字落 0", () => { assert.match(nn.rule, /命中 0 · 推翻 3/, nn.rule); assert.match(nn.txt, /0\s*等你答复/, nn.txt.slice(0, 200)); });
      await page.unroute(/\/api\/me(\?|$)/);
    }
    check(tag + "无脚本错误", () => assert.deepEqual(errs, []));
    await ctx.close();
  }
} finally { await browser.close(); server.close(); }
if (fails.length) { console.error("mobile-panels FAIL (" + fails.length + "):\n - " + fails.join("\n - ")); process.exit(1); }
console.log("mobile-panels ok");
