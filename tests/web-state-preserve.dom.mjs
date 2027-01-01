// DOM 验收 (手动跑, 不进 CI): 轮询拿到新数据做局部更新时, 用户正在看的东西不能被重置 ——
//   A. 成员时间轴: 新一步进来 + 整条 stream 重画, 旧消息节点原样复用; 过程面板里展开的
//      工具详情 (INPUT / OUTPUT 等 <details>) 保持展开; 新步骤补进来、面板不收起。
//   B. room 视图: 新消息进来整屏更新, 旧消息节点原样复用; 它上面打开的过程面板和展开的
//      工具详情保持原样。
// 跑法: node --import tsx tests/web-state-preserve.dom.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) { console.log("web-state-preserve-dom: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

const { createChatRoutes, chatRouteTable } = await import("../src/shared/chat-http.ts");
const { buildRoomFacts } = await import("../src/shared/room-view.ts");
const { applyOp, DAEMON, emptyRoom } = await import("../src/shared/room.ts");

const A = "w" + "1".padStart(12, "0"), H1 = { kind: "human", id: "U1" };
const G = "chat:wrG", role = "chat:wrG#alice";
const now = Date.now();
const room = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: now - 10000, room: G, kind: "wecom-group", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9500, room: G, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9400, room: G, who: H1, ord: 2, via: "founder", by: DAEMON });
  return s;
})();
const toolUse = (id, toolName, input, ts) => ({ t: "tool_use", toolUseId: id, toolName, toolInput: input, ts });
const toolResult = (id, body, ts) => ({ t: "tool_result", toolUseId: id, body, ts });
const sayMsg = (id, seq, at, text, kind, status) => ({ op: "msg", at, room: G, id, seq, author: { kind: "wizard", id: A }, ord: 1, speak: "member", kind, text, wake: [], ...(status ? { status } : {}) });
const m1at = now - 6000;
applyOp(room, sayMsg("e1.1", 1, m1at, "第一轮回复", "say"));
const t1 = "t-done-1", t2 = "t-live";
let updatedAt = now;
const mkT1 = () => ({ kind: "turn", id: t1, createdAt: now - 6500, updatedAt: now - 5500, closed: true, target: role, sessionId: "s-1", userQuery: "q1",
  items: [toolUse("u1", "Bash", { command: "git status" }, now - 6400), toolResult("u1", "On branch main\nnothing to commit", now - 6300), { t: "text", body: "第一轮回复", ts: now - 5600, final: true }] });
const mkT2 = () => ({ kind: "turn", id: t2, createdAt: now - 1000, updatedAt: ++updatedAt, closed: false, target: role, sessionId: "s-1", userQuery: "q2",
  items: [toolUse("u3", "Bash", { command: "echo one" }, now - 900), toolResult("u3", "one\n", now - 850), toolUse("u4", "Read", { file_path: "/w/src/b.ts" }, now - 800)] });
let records = [{ kind: "chat", id: "tk", createdAt: now - 9000, target: role }, mkT1(), mkT2()];
const store = { get: (id) => records.find((r) => r.id === id), list: () => records };
const NAMES = { nameOf: (w) => (w.kind === "human" ? "张一" : "alice"), roomLabel: (r) => r };
const facts = {
  wizards: [{ target: role, name: "alice", uid: A, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy: true, alive: true, bornAt: now - 9000, lastActivity: now - 100, summary: "" }],
  rooms: buildRoomFacts([room], NAMES), plans: [], schedules: [], chatNames: { [G]: "群G" }, names: { [A]: "alice", U1: "张一" }, humanNames: { "human:U1": "张一" },
};
const rooms = { ids: () => [G], get: () => room };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: H1 }) });
const table = chatRouteTable(routes);
let stepPolls = 0, roomPolls = 0, bumped = false;
const bumpTurn = () => {
  if (bumped) return;
  bumped = true;
  const t = records.find((r) => r.id === t2);
  t.items = [...t.items, toolUse("u5", "Edit", { file_path: "/w/src/c.ts" }, Date.now())];
  t.updatedAt = ++updatedAt;
};
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const h = table["GET " + u.pathname];
  if (!h) { res.statusCode = 404; res.end("no"); return; }
  if (u.pathname === "/api/steps") {
    stepPolls++;
    if (stepPolls >= 2) bumpTurn();   // 第 2 拍: 这一轮多出一步 Edit
  }
  if (u.pathname === "/api/room") {
    roomPolls++;
    if (roomPolls >= 2) applyOp(room, sayMsg("e2.1", 2, Date.now(), "新消息", "say", "progress"));
  }
  h(req, res, u);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
const toggleAndMark = () => {
  const li = document.querySelector(".rv-tproc.open .px-step, .rv-msg .rv-inproc .px-step");
  if (li) li.__mark = "step";
  const keys = [];
  for (const d of (li ? li.querySelectorAll(".px-body details") : [])) {
    const s = d.querySelector(":scope > summary");
    const k = (d.className || "") + "|" + (s ? s.textContent.trim().slice(0, 60) : "");
    if (!d.open) { d.open = true; keys.push(k); }
  }
  return keys;
};
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));

  // A. 成员时间轴
  await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=", { waitUntil: "load" });
  await page.waitForSelector(".rv-tproc.live .px-step", { timeout: 8000 });
  await page.evaluate(() => { document.querySelector('.rv-msg[data-id="e1.1"]').__mark = "oldmsg"; });
  await page.locator(".rv-tproc.live .px-row").first().click();
  await page.waitForFunction(() => { const b = document.querySelector(".rv-tproc.open .px-step.open .px-body"); return b && b.querySelector("details"); }, null, { timeout: 6000 });
  const keys = await page.evaluate(toggleAndMark);
  assert.ok(keys.length > 0, "工具详情里有一个默认收着的 details 被展开: " + JSON.stringify(keys));
  await page.waitForFunction(() => [...document.querySelectorAll(".rv-tproc .px-step .px-nm")].some((e) => e.textContent === "Edit"), null, { timeout: 9000 });
  await page.waitForTimeout(4600);
  const a = await page.evaluate((keys) => ({
    oldMsgSame: !!document.querySelector('.rv-msg[data-id="e1.1"]').__mark,
    panelOpen: !!document.querySelector(".rv-tproc.open .px-step"),
    opened: keys.filter((k) => {
      for (const d of document.querySelectorAll(".rv-tproc.open .px-step.open .px-body details")) {
        const s = d.querySelector(":scope > summary");
        if (((d.className || "") + "|" + (s ? s.textContent.trim().slice(0, 60) : "")) === k && d.open) return true;
      }
      return false;
    }).length + "/" + keys.length,
    hasEdit: [...document.querySelectorAll(".rv-tproc .px-step .px-nm")].some((e) => e.textContent === "Edit"),
  }), keys);
  assert.equal(a.oldMsgSame, true, "旧消息节点被原样复用: " + JSON.stringify(a));
  assert.equal(a.panelOpen, true, "过程面板保持打开: " + JSON.stringify(a));
  assert.equal(a.opened, keys.length + "/" + keys.length, "展开的工具详情没有被收回: " + JSON.stringify(a));
  assert.equal(a.hasEdit, true, "新步骤补进来了: " + JSON.stringify(a));

  // B. room 视图
  await page.goto(base + "/role?id=tk&room=" + encodeURIComponent(G) + "&role=" + encodeURIComponent(role), { waitUntil: "load" });
  // 过程与消息解耦: e1.1 那轮的过程是消息之前独立的一块 (.rv-wproc), 不在气泡里
  await page.waitForSelector('.rv-wproc[data-turn="t-done-1"]', { timeout: 8000 });
  await page.evaluate(() => { document.querySelector('.rv-msg[data-id="e1.1"]').__mark = "oldmsg"; });
  await page.locator('.rv-wproc[data-turn="t-done-1"] .rv-tproc-bar').click();
  await page.waitForSelector('.rv-wproc[data-turn="t-done-1"] .rv-inproc .px-step', { timeout: 6000 });
  await page.locator('.rv-wproc[data-turn="t-done-1"] .rv-inproc .px-row').first().click();
  await page.waitForFunction(() => { const b = document.querySelector('.rv-wproc[data-turn="t-done-1"] .rv-inproc .px-step.open .px-body'); return b && b.querySelector("details"); }, null, { timeout: 6000 });
  const rkeys = await page.evaluate(toggleAndMark);
  assert.ok(rkeys.length > 0, "room 过程面板里展开了一个 details: " + JSON.stringify(rkeys));
  await page.waitForSelector('.rv-msg[data-id="e2.1"]', { timeout: 9000 });
  await page.waitForTimeout(500);
  const b = await page.evaluate((keys) => ({
    oldMsgSame: !!document.querySelector('.rv-msg[data-id="e1.1"]').__mark,
    panelOpen: !!document.querySelector('.rv-wproc[data-turn="t-done-1"] .rv-inproc .px-step'),
    opened: keys.filter((k) => {
      for (const d of document.querySelectorAll(".rv-wproc[data-turn='t-done-1'] .rv-inproc .px-step.open .px-body details")) {
        const s = d.querySelector(":scope > summary");
        if (((d.className || "") + "|" + (s ? s.textContent.trim().slice(0, 60) : "")) === k && d.open) return true;
      }
      return false;
    }).length + "/" + keys.length,
    hasNew: !!document.querySelector('.rv-msg[data-id="e2.1"]'),
  }), rkeys);
  assert.equal(b.oldMsgSame, true, "room 里旧消息节点被原样复用: " + JSON.stringify(b));
  assert.equal(b.panelOpen, true, "room 里过程面板保持打开: " + JSON.stringify(b));
  assert.equal(b.opened, rkeys.length + "/" + rkeys.length, "room 里展开的工具详情没有被收回: " + JSON.stringify(b));
  assert.equal(b.hasNew, true, "新消息补进来了: " + JSON.stringify(b));
  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  console.log("web-state-preserve-dom: OK");
} finally {
  await browser.close();
  server.close();
}
