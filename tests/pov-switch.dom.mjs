// DOM 验收 (手动跑, 不进 CI): room 视图里只画当前 member 的过程 (别的成员的话只是它收到的输入, 不带过程),
// 过程块与消息解耦、按时刻插在消息之间; 左侧成员消息头上的 → 把视角换成它 (它的话换到右边, 过程块换成它的), FLIP 动画;
// 右侧消息头上的 ← 按这个 room 的视角栈切回。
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
// 人问 alice (开 duty) → alice 带 status 交代 (交代卡) → bob 说一句 → alice 只转发 bob 那句、不写增量 (只有引用块)。
applyOp(room, { ...msg("0000000b.1", 1, now - 8000, H1, 3, "两位看一下"), kind: "ask", to: [{ kind: "wizard", id: A }], wake: [{ kind: "wizard", id: A }] });
applyOp(room, { ...msg(MA, 2, now - 6000, { kind: "wizard", id: A }, 1, "alice 看过了"), kind: "reply", re: ["0000000b.1"], status: "done", closes: ["0000000b.1@wizard:" + A] });
applyOp(room, msg(MB, 3, now - 4000, { kind: "wizard", id: B }, 2, "bob 也看过了"));
applyOp(room, { ...msg(MF, 4, now - 3000, { kind: "wizard", id: A }, 1, ""), forward: [MB] });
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
    const btn = (id, cls) => !!document.querySelector('.rv-msg[data-id="' + id + '"] .rv-hd .rv-pov.' + cls);
    return { a: side(ma), b: side(mb), seq, goA: btn(ma, "go"), goB: btn(mb, "go"), backA: btn(ma, "back"), backB: btn(mb, "back"),
      chips: document.querySelectorAll(".rv-msg .rv-dg, .rv-msg .rv-open").length, tcA: !!document.querySelector('.rv-msg[data-id="' + ma + '"] .rv-bub.rv-card .rv-tcall'), tcF: !!document.querySelector('.rv-msg[data-id="0000000b.4"] .rv-quo .rv-tcall'), tcB: !!document.querySelector('.rv-msg[data-id="' + mb + '"] .rv-bub .rv-tcall'), role: new URL(location.href).searchParams.get("role") };
  }, [MA, MB]);

  // A: 视角 = alice: 只有 alice 的过程块 (插在它那句之前), bob 的话只是输入 —— 不带过程; 气泡上没有过程入口。
  const v0 = await view();
  assert.deepEqual([v0.a, v0.b], ["me", "them"], "alice 的视角: 它的话在右: " + JSON.stringify(v0));
  assert.equal(v0.chips, 0, "气泡上没有过程入口");
  assert.ok(v0.tcF, "只转发不写增量的气泡 (只有引用块) 也有工具标记: " + JSON.stringify(v0));
  // 标记在气泡 (交代卡) 里面的右下角, 没有边框; 点开 = 那次带 status 的 chat_reply 原文
  const tcg = await page.evaluate((ma) => { const b = document.querySelector('.rv-msg[data-id="' + ma + '"] .rv-tcall'), c = b.closest(".rv-bub").getBoundingClientRect(), r = b.getBoundingClientRect(), cs = getComputedStyle(b);
    return { inside: r.left >= c.left && r.right <= c.right && r.top >= c.top && r.bottom <= c.bottom, dr: Math.round(c.right - r.right), db: Math.round(c.bottom - r.bottom), bw: cs.borderTopWidth, bl: cs.borderLeftWidth }; }, MA);
  assert.ok(tcg.inside && tcg.dr <= 12 && tcg.db <= 12 && tcg.bw === "0px" && tcg.bl === "0px", "标记在气泡内右下角、无边框: " + JSON.stringify(tcg));
  await page.click('.rv-msg[data-id="' + MA + '"] .rv-tcall');
  await page.waitForSelector('.rv-msg[data-id="' + MA + '"] .rv-inproc.rv-rc .px-step.open .px-body .tb', { timeout: 6000 });
  assert.match(await page.evaluate((ma) => document.querySelector('.rv-msg[data-id="' + ma + '"] .rv-inproc.rv-rc').textContent, MA), /chat_reply[\s\S]*done/, "交代卡的标记点开 = 带 status 的 chat_reply");
  await page.click('.rv-msg[data-id="' + MA + '"] .rv-tcall');
  await page.click('.rv-msg[data-id="' + MF + '"] .rv-tcall');
  await page.waitForSelector('.rv-msg[data-id="' + MF + '"] .rv-inproc.rv-rc .px-step .px-nm', { timeout: 6000 });
  assert.match(await page.evaluate((mf) => document.querySelector('.rv-msg[data-id="' + mf + '"] .rv-inproc.rv-rc .px-nm').textContent, MF), /chat_say/, "转发气泡的标记点开 = 那次 chat_say");
  await page.click('.rv-msg[data-id="' + MF + '"] .rv-tcall');
  { const d0 = process.env.WZ_SHOT_DIR || join(homedir(), ".corps", "shots"); mkdirSync(d0, { recursive: true }); await page.screenshot({ path: join(d0, "pov-switch-alice.png") }); }
  assert.ok(v0.tcA && !v0.tcB, "只有当前 member (alice) 的气泡带工具标记 (它的 chat_say), bob 的只是输入: " + JSON.stringify(v0));
  assert.deepEqual(v0.seq.filter((x) => x.startsWith("P:")), ["P:tA"], "只画当前 member 的过程: " + JSON.stringify(v0.seq));
  assert.equal(v0.seq[v0.seq.indexOf("M:" + MA) - 1], "P:tA", "B: 过程块独立插在它那句之前 (不在气泡里): " + JSON.stringify(v0.seq));
  assert.ok(v0.goB && !v0.goA && !v0.backA, "C: 左侧 bob 的消息头上有 →, 右侧没有可退的 ←: " + JSON.stringify(v0));

  // C: 点 bob 消息上的 → : 视角换成 bob (它的话到右边), 过程块换成 bob 的; 切换当帧有 FLIP 动画。
  const anim = await page.evaluate((mb) => { document.querySelector('.rv-msg[data-id="' + mb + '"] .rv-pov.go').click(); return document.getAnimations().filter((x) => x.effect && x.effect.target && x.effect.target.closest(".rv-msg")).length; }, MB);
  assert.ok(anim >= 2, "换视角有 FLIP 动画 (两侧气泡各自滑到新位置): " + anim);
  const v1 = await view();
  assert.deepEqual([v1.a, v1.b], ["them", "me"], "bob 的视角: 它的话换到右边: " + JSON.stringify(v1));
  assert.deepEqual(v1.seq.filter((x) => x.startsWith("P:")), ["P:tB"], "过程块换成 bob 的: " + JSON.stringify(v1.seq));
  assert.ok(v1.tcB && !v1.tcA, "工具标记跟着换到 bob 的气泡: " + JSON.stringify(v1));
  assert.ok(v1.role === RB || v1.role === "uid:" + B, "URL 的视角跟着换: " + v1.role);
  assert.ok(v1.backB && v1.goA, "右侧 bob 的消息头上有 ← (切回), 左侧 alice 的消息头上有 →: " + JSON.stringify(v1));
  await page.click('.rv-wproc[data-turn="tB"] .rv-tproc-bar');
  await page.waitForSelector('.rv-wproc[data-turn="tB"] .rv-inproc .px-step', { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.rv-wproc[data-turn="tB"] .px-step .px-nm')].map((e) => e.textContent)), ["Grep", "Bash"], "bob 的那段: 发话调用不进");
  const dir = process.env.WZ_SHOT_DIR || join(homedir(), ".corps", "shots");
  mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(dir, "pov-switch-bob.png") });

  // ←: 按视角栈切回 alice; 栈空了就没有 ← 了。
  await page.evaluate((mb) => document.querySelector('.rv-msg[data-id="' + mb + '"] .rv-pov.back').click(), MB);
  const v2 = await view();
  assert.deepEqual([v2.a, v2.b], ["me", "them"], "切回 alice: " + JSON.stringify(v2));
  assert.deepEqual(v2.seq.filter((x) => x.startsWith("P:")), ["P:tA"], "过程块回到 alice 的");
  assert.ok(!v2.backA && v2.goB, "栈空了: 右侧没有 ←: " + JSON.stringify(v2));
  // 4s 轮询重画后视角不回弹
  await page.waitForTimeout(4500);
  const v3 = await view();
  assert.deepEqual([v3.a, v3.b], ["me", "them"], "轮询重画后视角不变: " + JSON.stringify(v3));
  assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join(" / "));
  console.log("pov-switch: OK");
} finally {
  await browser.close();
  server.close();
}
