// DOM 验收 (手动跑, 不进 CI): room 视图里只画当前 member 的过程 (别的成员的话只是它收到的输入, 不带过程),
// 过程块与消息解耦、按时刻插在消息之间; 左侧成员气泡右下角的 → 换到 <member: 发送者, room: 这条消息的 room> 组合视图
// (它的话换到右边, 过程块换成它的), 点的那条留在原高度, FLIP 动画; 顶栏 ← (返回栈) 回到原来的 room 视图。
// current member 自己的气泡不挂工具标记: 写下它的那次 chat_reply 是它之前那个过程块的最后一步; 触发条紧贴上下两条消息; 展开的工具调用区无底色 (只有触发行 hover 有底)。
// 跑法: LD_LIBRARY_PATH=… npx tsx tests/pov-switch.dom.mjs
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
if (!chromium) { console.log("pov-switch: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

const { createChatRoutes, chatRouteTable } = await import("../src/shared/chat-http.ts");
const { buildRoomFacts } = await import("../src/shared/room-view.ts");
const { applyOp, DAEMON, emptyRoom } = await import("../src/shared/room.ts");

const A = "w" + "1".padStart(12, "0"), B = "w" + "2".padStart(12, "0"), H1 = { kind: "human", id: "U1" };
const G = "chat:wrG", RA = "chat:wrG#alice", RB = "chat:wrG#bob";
const now = Date.now();
const room = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: now - 10000, room: G, kind: "wecom-group", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9500, room: G, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9400, room: G, who: { kind: "wizard", id: B }, ord: 2, via: "invite", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9300, room: G, who: H1, ord: 3, via: "founder", by: DAEMON });
  return s;
})();
const msg = (id, seq, at, who, ord, text) => ({ op: "msg", at, room: G, id, seq, author: who, ord, speak: who.kind === "human" ? "human" : "member", kind: "say", text, wake: [] });
const MA = "0000000b.2", MB = "0000000b.3", MF = "0000000b.4";
// 先是人对 bob 说的 8 句 (之后还有 12 句, 见下): 两边的视图里都有, 内容超过一屏 —— 「点的那条留在原高度」才测得出来。
for (let i = 0; i < 8; i++) applyOp(room, { ...msg("0000000a." + (1 + i), 1 + i, now - 9200 + i * 10, H1, 3, "先说 " + (i + 1) + ": 背景"), to: [{ kind: "wizard", id: B }] });
// 人问 alice (开 duty) → alice 带 status 交代 (交代卡) → bob 说一句 → alice 只转发 bob 那句、不写增量 (只有引用块)。
applyOp(room, { ...msg("0000000b.1", 11, now - 8000, H1, 3, "两位看一下"), kind: "ask", to: [{ kind: "wizard", id: A }], wake: [{ kind: "wizard", id: A }] });
applyOp(room, { ...msg(MA, 12, now - 6000, { kind: "wizard", id: A }, 1, "alice 看过了"), kind: "reply", re: ["0000000b.1"], status: "done", closes: ["0000000b.1@wizard:" + A] });
applyOp(room, msg(MB, 13, now - 4000, { kind: "wizard", id: B }, 2, "bob 也看过了"));
applyOp(room, { ...msg(MF, 14, now - 3000, { kind: "wizard", id: A }, 1, ""), forward: [MB] });
// 之后人连着对 bob 再说 12 句。
for (let i = 0; i < 12; i++) applyOp(room, { ...msg("0000000b." + (5 + i), 15 + i, now - 2500 + i * 10, H1, 3, "补充 " + (i + 1) + ": 看下一处"), to: [{ kind: "wizard", id: B }] });
const use = (id, toolName, input, ts) => ({ t: "tool_use", toolUseId: id, toolName, toolInput: input, ts });
const res = (id, body, ts) => ({ t: "tool_result", toolUseId: id, body, ts });
const turns = [
  { kind: "turn", id: "tA", createdAt: now - 7500, updatedAt: now - 5500, closed: true, target: RA, sessionId: "sa", userQuery: "q",
    items: [use("a1", "Read", { file_path: "/w/a.ts" }, now - 7400), res("a1", "x", now - 7390),
      use("a2", "mcp__corps__chat_reply", { re: "0000000b.1", status: "done", text: "alice 看过了" }, now - 6100), res("a2", JSON.stringify({ ok: true, room: G, id: MA }), now - 6000)] },
  { kind: "turn", id: "tA2", createdAt: now - 3200, updatedAt: now - 2900, closed: true, target: RA, sessionId: "sa", userQuery: "q",
    items: [use("a3", "mcp__corps__chat_say", { forward: MB, text: "" }, now - 3100), res("a3", JSON.stringify({ ok: true, room: G, id: MF }), now - 3000)] },
  { kind: "turn", id: "tB", createdAt: now - 5000, updatedAt: now - 3500, closed: true, target: RB, sessionId: "sb", userQuery: "q",
    items: [use("b1", "Grep", { pattern: "foo" }, now - 4900), res("b1", "x", now - 4890), use("b2", "Bash", { command: "ls" }, now - 4800), res("b2", "ok", now - 4790),
      use("b3", "mcp__corps__chat_say", { text: "bob 也看过了" }, now - 4100), res("b3", JSON.stringify({ ok: true, room: G, id: MB }), now - 4000)] },
];
const records = [{ kind: "chat", id: "tk", createdAt: now - 9000, target: RA }, ...turns];
const store = { get: (id) => records.find((r) => r.id === id), list: () => records };
const nm = { [A]: "alice", [B]: "bob", U1: "张一" };
const NAMES = { nameOf: (w) => nm[w.id] || w.id, roomLabel: (r) => r };
const wiz = (target, name, uid) => ({ target, name, uid, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy: false, alive: true, bornAt: now - 9000, lastActivity: now - 100, summary: "" });
const facts = {
  wizards: [wiz(RA, "alice", A), wiz(RB, "bob", B)],
  rooms: buildRoomFacts([room], NAMES), plans: [], schedules: [], chatNames: { [G]: "群G" }, names: nm, humanNames: { "human:U1": "张一" },
};
const rooms = { ids: () => [G], get: () => room };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: H1 }) });
const table = chatRouteTable(routes);
const server = createServer((req, r) => {
  const u = new URL(req.url || "/", "http://x");
  const h = table["GET " + u.pathname];
  if (!h) { r.statusCode = 404; r.end("no"); return; }
  h(req, r, u);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(RA) + "&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await page.waitForSelector('.rv-msg[data-id="' + MB + '"]', { timeout: 8000 });
  await page.waitForSelector(".rv-wproc", { timeout: 8000 });
  const view = () => page.evaluate(([ma, mb]) => {
    const side = (id) => { const a = document.querySelector('.rv-msg[data-id="' + id + '"]'); return a ? (a.classList.contains("me") ? "me" : "them") : "?"; };
    const seq = [...document.querySelectorAll(".rv-msg[data-id], .rv-wproc")].map((e) => e.classList.contains("rv-wproc") ? "P:" + e.getAttribute("data-turn") : "M:" + e.getAttribute("data-id"));
    const btn = (id) => !!document.querySelector('.rv-msg[data-id="' + id + '"] .rv-bub > .rv-pov, .rv-msg[data-id="' + id + '"] .rv-quo > .rv-pov');
    return { a: side(ma), b: side(mb), seq, goA: btn(ma), goB: btn(mb), hdPov: document.querySelectorAll(".rv-hd .rv-pov").length, roomQ: new URL(location.href).searchParams.get("room") || "",
      chips: document.querySelectorAll(".rv-msg .rv-dg, .rv-msg .rv-open").length, tcall: document.querySelectorAll(".rv-tcall").length, role: new URL(location.href).searchParams.get("role") };
  }, [MA, MB]);

  // A: 视角 = alice: 只有 alice 的过程块 (插在它那句之前), bob 的话只是输入 —— 不带过程; 气泡上没有过程入口。
  const v0 = await view();
  assert.deepEqual([v0.a, v0.b], ["me", "them"], "alice 的视角: 它的话在右: " + JSON.stringify(v0));
  assert.equal(v0.chips, 0, "气泡上没有过程入口");
  assert.equal(v0.tcall, 0, "气泡上没有工具标记: " + JSON.stringify(v0));
  // 触发条上下不留空隙: 过程块的框紧贴上一条消息的底与下一条消息的顶
  const gap = await page.evaluate((ma) => { const p = document.querySelector('.rv-wproc[data-turn="tA"]'), a = p.previousElementSibling.getBoundingClientRect(), b = p.getBoundingClientRect(), n = document.querySelector('.rv-msg[data-id="' + ma + '"]').getBoundingClientRect(), cs = getComputedStyle(p);
    return { up: Math.round(b.top - a.bottom), down: Math.round(n.top - b.bottom), pt: cs.paddingTop, pb: cs.paddingBottom }; }, MA);
  assert.ok(gap.up === 0 && gap.down === 0 && gap.pt === "0px" && gap.pb === "0px", "触发条上下无空隙: " + JSON.stringify(gap));
  // 写下交代卡的那次 chat_reply 是它之前那个过程块的最后一步 (原来列表里漏了这一项)
  await page.click('.rv-wproc[data-turn="tA"] .rv-tproc-bar');
  await page.waitForSelector('.rv-wproc[data-turn="tA"] .rv-inproc .px-step', { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.rv-wproc[data-turn="tA"] .px-step .px-nm')].map((e) => e.textContent)), ["Read", "chat_reply"], "alice 那段: 读 + 写下交代卡的 chat_reply");
  await page.mouse.move(0, 0); await page.waitForTimeout(250);   // 底色有 .12s 过渡
  const col = await page.evaluate(() => { const probe = document.createElement("div"); document.body.appendChild(probe); const c = (v) => { probe.style.background = v; return getComputedStyle(probe).backgroundColor; };
    const r = { blk: getComputedStyle(document.querySelector('.rv-wproc[data-turn="tA"]')).backgroundColor, pale: c("var(--mine-pale)"), bub: c("var(--mine-bub)"), ci: getComputedStyle(document.querySelector(".rv-list .ci.on"), "::before").backgroundColor }; probe.remove(); return r; });
  assert.ok(col.blk === "rgba(0, 0, 0, 0)" && col.ci === col.pale && col.pale !== col.bub, "展开的工具调用区无底色; 选中的 chatitem 是 --mine-pale (比气泡浅一档): " + JSON.stringify(col));
  { const d0 = process.env.WZ_SHOT_DIR || join(homedir(), ".corps", "shots"); mkdirSync(d0, { recursive: true }); await page.screenshot({ path: join(d0, "pov-switch-open.png") }); }
  await page.click('.rv-wproc[data-turn="tA"] .rv-tproc-bar');
  // 只转发的那句 (MF) 之前什么都没做: 不为一次发话单开一个块
  assert.deepEqual(v0.seq.filter((x) => x.startsWith("P:")), ["P:tA"], "tA2 只有发话调用, 不开块: " + JSON.stringify(v0.seq));
  { const d0 = process.env.WZ_SHOT_DIR || join(homedir(), ".corps", "shots"); mkdirSync(d0, { recursive: true }); await page.screenshot({ path: join(d0, "pov-switch-alice.png") }); }
  assert.deepEqual(v0.seq.filter((x) => x.startsWith("P:")), ["P:tA"], "只画当前 member 的过程: " + JSON.stringify(v0.seq));
  assert.equal(v0.seq[v0.seq.indexOf("M:" + MA) - 1], "P:tA", "B: 过程块独立插在它那句之前 (不在气泡里): " + JSON.stringify(v0.seq));
  assert.ok(v0.goB && !v0.goA && v0.hdPov === 0, "C: 左侧 bob 的气泡右下角有 →, 右侧 alice 的没有, 消息头上不再有: " + JSON.stringify(v0));
  const pg = await page.evaluate((mb) => { const b = document.querySelector('.rv-msg[data-id="' + mb + '"] .rv-pov'), c = b.closest(".rv-bub").getBoundingClientRect(), r = b.getBoundingClientRect();
    return { dr: Math.round(c.right - r.right), db: Math.round(c.bottom - r.bottom), pr: getComputedStyle(b.closest(".rv-bub")).paddingRight }; }, MB);
  assert.ok(pg.dr <= 8 && pg.db <= 8 && pg.pr === "24px", "→ 在气泡内右下角 (与工具标记同位): " + JSON.stringify(pg));

  // D: 点 bob 气泡上的 → : 换到 <bob, 群G> 组合视图 (bob 的全部记录, 群G 高亮), 它的话到右边, 过程块换成它的; 点的那条留在原高度; 有 FLIP 动画。
  await page.evaluate(() => { window.__anim = 0; const o = Element.prototype.animate; Element.prototype.animate = function () { if (this.closest && this.closest(".rv-msg")) window.__anim++; return o.apply(this, arguments); }; });
  const top0 = await page.evaluate((mb) => { const a = document.querySelector('.rv-msg[data-id="' + mb + '"]'); a.scrollIntoView({ block: "center" }); return a.getBoundingClientRect().top; }, MB);
  await page.click('.rv-msg[data-id="' + MB + '"] .rv-pov');
  await page.waitForFunction((mb) => { const a = document.querySelector('.rv-msg[data-id="' + mb + '"]'); return a && a.classList.contains("me"); }, MB, { timeout: 8000 });
  await page.waitForSelector('.rv-wproc[data-turn="tB"]', { timeout: 5000 });
  const v1 = await view();
  const land = await page.evaluate(([mb, g]) => ({ top: document.querySelector('.rv-msg[data-id="' + mb + '"]').getBoundingClientRect().top, anim: window.__anim,
    mem: ((document.querySelector(".rv-ttl-mem") || {}).textContent || "").trim(), rooms: [...document.querySelectorAll("[data-room-go]")].map((e) => e.getAttribute("data-room-go")), jb: !!document.querySelector("#tb-jb"), st: document.querySelector(".thread").scrollTop, room: document.querySelector(".thread").scrollHeight - document.querySelector(".thread").clientHeight }), [MB, G]);
  assert.ok(v1.b === "me" && v1.a !== "me", "bob 的视角: 它的话换到右边 (alice 那句不是说给 bob 的, 不在 bob 的记录里): " + JSON.stringify(v1));
  assert.ok(v1.role === RB || v1.role === "uid:" + B, "URL 的视角换成 bob: " + v1.role);
  assert.ok(land.mem === "bob" && land.rooms.includes(G), "目标 = <member: bob, room: 群G> (标题 bob：群G): " + JSON.stringify(land));
  assert.ok(land.room > 200 && Math.abs(land.top - top0) <= 2, "点的那条留在原来的高度 (新视图默认会滚到底): " + top0 + " → " + land.top + " " + JSON.stringify(land));
  assert.ok(land.anim >= 1, "切换有 FLIP 动画: " + land.anim);
  assert.ok(land.jb, "顶栏有 ← 回到上一个视图");
  assert.ok(v1.seq.includes("P:tB") && !v1.seq.includes("P:tA"), "过程块换成 bob 的: " + JSON.stringify(v1.seq));
  assert.equal(v1.tcall, 0, "bob 的气泡上同样没有工具标记: " + JSON.stringify(v1));
  assert.ok(!v1.goB, "右侧 bob 自己的气泡上没有 →: " + JSON.stringify(v1));
  await page.click('.rv-wproc[data-turn="tB"] .rv-tproc-bar');
  await page.waitForSelector('.rv-wproc[data-turn="tB"] .rv-inproc .px-step', { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.rv-wproc[data-turn="tB"] .px-step .px-nm')].map((e) => e.textContent)), ["Grep", "Bash", "chat_say"], "bob 的那段: 写下它那句的 chat_say 是最后一步");
  const dir = process.env.WZ_SHOT_DIR || join(homedir(), ".corps", "shots");
  mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(dir, "pov-switch-bob.png") });
  // 4s 轮询重画后视角不回弹
  await page.waitForTimeout(4500);
  const v3 = await view();
  assert.equal(v3.b, "me", "轮询重画后视角不变: " + JSON.stringify(v3));

  // E: 顶栏 ← 回到原来的 room 视图 (alice 的视角)
  await page.click("#tb-jb");
  await page.waitForFunction((ma) => { const a = document.querySelector('.rv-msg[data-id="' + ma + '"]'); return a && a.classList.contains("me"); }, MA, { timeout: 8000 });
  const v2 = await view();
  assert.deepEqual([v2.a, v2.b], ["me", "them"], "回到 alice 的 room 视图: " + JSON.stringify(v2));
  assert.equal(v2.roomQ, G, "room 选中态回来了");
  assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join(" / "));
  console.log("pov-switch: OK");
} finally {
  await browser.close();
  server.close();
}
