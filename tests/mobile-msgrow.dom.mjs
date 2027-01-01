// DOM 验收 (手动跑, 不进 CI): 消息行手机适配 (B4 · M-11 / M-15 / M-17 .pub / M-21) —— need 一键回复 (整宽 ≥44px, 点了带引用进输入框并聚焦) · 顶栏小控件热区 · 字号地板 · 头像单字形 · 展开的过程框占满消息列。
// 真实 chat-http 路由 + 真实 web/chat.js (登录态由夹具 /api/web/me 给), 390 / 360 两档 + 宽屏对照。
// 跑法: LD_LIBRARY_PATH=$HOME/.cache/corps-shot-libs/root/usr/lib/x86_64-linux-gnu node --import tsx tests/mobile-msgrow.dom.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) { console.log("mobile-msgrow: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

const { createChatRoutes, chatRouteTable } = await import("../src/shared/chat-http.ts");
const { buildRoomFacts } = await import("../src/shared/room-view.ts");
const { applyOp, DAEMON, emptyRoom } = await import("../src/shared/room.ts");

const A = "w" + "1".padStart(12, "0"), H1 = { kind: "human", id: "U1" };
const G = "chat:wrG";
const now = Date.now();
const role = "chat:wrG#alice";
const turns = [];
const room = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: now - 10000, room: G, kind: "wecom-group", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9500, room: G, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9400, room: G, who: H1, ord: 2, via: "founder", by: DAEMON });
  return s;
})();
const toolUse = (id, toolName, input, ts) => ({ t: "tool_use", toolUseId: id, toolName, toolInput: input, ts });
const sayMsg = (id, seq, at, text, kind, status) => ({ op: "msg", at, room: G, id, seq, author: { kind: "wizard", id: A }, ord: 1, speak: "member", kind, text, wake: [], ...(status ? { status } : {}) });
// 两轮写完账本 (closed): 各自写了一条消息; 第三轮还在跑, 也已写了一条 progress 消息。
const t1 = "t-done-1", t2 = "t-done-2", t3 = "t-live";
const m1at = now - 6000, m2at = now - 3000, m3at = now - 500;
applyOp(room, { op: "msg", at: now - 7000, room: G, id: "h0.1", seq: 0, author: H1, ord: 2, speak: "member", kind: "ask", text: "帮我把 B4 的方案定一下", to: [{ kind: "wizard", id: A }], wake: [{ kind: "wizard", id: A }] });
applyOp(room, { op: "msg", at: now - 2000, room: G, id: "n1.1", seq: 9, author: { kind: "wizard", id: A }, ord: 1, speak: "member", kind: "reply", status: "need", re: ["h0.1"], to: [H1], text: "方案 A 改动小, 方案 B 更彻底。要 A 还是 B? 另外 commit 要不要一起 push?", wake: [H1] });
applyOp(room, sayMsg("e1.1", 1, m1at, "第一轮回复", "say"));
applyOp(room, sayMsg("e2.1", 2, m2at, "第二轮回复", "say"));
applyOp(room, sayMsg("e3.1", 3, m3at, "进行中的一句", "say", "progress"));
turns.push(
  { kind: "turn", id: t1, createdAt: now - 6500, updatedAt: now - 5500, closed: true, target: role, sessionId: "s-1", userQuery: "q1",
    items: [toolUse("u1", "Bash", { command: "git status" }, now - 6400), toolUse("u1b", "Edit", { file_path: "/w/src/a.ts" }, now - 6300), { t: "text", body: "第一轮收尾 final reply 文本", ts: now - 5600, final: true }] },
  { kind: "turn", id: t2, createdAt: now - 3500, updatedAt: now - 2500, closed: true, target: role, sessionId: "s-1", userQuery: "q2",
    items: [toolUse("u2", "Bash", { command: "ls" }, now - 3400), { t: "text", body: "第二轮回复", ts: now - 2600, final: true }] },
  { kind: "turn", id: t3, createdAt: now - 1000, updatedAt: now - 400, closed: false, target: role, sessionId: "s-1", userQuery: "q3",
    items: [toolUse("u3", "Read", { file_path: "/w/src/b.ts" }, now - 900)] },
);
let records = [{ kind: "chat", id: "tk", createdAt: now - 9000, target: role }, ...turns];
const store = { get: (id) => records.find((r) => r.id === id), list: () => records };
const NAMES = { nameOf: (w) => (w.kind === "human" ? "张一" : "alice"), roomLabel: (r) => r };
const facts = {
  wizards: [{ target: role, name: "alice", uid: A, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy: true, alive: true, bornAt: now - 9000, lastActivity: now - 100, summary: "" }],
  rooms: buildRoomFacts([room], NAMES), plans: [], schedules: [], chatNames: { [G]: "群G" }, names: { [A]: "alice", U1: "张一" }, humanNames: { "human:U1": "张一" },
};
const rooms = { ids: () => [G], get: () => room };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: H1 }) });
const table = chatRouteTable(routes);
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  if (u.pathname === "/api/web/me") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ok: true, who: { id: "U1", name: "张一", transport: "web" }, rooms: [G], anyAgent: true, perMinute: 6 })); }
  const h = table["GET " + u.pathname];
  if (!h) { res.statusCode = 404; res.end("no"); return; }
  h(req, res, u);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

import { readFileSync } from "node:fs";
// glyphOf (头像只放一个字形) 从 chat.js 切出来直接测。
const js = readFileSync(new URL("../src/web/chat.js", import.meta.url), "utf8");
const ga = js.indexOf("  var glyphOf = function"), gb = js.indexOf("  var avatarHTML = function");
assert.ok(ga > 0 && gb > ga, "chat.js 的 glyphOf 段标记找不到了");
const glyphOf = new Function("window", js.slice(ga, gb) + "; return glyphOf;")(globalThis);
assert.equal(glyphOf("alice"), "a", "名字当 label 也只取首字, 不在方块里折行");
assert.equal(glyphOf("🐙"), "🐙");
assert.equal(glyphOf("👨‍👩‍👧x"), "👨‍👩‍👧", "ZWJ emoji 不被劈开");
assert.equal(glyphOf(""), "");

const roomUrl = base + "/role?id=tk&role=" + encodeURIComponent("human:U1") + "&room=" + encodeURIComponent(G);
const browser = await chromium.launch();
try {
  for (const [w, h] of [[390, 844], [360, 780]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(roomUrl, { waitUntil: "load" });
    await page.waitForSelector('.rv-msg[data-id="n1.1"] .rv-need-act .rv-rep-go', { timeout: 8000 });
    await page.waitForTimeout(800);
    const m = await page.evaluate(() => {
      const msg = document.querySelector('.rv-msg[data-id="n1.1"]'), go = msg.querySelector(".rv-rep-go"), r = go.getBoundingClientRect();
      const hdRep = msg.querySelector(".rv-hd .rv-rep:not(.rv-rep-go)");
      const other = document.querySelector('.rv-msg[data-id="e1.1"] .rv-hd .rv-rep');
      const edit = document.querySelector(".chathead .rv-ttl-edit"), er = edit.getBoundingClientRect();
      const hit = (x, y, el) => { const e = document.elementFromPoint(x, y); return !!(e && el.contains(e)); };
      // 合成的 monitor 钮 / 更早钮: 只验样式规则 (夹具里没有 monitor / 更早页)
      const mon = document.createElement("button"); mon.className = "rv-ttl-mon"; edit.parentNode.appendChild(mon);
      const ma = getComputedStyle(mon, "::after"), monAfter = { content: ma.content, top: ma.top, left: ma.left }, monMl = getComputedStyle(mon).marginLeft; mon.remove();
      const ol = document.createElement("button"); ol.className = "rv-older"; ol.textContent = "‹ 更早"; document.querySelector("#thread").appendChild(ol); const olH = ol.getBoundingClientRect().height; ol.remove();
      const small = [];
      document.querySelectorAll("#thread *, .chathead *").forEach((e) => {
        if (!e.childNodes.length || ![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) return;
        const cs = getComputedStyle(e); if (cs.display === "none") return;
        const fs = parseFloat(cs.fontSize), cls = String(e.className && e.className.baseVal === undefined ? e.className : "");
        if (fs < 12 && !/\b(av-x|cx-hn|rv-src|pub)\b/.test(cls) && !(e.tagName === "TIME" && e.closest(".rv-sys"))) small.push(e.tagName.toLowerCase() + "." + cls + " " + fs);
      });
      return { goH: r.height, goW: r.width, goFs: parseFloat(getComputedStyle(go).fontSize), hdRepShown: !!(hdRep && getComputedStyle(hdRep).display !== "none"), otherFs: other ? parseFloat(getComputedStyle(other).fontSize) : 99,
        editHotUp: hit(er.left + er.width / 2, er.top - 8, edit), editW: er.width, monMl, monAfter: monAfter.content + " " + monAfter.top + " " + monAfter.left, olH, small, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
    });
    const tag = `${w}x${h}: ${JSON.stringify(m)}`;
    assert.ok(m.goH >= 44 && m.goW >= 200, "need 主按钮 ≥44px 高且不缩成小块 · " + tag);
    assert.ok(m.goFs >= 14, "主按钮字号 ≥14 · " + tag);
    assert.ok(!m.hdRepShown, "need 行头里的小「回复」让位 · " + tag);
    assert.ok(m.otherFs >= 12, "普通「↩ 回复」字号 ≥12 · " + tag);
    assert.ok(m.editHotUp, "改名钮上沿外 8px 仍命中 (热区外撑) · " + tag);
    assert.equal(m.monMl, "8px", "两个图标钮之间拉开 8px · " + tag);
    assert.ok(/^"" /.test(m.monAfter) && /-10px/.test(m.monAfter), "monitor 钮有 ::after 热区 · " + tag);
    assert.ok(m.olH >= 40, "‹ 更早 ≥40px · " + tag);
    assert.deepEqual(m.small, [], "元信息字号地板 12px (角标 / 来源标 / 头像字形除外) · " + tag);
    assert.equal(m.sw, m.cw, "页面不横向溢出 · " + tag);

    // 点主按钮 → 回复条出现 (引用这一条) 且输入框拿到焦点
    await page.click('.rv-msg[data-id="n1.1"] .rv-rep-go');
    await page.waitForSelector(".wc-ret", { timeout: 3000 });
    const re = await page.evaluate(() => ({ chip: document.querySelector(".wc-ret").textContent, focus: document.activeElement && document.activeElement.tagName }));
    assert.ok(/alice/.test(re.chip) && re.focus === "TEXTAREA", "点主按钮 = 带引用进回复态并聚焦输入框: " + JSON.stringify(re));

    // 展开过程框: 面板占满消息列 (不再从气泡宽度收缩)
    // 过程与消息解耦: 只画当前 member 的过程块 (独立插在消息之间, .rv-wproc)。人视角下没有 —— 先用气泡右下角的 → 切到 <alice, 这个 room>
    assert.equal(await page.evaluate(() => document.querySelectorAll(".rv-wproc, .rv-msg .rv-dg, .rv-msg .rv-open").length), 0, "人的视角: 不画成员的过程");
    await page.evaluate(() => document.querySelector('.rv-msg[data-id="e1.1"] .rv-bub > .rv-pov').click());
    await page.waitForSelector('.rv-wproc[data-turn="' + t1 + '"]', { timeout: 8000 });
    await page.click('.rv-wproc[data-turn="' + t1 + '"] .rv-tproc-bar');
    await page.waitForSelector('.rv-wproc[data-turn="' + t1 + '"] .rv-inproc .px-step', { timeout: 5000 });
    const pw = await page.evaluate((t1) => { const p = document.querySelector('.rv-wproc[data-turn="' + t1 + '"] .rv-inproc').getBoundingClientRect(); return { w: Math.round(p.width), left: Math.round(p.left), vw: innerWidth }; }, t1);
    assert.ok(pw.w >= pw.vw - 32 && pw.left <= 16, `展开的过程面板占满消息列: ${JSON.stringify(pw)}`);
    assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
    await ctx.close();
  }
  // 宽屏: 主按钮不出现 (头行 hover 工具条的小「回复」照旧)
  const wide = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await wide.goto(roomUrl, { waitUntil: "load" });
  await wide.waitForSelector('.rv-msg[data-id="n1.1"]', { timeout: 8000 });
  assert.equal(await wide.evaluate(() => { const b = document.querySelector('.rv-msg[data-id="n1.1"] .rv-need-act'); return !b || getComputedStyle(b).display; }), "none", "宽屏不显示整宽主按钮");
  console.log("mobile-msgrow dom ok");
} finally { await browser.close(); server.close(); }
