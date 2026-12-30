// rolepage room 视图: 账本「🌱 新会话已就绪」下方画 /new 分界线 + 新会话宪章条 (点开懒加载全文)。
// 只画当前视角成员自己的 cut; 别的成员 cut 不挂到本页。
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
  console.log("room-cut-mark.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0");
const B = "w" + "2".padStart(12, "0");
const G = "chat:wrG2";
const T0 = Date.now() - 60_000;
const GUIDE = "chat:wrG2#guide", WORKER = "chat:wrG2#worker";
const memberA = { who: { kind: "wizard", id: A }, name: "alice", via: "founder", since: 1, ord: 1, host: true };
const memberB = { who: { kind: "wizard", id: B }, name: "bob", via: "founder", since: 2, ord: 2 };
const memberH = { who: { kind: "human", id: "U1" }, name: "张三", via: "founder", since: 3, ord: 3 };
const ROOM_DEF = { id: G, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "新会话群", summary: "", bound: true, host: { kind: "wizard", id: A }, members: [memberA, memberB, memberH], openDuties: 0, last: { seq: 3, at: T0 + 2000 } };
const world = () => ({
  ok: true, at: Date.now(), base: G, self: GUIDE, rooms: [ROOM_DEF], uidTargets: { [A]: GUIDE, [B]: WORKER },
  nodes: [
    { target: GUIDE, kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] },
    { target: WORKER, kind: "wizard", uid: B, name: "bob", label: "bob", base: G, tag: "worker", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] },
  ],
  plans: [], schedules: [], chatNames: { [G]: "新会话群" }, names: { [A]: "alice", [B]: "bob" }, humanNames: { "human:U1": "张三" }, degraded: false,
});
const cutA = { id: "mk-a", target: GUIDE, uid: A, sessionId: "sid-new-a", cut: "new", at: T0 + 950,
  html: '<div class="tg-mark cut-new" data-key="m:mk-a"><span class="l">新会话 · /new</span><span class="s">' + T0 + '</span></div>', charter: { tokens: 1234, at: T0 + 960 } };
const cutB = { id: "mk-b", target: WORKER, uid: B, sessionId: "sid-new-b", cut: "new", at: T0 + 1950,
  html: '<div class="tg-mark cut-new" data-key="m:mk-b"><span class="l">新会话 · /new</span><span class="s">' + T0 + '</span></div>', charter: { tokens: 2222, at: T0 + 1960 } };
const msgs = [
  { id: "g.1", seq: 1, room: G, author: { kind: "human", id: "U1" }, authorName: "张三", kind: "say", text: "开始聊", at: T0, origin: "inbound" },
  { id: "g.2", seq: 2, room: G, author: { kind: "daemon", id: "corps" }, authorName: "corps", kind: "system", text: "🌱 新会话已就绪 · 📂 /w · m", at: T0 + 1000, origin: "daemon", sessionCut: cutA },
  { id: "g.3", seq: 3, room: G, author: { kind: "daemon", id: "corps" }, authorName: "corps", kind: "system", text: "🌱 新会话已就绪 · 📂 /w", at: T0 + 2000, origin: "daemon", sessionCut: cutB },
];
const roomResp = () => ({
  ok: true, at: Date.now(), room: ROOM_DEF, label: ROOM_DEF.title,
  members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }, { id: B, kind: "wizard", name: "bob", label: "bob", via: "founder", ord: 2, since: 2 }, { id: "U1", kind: "human", name: "张三", label: "张三", via: "founder", ord: 3, since: 3 }],
  duties: [], createdAt: T0, msgs, total: msgs.length,
});
const wizardOf = (role, card) => ({
  ok: true, at: Date.now(), role: { id: role || GUIDE, kind: "wizard", name: "alice", label: "alice", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
  uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, charters: {},
  ...(card ? {} : { all: false, msgs: [], total: 0, rooms: [ROOM_DEF] }),
});
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json(roomResp());
  if (u.pathname === "/api/wizard") return json(wizardOf(u.searchParams.get("role") || "", u.searchParams.get("card") === "1"));
  if (u.pathname === "/api/charter") return json({ ok: true, role: GUIDE, at: T0 + 960, tokens: 1234, sections: [{ title: "身份", tokens: 12, body: "你是 alice。" }] });
  if (u.pathname === "/api/duties") return json({ ok: true, tree: { roots: [], total: 0 }, columns: [], loaded: 0, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: true, who: { id: "U1", name: "张三", transport: "wecom" }, rooms: [G], anyAgent: true, perMinute: 20 });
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
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(GUIDE) + "&room=" + encodeURIComponent(G), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rv-mark", { timeout: 10000 });
  await page.waitForTimeout(200);
  const look = () => page.evaluate(() => {
    const marks = [...document.querySelectorAll(".rv-mark")].map((x) => ({ text: x.innerText, id: x.getAttribute("data-id"), html: x.innerHTML }));
    const boxes = [...document.querySelectorAll(".rv-charter-box")].map((x) => ({ sid: x.getAttribute("data-charter-sid"), text: x.innerText }));
    const sys = document.querySelector('.rv-msg[data-id="g.2"]');
    const mk = document.querySelector(".rv-mark");
    return { marks, boxes, after: !!(sys && mk && (sys.compareDocumentPosition(mk) & Node.DOCUMENT_POSITION_FOLLOWING)), bd: [...document.querySelectorAll(".rv-charter-bd")].map((x) => x.innerText) };
  });
  const v0 = await look();
  assert.equal(v0.marks.length, 1, "只画当前视角成员 (guide) 的 cut, 别的成员 (worker) 不挂到本页: " + JSON.stringify(v0));
  assert.match(v0.marks[0].text, /新会话 · \/new/);
  assert.ok(v0.after, "分界线在「🌱 新会话已就绪」那一行之后");
  assert.equal(v0.boxes.length, 1, "分界线下方挂新会话宪章条");
  assert.equal(v0.boxes[0].sid, "sid-new-a");
  assert.match(v0.boxes[0].text, /宪章/);
  assert.match(v0.boxes[0].text, /1\.2k|1234/);

  // 点开宪章条: 懒加载全文并展开
  await page.click(".rv-charter-bar");
  await page.waitForFunction(() => (document.querySelector(".rv-charter-bd") || {}).innerText && document.querySelector(".rv-charter-bd").innerText.includes("你是 alice。"), null, { timeout: 5000 });
  const v1 = await look();
  assert.ok(v1.bd.some((t) => t.includes("你是 alice。")), "点开后显示宪章全文");
  assert.deepEqual(errs, [], "页面无脚本错误");
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
console.log("room-cut-mark.dom ok");
