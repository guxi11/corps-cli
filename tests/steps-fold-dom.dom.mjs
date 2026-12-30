// DOM 验收 (手动跑, 不进 CI): 成员「全部聊天记录」视图里, 一轮写进账本的消息把这一轮的工具调用
// 摘要收进自己的发送人行里 (点开在行下方展开, 再点收起), 不再另占一行独立的「过程」块;
// 4s 轮询重画后展开态不丢; 进行中的轮带「进行中」小标并默认摊开; 没有消息可挂的轮仍保留独立块。
// 跑法: node --import tsx tests/steps-fold-dom.dom.mjs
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
if (!chromium) { console.log("steps-fold-dom: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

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
  const h = table["GET " + u.pathname];
  if (!h) { res.statusCode = 404; res.end("no"); return; }
  h(req, res, u);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=", { waitUntil: "load" });
  // 等流画出来: 3 条消息, 独立过程块只剩… 不该有 (三轮都有消息可挂)。
  await page.waitForSelector('.rv-msg[data-id="e1.1"] .rv-hd .rv-open.rv-dg', { timeout: 8000 });
  const first = await page.evaluate(() => {
    const arts = [...document.querySelectorAll(".rv-msg")];
    const a1 = document.querySelector('.rv-msg[data-id="e1.1"]');
    const dg1 = a1 && a1.querySelector(".rv-hd .rv-open.rv-dg");
    const a3 = document.querySelector('.rv-msg[data-id="e3.1"]');
    return {
      msgs: arts.length,
      tproc: document.querySelectorAll(".rv-tproc").length,
      a1Dg: dg1 ? dg1.textContent.trim() : "",
      a1DgCls: dg1 ? dg1.className : "",
      a1Chip: dg1 ? (() => { const c = getComputedStyle(dg1); return { bg: c.backgroundColor, border: c.borderTopWidth + " " + c.borderTopStyle, radius: c.borderTopLeftRadius, h: Math.round(dg1.getBoundingClientRect().height), padL: c.paddingLeft, gap: c.columnGap }; })() : null,
      a1Inproc: !!a1.querySelector(".rv-inproc"),
      a3Dg: ((a3 && a3.querySelector(".rv-hd .rv-open.rv-dg")) || {}).textContent || "",
      a3LiveCls: !!((a3 && a3.querySelector(".rv-hd .rv-open.rv-dg.live"))),
      a3Live: !!(a3 && a3.getAttribute("data-proc-live")),
      a3InprocSteps: a3 ? a3.querySelectorAll(".rv-inproc .px-step").length : 0,
      hasE1: !!document.querySelector('.rv-msg[data-id="e1.1"]'), hasE2: !!document.querySelector('.rv-msg[data-id="e2.1"]'), hasE3: !!document.querySelector('.rv-msg[data-id="e3.1"]'),
      typing: (document.querySelector(".rv-typing .ty-one") || {}).textContent || "",
    };
  });
  assert.ok(first.msgs >= 3 && first.hasE1 && first.hasE2 && first.hasE3, "三条账本消息都画出来: " + JSON.stringify(first));
  assert.equal(first.tproc, 0, "有消息的轮不再单独画过程块: " + JSON.stringify(first));
  assert.match(first.a1Dg, /步/, "发送人行里有可点的过程摘要: " + first.a1Dg);
  assert.ok(first.a1Chip && first.a1Chip.bg !== "rgba(0, 0, 0, 0)" && /^\d+px solid/.test(first.a1Chip.border) && first.a1Chip.radius === "999px" && first.a1Chip.h >= 20 && first.a1Chip.padL === "9px", "摘要是一个有底/边框/圆角的整体 chip: " + JSON.stringify(first.a1Chip));
  assert.ok(!first.a1Inproc, "默认收起");
  assert.ok(first.a3Live && first.a3LiveCls, "进行中的轮摘要带进行中态: " + JSON.stringify(first));
  assert.ok(first.a3InprocSteps >= 1, "进行中的轮默认摊开步骤: " + JSON.stringify(first));
  assert.match(first.typing, /正在/, "底部「正在」指示仍在: " + first.typing);

  // 点发送人行里的摘要: 在行下方展开, 位于头行与气泡之间; 再点收起。
  await page.click('.rv-msg[data-id="e1.1"] .rv-hd .rv-open.rv-dg');
  await page.waitForSelector('.rv-msg[data-id="e1.1"] .rv-inproc .px-step', { timeout: 5000 });
  const opened = await page.evaluate(() => {
    const a = document.querySelector('.rv-msg[data-id="e1.1"]');
    const body = a.querySelector(".rv-body"), kids = [...body.children];
    const b = a.querySelector(".rv-hd .rv-open.rv-dg"), host = a.querySelector(".rv-inproc");
    const bc = getComputedStyle(b), hc = getComputedStyle(host);
    const finRow = a.querySelector(".px-step.k-final");
    return { on: b.classList.contains("on"), exp: b.getAttribute("aria-expanded"), edge: a.classList.contains("proc-on"),
      chipBg: bc.backgroundColor, chipColor: bc.color, panelBg: hc.backgroundColor, panelBorder: hc.borderTopWidth + " " + hc.borderTopStyle, panelRadius: hc.borderTopLeftRadius,
      finName: finRow ? finRow.querySelector(".px-nm").textContent : "", finTg: finRow ? (finRow.querySelector(".px-tg") || {}).textContent || "" : "", finLast: !!(finRow && finRow === a.querySelector(".px-steps .px-step:last-child")),
      hostIdx: kids.indexOf(host), headIdx: kids.findIndex((e) => e.classList.contains("rv-hd")), bubIdx: kids.findIndex((e) => e.classList.contains("rv-bub")),
      steps: [...host.querySelectorAll(".px-step .px-nm")].map((e) => e.textContent) };
  });
  assert.ok(opened.on && opened.exp === "true" && opened.edge, "展开态标记: " + JSON.stringify(opened));
  assert.ok(opened.chipBg !== first.a1Chip.bg && opened.panelBg !== "rgba(0, 0, 0, 0)" && opened.panelRadius === "10px", "展开态 chip 高亮 + 配套面板: " + JSON.stringify(opened));
  assert.ok(opened.headIdx < opened.hostIdx && opened.hostIdx < opened.bubIdx, "步骤展开在发送人行下方、气泡上方: " + JSON.stringify(opened));
  assert.ok(opened.steps.includes("Bash"), "步骤清单有内容: " + JSON.stringify(opened));
  assert.ok(opened.finLast && opened.finName === "Final reply" && opened.finTg.includes("第一轮收尾 final reply 文本"), "final reply 作为最后一步带标识: " + JSON.stringify(opened));
  // 点开 final reply 行: 正文随 /api/steps 下发, 直接摊开 (不取 /api/tool)
  await page.click('.rv-msg[data-id="e1.1"] .px-step.k-final .px-row');
  await page.waitForSelector('.rv-msg[data-id="e1.1"] .px-step.k-final .px-final', { timeout: 4000 });
  assert.equal(await page.evaluate(() => document.querySelector('.rv-msg[data-id="e1.1"] .px-step.k-final .px-final').textContent.trim()), "第一轮收尾 final reply 文本", "final reply 全文摊开");
  await page.click('.rv-msg[data-id="e1.1"] .px-step.k-final .px-row');
  await page.click('.rv-msg[data-id="e1.1"] .rv-hd .rv-open.rv-dg');
  await page.waitForFunction(() => !document.querySelector('.rv-msg[data-id="e1.1"] .rv-inproc'), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.querySelectorAll(".rv-inproc").length), 1, "只剩进行中的一条仍开着");

  // final reply 与消息气泡正文相同 (e2.1): 只留类型标, 不再重复摊文字。
  await page.click('.rv-msg[data-id="e2.1"] .rv-hd .rv-open.rv-dg');
  await page.waitForSelector('.rv-msg[data-id="e2.1"] .px-step.k-final', { timeout: 5000 });
  const dedup = await page.evaluate(() => { const a = document.querySelector('.rv-msg[data-id="e2.1"]'); const r = a.querySelector('.px-step.k-final'); return { tg: (r.querySelector('.px-tg') || {}).textContent || "", nm: r.querySelector('.px-nm').textContent, bubble: (a.querySelector('.rv-bub .rv-tx') || {}).textContent || "" }; });
  assert.equal(dedup.nm, "Final reply");
  assert.equal(dedup.tg, "已作为消息气泡正文", "与气泡同文: 不再重复展示正文: " + JSON.stringify(dedup));
  await page.click('.rv-msg[data-id="e2.1"] .rv-hd .rv-open.rv-dg');
  await page.waitForFunction(() => !document.querySelector('.rv-msg[data-id="e2.1"] .rv-inproc'), null, { timeout: 5000 });

  // 再展开 e1.1; 改一轮的 updatedAt 造 sig 变化 → 等 4s 轮询整段重画, 展开态应回填不丢。
  await page.click('.rv-msg[data-id="e1.1"] .rv-hd .rv-open.rv-dg');
  await page.waitForSelector('.rv-msg[data-id="e1.1"] .rv-inproc .px-step', { timeout: 5000 });
  turns[1] = { ...turns[1], updatedAt: Date.now(), items: [...turns[1].items, toolUse("u2b", "Read", { file_path: "/w/src/c.ts" }, Date.now())] };
  records = [records[0], ...turns];
  await page.waitForFunction(() => {
    const a = document.querySelector('.rv-msg[data-id="e1.1"]');
    const b = a && a.querySelector(".rv-hd .rv-open.rv-dg");
    return !!(b && b.classList.contains("on") && a.querySelector(".rv-inproc .px-step"));
  }, null, { timeout: 9000 });
  const afterPoll = await page.evaluate(() => {
    const a = document.querySelector('.rv-msg[data-id="e1.1"]');
    const b = a.querySelector(".rv-hd .rv-open.rv-dg");
    return { on: b.classList.contains("on"), exp: b.getAttribute("aria-expanded"), steps: a.querySelectorAll(".rv-inproc .px-step").length, edge: a.classList.contains("proc-on") };
  });
  assert.ok(afterPoll.on && afterPoll.exp === "true" && afterPoll.edge && afterPoll.steps >= 1, "4s 重画后展开态回填: " + JSON.stringify(afterPoll));

  // 进行中的轮: 手动收起后再重画不再强开。
  await page.click('.rv-msg[data-id="e3.1"] .rv-hd .rv-open.rv-dg');
  await page.waitForFunction(() => !document.querySelector('.rv-msg[data-id="e3.1"] .rv-inproc'), null, { timeout: 5000 });
  turns[2] = { ...turns[2], updatedAt: Date.now(), items: [...turns[2].items, toolUse("u3b", "Bash", { command: "echo hi" }, Date.now())] };
  records = [records[0], ...turns];
  await page.waitForTimeout(5000);
  const closedLive = await page.evaluate(() => ({ open: !!document.querySelector('.rv-msg[data-id="e3.1"] .rv-inproc'), steps: document.querySelectorAll('.rv-msg[data-id="e3.1"] .rv-inproc .px-step').length, live: !!document.querySelector('.rv-msg[data-id="e3.1"][data-proc-live]') }));
  assert.ok(!closedLive.open, "人手动收起的进行中轮不再强开");

  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  const dir = join(homedir(), ".corps", "shots");
  mkdirSync(dir, { recursive: true });
  const shot = join(dir, "steps-fold-dom-" + Date.now() + ".png");
  await page.screenshot({ path: shot });
  console.log("steps-fold-dom: OK → " + shot);
} finally {
  await browser.close();
  server.close();
}
