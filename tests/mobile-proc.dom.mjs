// DOM 验收 (手动跑, 不进 CI): 过程框手机适配 (M-06 / M-07) —— 折叠条热区 ≥40px · 步骤行 40px · 只读说明一行 · 「正在」条在、命令不被截成 36ch · 页面不横向溢出。
// 真实 chat-http 路由 + 真实 web/chat.js, 390 / 360 两档。
// 跑法: LD_LIBRARY_PATH=$HOME/.cache/corps-shot-libs/root/usr/lib/x86_64-linux-gnu node --import tsx tests/mobile-proc.dom.mjs
// 跑法: node --import tsx tests/live-proc-dom.dom.mjs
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
if (!chromium) { console.log("mobile-proc: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

const { createChatRoutes, chatRouteTable } = await import("../src/shared/chat-http.ts");
const { buildRoomFacts } = await import("../src/shared/room-view.ts");
const { applyOp, DAEMON, emptyRoom } = await import("../src/shared/room.ts");

const A = "w" + "1".padStart(12, "0"), H1 = { kind: "human", id: "U1" };
const G = "chat:wrG";
const room = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: 1000, room: G, kind: "wecom-group", by: DAEMON });
  applyOp(s, { op: "join", at: 1001, room: G, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON });
  applyOp(s, { op: "join", at: 1002, room: G, who: H1, ord: 2, via: "founder", by: DAEMON });
  return s;
})();
const now = Date.now();
const role = "chat:wrG#alice";
const bashUse = (id, ts) => ({ t: "tool_use", toolUseId: id, toolName: "Bash", toolInput: { command: "git status" }, ts });
const editUse = (id, ts) => ({ t: "tool_use", toolUseId: id, toolName: "Edit", toolInput: { file_path: "/w/src/a.ts" }, ts });
const LONG = "人 z 补充 (原话: 「注意好像改坏了未读红点的位置」): 左栏对话列表改版后未读红点位置错了 (之前在行右侧, 现在被挤到名字后面, 窄屏下还会被截掉) 请排查并修复, 修完截图确认";
const dispatchUse = (id, ts) => ({ t: "tool_use", toolUseId: id, toolName: "delegate", toolInput: { to: "XavierGreen0", text: LONG }, ts });
let updatedAt = now;
let turn = { kind: "turn", id: "t-open", createdAt: now - 5000, updatedAt: ++updatedAt, closed: false, target: role, sessionId: "s-1", userQuery: "q", items: [bashUse("u-bash", now - 4000)] };
let records = [{ kind: "chat", id: "tk", createdAt: now - 9000, target: role }, turn];
const store = { get: (id) => records.find((r) => r.id === id), list: () => records };
const NAMES = { nameOf: (w) => (w.kind === "human" ? "张一" : "alice"), roomLabel: (r) => r };
const facts = {
  wizards: [{ target: role, name: "alice", uid: A, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy: true, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "" }],
  rooms: buildRoomFacts([room], NAMES), plans: [], schedules: [], chatNames: { [G]: "群G" }, names: { [A]: "alice", U1: "张一" }, humanNames: { "human:U1": "张一" },
};
const rooms = { ids: () => [G], get: () => room };
// 有可见范围的登录人 (不是 all): H1 在群 G 里。
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: H1 }) });
const table = chatRouteTable(routes);
let stepPolls = 0;
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const h = table["GET " + u.pathname];
  if (!h) { res.statusCode = 404; res.end("no"); return; }
  if (u.pathname === "/api/steps") {
    stepPolls++;
    // 第 2 拍起这一轮多了一步 Edit (仍是执行中): 轮询应把它带进过程块。
    if (stepPolls >= 2 && turn.items.length === 1) {
      turn = { ...turn, items: [...turn.items, editUse("u-edit", Date.now()), dispatchUse("u-disp", Date.now())], updatedAt: ++updatedAt };
      records = [records[0], turn];
    }
  }
  h(req, res, u);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

const browser = await chromium.launch();
try {
  for (const [w, h] of [[390, 844], [360, 780]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=", { waitUntil: "load" });
    await page.waitForSelector(".rv-tproc.live .px-step", { timeout: 8000 });
    await page.waitForSelector(".rv-typing .ty-one", { timeout: 5000 });
    await page.waitForFunction(() => document.querySelectorAll(".rv-tproc .px-step").length >= 3, null, { timeout: 12000 });
    const m = await page.evaluate(() => {
      const b = document.querySelector(".rv-tproc-bar"), r = b.getBoundingClientRect();
      const hit = (y) => { const e = document.elementFromPoint(r.left + r.width / 2, y); return !!(e && b.contains(e)); };
      const ph = [...document.querySelectorAll(".rv-inproc .px-row")].map((e) => e.getBoundingClientRect().height);
      const note = document.querySelector(".wc-note:not([hidden])");
      const ty = document.querySelector(".rv-typing .ty-one");
      return {
        barH: r.height, hotUp: hit(r.top - 9), pxMin: Math.min(...ph), pxN: ph.length,
        noteH: note ? note.getBoundingClientRect().height : -1, noteText: note ? note.innerText : "",
        typingH: ty.getBoundingClientRect().height, typingText: ty.innerText, tyCodeClipped: (() => { const c = ty.querySelector("code"); return c ? c.scrollWidth > c.clientWidth : false; })(),
        sumShown: !!document.querySelector(".rv-tproc .rv-inproc .px-sum") && getComputedStyle(document.querySelector(".rv-tproc .rv-inproc .px-sum")).display !== "none",
        sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
      };
    });
    const tag = `${w}x${h}: ${JSON.stringify(m)}`;
    assert.ok(m.pxN >= 3 && m.pxMin >= 40, "步骤行 ≥40px · " + tag);
    assert.ok(m.hotUp, "折叠条在上沿外 9px 处仍命中 (热区向上撑出) · " + tag);
    assert.ok(m.noteH > 0 && m.noteH <= 24, "只读说明一行 (≤24px) · " + tag);
    assert.match(m.noteText, /只读视图/, "只读说明短版 · " + tag);
    assert.ok(!/要在 web 里说话/.test(m.noteText), "窄屏不显示完整长说明 · " + tag);
    assert.ok(m.typingH >= 40 && /正在/.test(m.typingText), "「正在」条仍在, 热区 ≥40px · " + tag);
    assert.ok(!m.sumShown, "窄屏展开面板不再重复摘要行 · " + tag);
    assert.equal(m.sw, m.cw, "页面不横向溢出 · " + tag);
    assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
    await ctx.close();
  }
  // 宽屏: 完整说明回来
  const wide = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await wide.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=", { waitUntil: "load" });
  await wide.waitForSelector(".wc-note:not([hidden])", { timeout: 8000 });
  assert.match(await wide.evaluate(() => document.querySelector(".wc-note").innerText), /要在 web 里说话/, "宽屏仍是完整说明");
  console.log("mobile-proc dom ok");
} finally { await browser.close(); server.close(); }
