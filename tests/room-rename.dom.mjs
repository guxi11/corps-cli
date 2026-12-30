// rolepage 改名弹框 DOM 回归:
//   - 输入框不是登录码样式 (不能 text-transform:uppercase 把实际 value 变大小写/看着像没生效);
//   - 保存成功后顶栏与右栏房间名片立即显示新名 (不等 /api/world 回来);
//   - 在途/滞后的旧 /api/world 与 /api/room 回包 (仍带旧名) 不会把刚改的新名盖回去。
// 起本地 http 服务 (最小 fixture + 真实 web/chat.js), 不碰线上 daemon / svr。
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
  console.log("room-rename.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0");
const G = "chat:wrG";
const T0 = Date.now() - 60_000;
const roomFact = {
  id: G, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "旧名", bound: true,
  host: { kind: "wizard", id: A }, members: [{ who: { kind: "wizard", id: A }, name: "alice", via: "founder", since: 1, ord: 1, host: true }],
  openDuties: 0, last: { seq: 1, at: T0 + 1000 },
};
const world = () => ({
  ok: true, at: Date.now(), base: G, self: "chat:wrG#guide", rooms: [roomFact], uidTargets: { [A]: "chat:wrG#guide" },
  nodes: [{ target: "chat:wrG#guide", kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] }],
  plans: [], schedules: [], chatNames: { [G]: "群" }, names: { [A]: "alice" }, humanNames: {}, degraded: false,
});
const roomResp = () => ({
  ok: true, at: Date.now(), room: roomFact, label: "旧名",
  members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }],
  duties: [], createdAt: T0, msgs: [], total: 0,
});
const wizardOf = (role, card) => ({
  ok: true, at: Date.now(), role: { id: "chat:wrG#guide", kind: "wizard", name: "alice", label: "alice", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
  uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null,
  ...(card ? {} : { all: false, msgs: [], total: 0, rooms: [roomFact] }),
});
let renameBody = null;
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json(roomResp());
  if (u.pathname === "/api/wizard") return json(wizardOf(u.searchParams.get("role") || "", u.searchParams.get("card") === "1"));
  if (u.pathname === "/api/duties") return json({ ok: true, tree: { roots: [], total: 0 }, columns: [], loaded: 0, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: true, who: { id: "U1", name: "张三", transport: "wecom" }, rooms: [G], anyAgent: true, perMinute: 20 });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/web/room/rename" && req.method === "POST") {
    let raw = ""; req.on("data", (c) => { raw += c; });
    req.on("end", () => { renameBody = JSON.parse(raw || "{}"); json({ ok: true, room: renameBody.room, name: renameBody.name, changed: true, messageId: "z.1" }); });
    return;
  }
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
  await page.goto(base + "/role?id=t-ticket&role=chat%3AwrG%23guide&room=" + encodeURIComponent(G), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rv-ttl", { timeout: 10000 });
  await page.waitForTimeout(300);
  const look = () => page.evaluate(() => ({
    ttl: (document.querySelector(".rv-ttl") || {}).innerText || "",
    rb: (document.querySelector(".rb-roomid .nm") || {}).innerText || "",
  }));
  const before = await look();
  assert.match(before.ttl, /旧名/, "初始顶栏显示旧名: " + JSON.stringify(before));
  assert.match(before.rb, /旧名/, "初始右栏房间名片显示旧名: " + JSON.stringify(before));

  await page.click("#rv-ttl-edit");
  await page.waitForSelector(".web-modal .wm-in");
  const input = await page.evaluate(() => {
    const i = document.querySelector(".web-modal .wm-in"); const cs = getComputedStyle(i);
    return { transform: cs.textTransform, ls: cs.letterSpacing };
  });
  assert.equal(input.transform, "none", "改名输入框不能 text-transform:uppercase (显示大写、实际值小写)");
  assert.equal(input.ls, "normal", "改名输入框不能带登录码的 letter-spacing");
  await page.fill(".web-modal .wm-in", "SHOW NEW RULES");
  await page.click(".web-modal .wm-ok");
  await page.waitForFunction(() => !!document.querySelector(".web-modal") === false, null, { timeout: 3000 });
  assert.deepEqual(renameBody, { room: G, name: "SHOW NEW RULES" }, "提交值大小写保持原样");

  // 不等 /api/world 回来, 本地立即更新顶栏 + 右栏房间名片
  await page.waitForTimeout(100);
  const after = await look();
  assert.match(after.ttl, /SHOW NEW RULES/, "保存后顶栏立即显示新名: " + JSON.stringify(after));
  assert.match(after.rb, /SHOW NEW RULES/, "保存后右栏房间名片立即显示新名: " + JSON.stringify(after));

  // 在途 / 滞后的旧 world/room 回包 (仍带旧名) 回来之后也不能被盖回去
  await page.waitForTimeout(1800);
  const later = await look();
  assert.match(later.ttl, /SHOW NEW RULES/, "旧 world 回包不覆盖新名 (顶栏): " + JSON.stringify(later));
  assert.match(later.rb, /SHOW NEW RULES/, "旧 world 回包不覆盖新名 (右栏名片): " + JSON.stringify(later));
  assert.deepEqual(errs, [], "页面无脚本错误");
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
console.log("room-rename.dom ok");
