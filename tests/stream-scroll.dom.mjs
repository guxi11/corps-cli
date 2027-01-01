// DOM 验收 (手动跑, 不进 CI): 流式刷新过程步骤 (进行中那轮的过程块 .rv-wproc, 与消息解耦) 时消息列的贴底行为 —— 贴底就跟随新步骤; 用户上滑看着别处时, 上方过程块长高不把正在看的那一行拽走。
// 真实 chat-http 路由 + 真实 web/chat.js (起本地 http 服务), 手机视口。
// 跑法: LD_LIBRARY_PATH=$HOME/.cache/corps-shot-libs/root/usr/lib/x86_64-linux-gnu node --import tsx tests/stream-scroll.dom.mjs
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
if (!chromium) { console.log("stream-scroll: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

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
applyOp(room, sayMsg("e1.1", 1, m1at, "第一轮回复\n\n" + Array.from({ length: 40 }, (_, i) => "填充行 " + i).join("\n\n"), "say"));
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

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 600 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=", { waitUntil: "load" });
  await page.waitForSelector('.rv-wproc[data-turn="t-live"] .rv-inproc .px-step', { timeout: 8000 });
  const stepsN = () => page.evaluate(() => document.querySelectorAll('.rv-wproc[data-turn="t-live"] .rv-inproc .px-step').length);
  const gap = () => page.evaluate(() => { const t = document.querySelector("#thread"); return t.scrollHeight - t.scrollTop - t.clientHeight; });
  let seq = 0;
  const grow = async (k) => {   // 给进行中的轮加 k 步, 等 4s 轮询把它们画出来
    const before = await stepsN();
    const add = Array.from({ length: k }, (_, i) => toolUse("g" + (++seq), "Bash", { command: "echo " + seq }, Date.now() + i));
    turns[2] = { ...turns[2], updatedAt: Date.now(), items: [...turns[2].items, ...add] };
    records = [records[0], ...turns];
    await page.waitForFunction((n) => document.querySelectorAll('.rv-wproc[data-turn="t-live"] .rv-inproc .px-step').length >= n, before + k, { timeout: 12000 });
    await page.waitForTimeout(150);
  };

  // 1) 贴底: 新步骤长出来, 仍贴在底
  await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = t.scrollHeight; });
  assert.ok((await gap()) <= 2, "起手贴底");
  await grow(3);
  assert.ok((await gap()) <= 4, "贴底时过程步骤增长 → 仍跟随到底: gap=" + (await gap()));

  // 2) 上滑看更早的消息 (离底 > 90px): 过程块在下方继续长, 不被拽回底部, 正在看的行不动
  await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = Math.max(0, t.scrollHeight - t.clientHeight - 700); });
  await page.waitForTimeout(100);
  const rowTop = () => page.evaluate(() => Math.round(document.querySelector('.rv-msg[data-id="e1.1"]').getBoundingClientRect().top));
  const g0 = await gap(), top0 = await rowTop();
  assert.ok(g0 > 150, "上滑后离底 > 90: " + g0);
  await grow(4);
  const top1 = await rowTop();
  assert.ok(Math.abs(top1 - top0) <= 2, `上滑时下方过程块长高, 正在看的行位置不变 (${top0} → ${top1})`);
  assert.ok((await gap()) > 90, "没被拽回底部: gap=" + (await gap()));
  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  console.log("stream-scroll dom ok");
} finally { await browser.close(); server.close(); }
