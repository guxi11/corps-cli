// chat detail 气泡优先 + 倒序分页: 开 room 先取 /api/room?parts=main (一页 30 条气泡) 画出来, 再取 parts=side (依赖图 + monitor 轮次);
// 往上滚到顶附近自动按 before 取上一页, 锚点不跳。起一个本地 http 服务 (夹具 /api/room + 真实的 web/chat.js), 用 playwright 打开 /role。
// 跑法: LD_LIBRARY_PATH=... npx tsx tests/room-parts.dom.mjs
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
  console.log("room-parts.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
// 与线上同一份脚本: chatScript() = 注入的 WZ + web/chat.js (chat.js 取默认头像要靠 WZ.tierEmoji); TS 借 tsx 跑一次拿正文。
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0"), G = "chat:wrG", ROLE = "chat:wrG#a", T0 = Date.now() - 3600_000;
const who = () => ({ kind: "wizard", id: A });
const mkMsg = (seq) => ({
  id: "rp." + seq, seq, at: T0 + seq * 1000, room: G, author: who(), authorName: "alice", ord: 1, speak: "member",
  kind: "say", text: ("第 " + seq + " 条消息 ") + "内容内容内容内容内容内容内容内容内容内容".repeat(4), origin: "tool",
});
const ALL = Array.from({ length: 100 }, (_, i) => mkMsg(i + 1));
// 服务端下发的 room 分类 (shared/room-class.ts) 的夹具版: 旧 kind 值 → { kind(语义), transport, kindLabel, kindShort }。
const SEM = {
  "wecom-group": { kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群" },
  "wecom-dm": { kind: "direct", transport: "wecom", kindLabel: "企微单聊", kindShort: "单聊" },
  "topic-post": { kind: "thread", transport: "wecom", kindLabel: "帖子", kindShort: "帖子" },
  channel: { kind: "container", transport: "wecom", kindLabel: "频道", kindShort: "群" },
  dm: { kind: "dm", kindLabel: "成员两人会话", kindShort: "room" },
  adhoc: { kind: "adhoc", kindLabel: "临时多人 room", kindShort: "room" },
};
const roomFact = () => ({ id: G, ...SEM["wecom-group"], title: "", bound: true, host: who(), members: [{ who: who(), name: "alice", via: "founder", since: 1, ord: 1, host: true }], openDuties: 0, last: { seq: 100, at: ALL[99].at } });
const WORLD = { ok: true, at: Date.now(), base: G, self: ROLE, rooms: [roomFact()], uidTargets: { [A]: ROLE }, nodes: [{ target: ROLE, kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "a", chat: "群G", busy: false, alive: true, lastTs: T0 + 60000, rels: [] }], plans: [], schedules: [], channels: [], chatNames: { [G]: "群G" }, names: { [A]: "alice" }, humanNames: {}, degraded: false };
const CARD = { ok: true, at: Date.now(), role: { id: ROLE, kind: "wizard", name: "alice", label: "alice", description: "", cwd: "/w", alive: true, busy: false, clones: [], spawns: [] }, uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], stats: undefined, charter: null };

// 夹具服务端照 shared/chat-http.ts 的 parts 契约: main = 一页气泡 (before / limit 倒序分页), side = 依赖图 + monitor 轮次 (故意慢 1.5s)。
const log = [];
const SIDE_MS = 1500;
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return send("application/json", JSON.stringify(WORLD));
  if (u.pathname === "/api/wizard") return send("application/json", JSON.stringify(CARD));
  if (u.pathname === "/api/room") {
    const q = Object.fromEntries(u.searchParams);
    const ent = { parts: q.parts || "", limit: q.limit || "", before: q.before || "", t0: Date.now() };
    log.push(ent);
    if (q.parts === "side") {
      return setTimeout(() => { ent.t1 = Date.now(); send("application/json", JSON.stringify({ ok: true, at: Date.now(), parts: "side", graph: null, monitorRounds: [] })); }, SIDE_MS);
    }
    const end = q.before ? ALL.findIndex((m) => m.id === q.before) : ALL.length;
    const lim = Number(q.limit || 60);
    const page = ALL.slice(Math.max(0, end - lim), end);
    const reply = () => { ent.t1 = Date.now(); send("application/json", body); };
    const body = JSON.stringify({
      ok: true, at: Date.now(), room: roomFact(), label: "群G", createdAt: T0,
      members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true, lastAt: T0 + 60000 }],
      duties: [], verdicts: [], notes: [], msgs: page, total: ALL.length, cards: [], live: [],
      ...(q.parts === "main" ? { parts: "main" } : { graph: null, monitorRounds: [] }),
      ...(end - lim > 0 ? { earlier: page[0].id } : {}),
    });
    // 上一页慢 400ms 回: 量得到「翻页前」的视口首行。
    return q.before ? setTimeout(reply, 400) : reply();
  }
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE) + "&room=" + encodeURIComponent(G), { waitUntil: "load" });
  // 几何断言要真样式 (.thread 的 overflow-anchor: none —— 夹具外壳不带 chat.css, 浏览器自带的滚动锚定会替前端把位置补掉)。
  await page.addStyleTag({ content: readFileSync(join(root, "src", "web", "chat.css"), "utf8") });
  await page.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length > 0, null, { timeout: 8000 });
  const shownAt = Date.now();
  const rows0 = await page.locator("#thread-in .rv-msg").count();
  // 1) 气泡先出: 首发是 parts=main 一页 30 条; 气泡画出来时 side 还没回来 (它在 main 之后才发)。
  const first = log[0];
  assert.deepEqual([first.parts, first.limit, first.before], ["main", "30", ""], "首发 = 一页气泡: " + JSON.stringify(first));
  assert.equal(rows0, 30, "首屏 30 条气泡");
  const side = log.find((e) => e.parts === "side");
  assert.ok(side, "随后取了 side");
  assert.ok(side.t0 >= first.t1, "side 在 main 回来之后才发");
  assert.ok(!side.t1 || side.t1 > shownAt - 50, "气泡出现时 side 还在路上");
  assert.ok(!log.some((e) => !e.parts), "新前端不再取整包");

  // 2) 倒序分页: 往上滚到顶附近自动取上一页 (before = 当前最早一行), 接在前面, 视口里那一行不跳。
  await page.waitForTimeout(SIDE_MS + 300);
  // 锚 = 视口里第一条消息的底边 (它的头可能因与新垫上来的末行同作者而并掉, 上沿会动, 正文与底边不动)。
  const snap = (id) => page.evaluate((id) => {
    const t = document.querySelector("#thread"), rows = [...document.querySelectorAll("#thread-in .rv-msg")];
    const boxTop = t.getBoundingClientRect().top;
    const a = id ? rows.find((r) => r.getAttribute("data-id") === id) : rows.find((r) => r.getBoundingClientRect().bottom > boxTop + 1);
    return { id: a && a.getAttribute("data-id"), off: a ? Math.round(a.getBoundingClientRect().bottom - boxTop) : null, rows: rows.length, first: rows[0] && rows[0].getAttribute("data-id") };
  }, id);
  await page.evaluate(() => { document.querySelector("#thread").scrollTop = 60; });
  await page.waitForTimeout(50);
  const s0 = await snap();
  assert.equal(s0.rows, 30, "翻页前 30 条");
  await page.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length === 60, null, { timeout: 5000 });
  await page.waitForTimeout(100);
  const s1 = await snap(s0.id);
  const older = log.filter((e) => e.before);
  assert.equal(older.length, 1, "滚到顶只翻了一页: " + JSON.stringify(older));
  assert.deepEqual([older[0].parts, older[0].before], ["main", "rp.71"], "上一页只要气泡, 游标 = 最早一行");
  assert.equal(s1.first, "rp.41", "上一页接在前面");
  assert.ok(Math.abs(s1.off - s0.off) <= 2, "锚点不跳 (" + s0.id + " 的底边): " + s0.off + " → " + s1.off);
  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  console.log("room-parts.dom: OK (首屏 " + rows0 + " 条 main 先出, side 随后; 上滚自动翻页 " + s0.rows + "→" + s1.rows + ")");
} finally {
  await browser.close().catch(() => {});
  server.close();
}
