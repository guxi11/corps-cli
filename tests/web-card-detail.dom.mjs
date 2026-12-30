// rolepage web 审批卡: 「查看详情」在卡片内联展开 (不跳外部 /detail), room / 成员组合 / 成员视图一致。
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
  console.log("web-card-detail.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0");
const GUIDE = "chat:wrG#guide";
const WROOM = "web:T1|" + A;
const T0 = Date.now() - 60_000;
const memberA = { who: { kind: "wizard", id: A }, name: "alice", via: "founder", since: 1, ord: 1, host: true };
const memberH = { who: { kind: "human", id: "U1" }, name: "张三", via: "founder", since: 2, ord: 2 };
const ROOM_DEF = { id: WROOM, kind: "direct", transport: "web", kindLabel: "web 会话", kindShort: "单聊", title: "web 会话", summary: "", bound: true, host: { kind: "wizard", id: A }, members: [memberA, memberH], openDuties: 0, last: { seq: 2, at: T0 + 2000 } };
const FULL = "truncate -s 0 /tmp/x && echo very-long-command-tail-for-inline-detail";
const CARD = {
  id: "card-1", from: { label: "🫡 .alice", tone: "alert" }, title: "执行审批卡验收 truncate 命令",
  quote: { text: "truncate -s 0 /tmp/x", url: "https://bubble.top/detail?id=card-1" },
  facts: [{ label: "危险", value: "命中「清空文件 truncate」" }],
  links: [{ label: "🔍 完整命令 · 详情", url: "https://bubble.top/detail?id=card-1" }],
  menu: { label: "更多", items: [{ label: "📄 展开完整命令", key: "FULLCMD|card-1" }] },
  buttons: [{ label: "✅ 已通过", key: "noop:card-1", inert: true }],
  room: WROOM, at: T0 + 1000, updatedAt: T0 + 2000,
  detail: { toolName: "Bash", inputText: FULL, cwd: "/w", decision: "allow", decidedBy: "张三", decidedAt: T0 + 2000, transcriptTail: "上一条用户消息：执行测试" },
};
const world = () => ({
  ok: true, at: Date.now(), base: WROOM, self: GUIDE, rooms: [ROOM_DEF], uidTargets: { [A]: GUIDE },
  nodes: [{ target: GUIDE, kind: "wizard", uid: A, name: "alice", label: "alice", base: "chat:wrG", tag: "guide", chat: "web", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] }],
  plans: [], schedules: [], chatNames: { [WROOM]: "web 会话" }, names: { [A]: "alice" }, humanNames: { "human:U1": "张三" }, degraded: false,
});
const msgs = [
  { id: "g.1", seq: 1, room: WROOM, author: { kind: "human", id: "U1" }, authorName: "张三", kind: "say", text: "测试一下", at: T0, origin: "inbound" },
  { id: "g.2", seq: 2, room: WROOM, author: { kind: "wizard", id: A }, authorName: "alice", kind: "reply", status: "done", text: "已完成", at: T0 + 2500, origin: "tool" },
];
const roomResp = () => ({
  ok: true, at: Date.now(), room: ROOM_DEF, label: ROOM_DEF.title, createdAt: T0,
  members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }, { id: "U1", kind: "human", name: "张三", label: "张三", via: "founder", ord: 2, since: 2 }],
  duties: [], createdAt: T0, msgs, total: msgs.length, cards: [CARD],
});
const wizRole = () => ({ id: GUIDE, kind: "wizard", name: "alice", label: "alice", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "web", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 });
const wizardResp = () => ({
  ok: true, at: Date.now(), role: wizRole(), uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, charters: {}, total: 0,
  stream: [{ id: "card:" + WROOM + ":card-1", kind: "card", ts: CARD.at, room: WROOM, roomLabel: "web 会话", card: CARD }],
});
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json(roomResp());
  if (u.pathname === "/api/wizard") return json(wizardResp());
  if (u.pathname === "/api/duties") return json({ ok: true, tree: { roots: [], total: 0 }, columns: [], loaded: 0, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: true, who: { id: "U1", name: "张三", transport: "wecom" }, rooms: [WROOM], anyAgent: true, perMinute: 20 });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  const look = () => page.evaluate(() => {
    const card = document.querySelector(".rv-msg.k-card");
    const panel = card && card.querySelector(".wc-detail");
    return {
      card: !!card,
      hrefs: card ? [...card.querySelectorAll("a")].map((a) => a.getAttribute("href")) : [],
      detailHidden: panel ? panel.hasAttribute("hidden") : null,
      detailText: panel ? panel.textContent : "",
      btnText: card && card.querySelector(".wc-detail-btn") ? card.querySelector(".wc-detail-btn").innerText : "",
      expanded: card && card.querySelector(".wc-detail-btn") ? card.querySelector(".wc-detail-btn").getAttribute("aria-expanded") : "",
    };
  });
  const checkOpen = async (label) => {
    const v0 = await look();
    assert.equal(v0.card, true, label + ": 卡片渲染");
    assert.equal(v0.hrefs.length, 0, label + ": 卡片内不再有外链 (无 /detail 跳转)");
    assert.equal(v0.detailHidden, true, label + ": 详情默认收起");
    assert.equal(v0.btnText, "查看详情");
    await page.click('.rv-msg.k-card .wc-detail-btn');
    await page.waitForTimeout(120);
    const v1 = await look();
    assert.equal(v1.detailHidden, false, label + ": 点查看详情内联展开");
    assert.equal(v1.btnText, "收起详情");
    assert.equal(v1.expanded, "true");
    assert.ok(v1.detailText.includes(FULL), label + ": 展开含完整命令/参数");
    assert.ok(v1.detailText.includes("命中「清空文件 truncate」"), label + ": 展开含风险/审核");
    assert.ok(v1.detailText.includes("Bash") && v1.detailText.includes("/w"), label + ": 展开含工具/目录");
    assert.ok(v1.detailText.includes("已通过") && v1.detailText.includes("张三"), label + ": 展开含审批状态");
    assert.ok(v1.detailText.includes("上一条用户消息"), label + ": 展开含会话上文");
    await page.click('.rv-msg.k-card .wc-detail-btn');
    await page.waitForTimeout(80);
    const v2 = await look();
    assert.equal(v2.detailHidden, true, label + ": 再点收起");
    // menu「📄 展开完整命令」同样内联展开 (不是外链 / 不发系统消息)
    await page.click('.rv-msg.k-card .wc-menu [data-web="card-detail"]');
    await page.waitForTimeout(80);
    const v3 = await look();
    assert.equal(v3.detailHidden, false, label + ": 菜单展开完整命令也走内联详情");
  };
  // 1) room 视图
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(GUIDE) + "&room=" + encodeURIComponent(WROOM), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rv-msg.k-card", { timeout: 10000 });
  await checkOpen("room");
  // 2) 成员组合视图 (<member,[room]>)
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(GUIDE) + "&room=&mrooms=" + encodeURIComponent(WROOM), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rv-msg.k-card", { timeout: 10000 });
  await checkOpen("combo");
  // 3) 成员视图
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(GUIDE) + "&room=", { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rv-msg.k-card", { timeout: 10000 });
  await checkOpen("member");
  assert.deepEqual(errs, [], "页面无脚本错误");
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
console.log("web-card-detail.dom ok");
