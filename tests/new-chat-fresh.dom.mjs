// web「创建军团」新建副本: ① 还没有消息的新 chat 按开房时刻 (openedAt) 排在列表最前, 不沉底;
// ② 服务端名册还没有新副本时 /api/wizard 退回查看者本人 —— 前端不采纳 (视角不被带走), 稍后重取, 认出后停在 <副本, 新 room> 组合视图。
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
  console.log("new-chat-fresh.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0"), C = "w" + "3".padStart(12, "0");
const G = "chat:wrG", OLD = "chat:wrOld", NEW = "web:U1|" + C, CT = "user:U1#lead-3";
const T0 = Date.now() - 60_000;
const mem = (id, name) => ({ who: { kind: "wizard", id }, name, via: "founder", since: 1, ord: 1, host: true });
const human = { who: { kind: "human", id: "U1" }, name: "张三", via: "inbound", since: 2, ord: 2, host: false };
const last = (at, preview) => ({ seq: 3, at, author: { kind: "wizard", id: A }, authorName: "alice", preview });
const group = (id, title, at) => ({ id, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title, bound: true, host: { kind: "wizard", id: A }, members: [mem(A, "alice"), human], openDuties: 0, last: last(at, title + " 的一句") });
// NEW = 刚建的副本 web 会话: 没有任何行 (没有 last), 只有开房时刻 —— 比两个群的最后一句都新。
const ROOMS = {
  [G]: group(G, "群G", T0 + 5000),
  [OLD]: group(OLD, "旧群", T0),
  [NEW]: { id: NEW, kind: "web", transport: "web", kindLabel: "web", kindShort: "web", title: "", bound: false, host: { kind: "wizard", id: C }, members: [mem(C, "lead-3"), human], openDuties: 0, openedAt: T0 + 30_000 },
};
let opened = false;   // open 之后新 room 才进 world
let known = false;    // 服务端名册认得新副本了没有 (模拟 svr 的名册滞后)
const node = (target, uid, name) => ({ target, kind: "wizard", uid, name, label: name, base: G, tag: name, chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0, rels: [] });
const world = () => ({
  ok: true, at: Date.now(), base: G, self: "chat:wrG#a",
  rooms: [ROOMS[G], ROOMS[OLD], ...(opened ? [ROOMS[NEW]] : [])],
  uidTargets: { [A]: "chat:wrG#a", ...(known ? { [C]: CT } : {}) },
  nodes: [node("chat:wrG#a", A, "alice"), ...(known ? [node(CT, C, "lead-3")] : [])],
  plans: [], schedules: [], chatNames: { [G]: "群G", [OLD]: "旧群" }, names: { [A]: "alice", [C]: "lead-3" }, humanNames: { U1: "张三" }, degraded: false,
});
const roomResp = (id) => ({ ok: true, at: Date.now(), room: ROOMS[id] || ROOMS[G], label: (ROOMS[id] || ROOMS[G]).title,
  members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }], duties: [], createdAt: T0, msgs: [], total: 0 });
// 服务端 pickRole: 认不出的 role 退回查看者本人 (human:U1)。
const wizardOf = (asked, card) => {
  const id = asked === CT && !known ? "human:U1" : asked || "chat:wrG#a";
  const who = id === CT ? { name: "lead-3", uid: C } : id === "human:U1" ? { name: "张三", uid: "" } : { name: "alice", uid: A };
  return {
    ok: true, at: Date.now(), role: { id, kind: id.startsWith("human:") ? "human" : "wizard", name: who.name, label: who.name, description: "", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
    uid: who.uid, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null,
    ...(asked && id !== asked ? { unresolved: true } : {}),
    ...(card ? {} : { all: false, msgs: [], total: 0, rooms: Object.values(ROOMS) }),
  };
};
const wizAsks = [];
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json(roomResp(u.searchParams.get("room") || ""));
  if (u.pathname === "/api/wizard") { wizAsks.push(u.searchParams.get("role") || ""); return json(wizardOf(u.searchParams.get("role") || "", u.searchParams.get("card") === "1")); }
  if (u.pathname === "/api/duties") return json({ ok: true, tree: { roots: [], total: 0 }, columns: [], loaded: 0, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: true, who: { id: "U1", name: "张三", transport: "web" }, rooms: [G, OLD, ...(opened ? [NEW] : [])], anyAgent: true, perMinute: 20 });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/web/stewards") return json({ ok: true, stewards: [{ id: "cls-lead", name: "lead", workspace: "/w/lead", description: "" }] });
  if (u.pathname === "/api/web/open" && req.method === "POST") {
    req.resume();
    req.on("end", () => { opened = true; json({ ok: true, room: NEW, wizard: { uid: C, name: "lead-3", target: CT } }); });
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
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#a") + "&room=" + encodeURIComponent(G), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelectorAll(".ci.top").length >= 2 && document.querySelector(".c-new") && !document.querySelector(".c-new").hidden, null, { timeout: 10000 });
  const side = () => page.evaluate(() => [...document.querySelectorAll(".ci.top")].map((e) => e.getAttribute("data-room")));
  const roleNow = () => page.evaluate(() => new URL(location.href).searchParams.get("role"));

  await page.click(".c-new");
  await page.waitForSelector(".wm-stew", { timeout: 5000 });
  await page.click(".wm-stew");
  // ① 新 chat (没有消息, openedAt 比两个群的最后一句都新) 进列表就在最前
  await page.waitForFunction((n) => { const e = document.querySelector(".ci.top"); return e && e.getAttribute("data-room") === n; }, NEW, { timeout: 8000 });
  assert.deepEqual(await side(), [NEW, G, OLD], "没有消息的新 chat 按开房时刻排在最前");
  const ts = await page.evaluate((n) => ((document.querySelector('.ci.top[data-room="' + n + '"] .ts') || {}).textContent || "").trim(), NEW);
  assert.ok(ts, "新 chat 行上有时间 (取开房时刻): " + JSON.stringify(ts));

  // ② 名册还没有新副本: /api/wizard 回的是查看者本人 —— 视角不被带走, 稍后重取
  const t0 = Date.now();
  while (wizAsks.filter((r) => r === CT).length < 2 && Date.now() - t0 < 8000) await page.waitForTimeout(100);
  await page.waitForTimeout(200);
  assert.equal(await roleNow(), CT, "名册滞后期间视角仍是新副本 (没被退回 human:U1)");
  const missAsks = wizAsks.filter((r) => r === CT).length;
  // 名册追上: 下一次重取认出新副本, 停在它身上
  known = true;
  const t1 = Date.now();
  while (wizAsks.filter((r) => r === CT).length <= missAsks && Date.now() - t1 < 6000) await page.waitForTimeout(100);
  assert.ok(wizAsks.filter((r) => r === CT).length > missAsks, "名册滞后时会自动重取 /api/wizard");
  await page.waitForTimeout(600);
  assert.equal(await roleNow(), CT, "认出后视角停在新副本");
  assert.ok(!wizAsks.includes("human:U1"), "从没改成按查看者本人取数: " + JSON.stringify(wizAsks));
  assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join(" / "));

  // ③ 别的接入点 (飞书 / 企微) 刚建的会话, 点详情链接开页: 名册滞后时名片退回查看者本人 (unresolved) ——
  //    先照退回的画, 名册追上后不用点 chatitem, 自动落到链接指的成员 (与点击后拉到的版本一致)
  known = false;
  const p2 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  p2.on("pageerror", (e) => errs.push(String(e)));
  await p2.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(CT), { waitUntil: "domcontentloaded" });
  const role2 = () => p2.evaluate(() => new URL(location.href).searchParams.get("role"));
  await p2.waitForFunction(() => new URL(location.href).searchParams.get("role") === "human:U1", null, { timeout: 8000 });
  known = true;
  await p2.waitForFunction((ct) => new URL(location.href).searchParams.get("role") === ct, CT, { timeout: 6000 });
  assert.equal(await role2(), CT, "名册追上后开页视角自动落到链接指的成员");
  await p2.waitForTimeout(2000);
  assert.equal(await role2(), CT, "之后不再被改回");
  // 人开页后自己点了别处: 名册追上也不替他改视图
  known = false;
  const p3 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p3.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(CT), { waitUntil: "domcontentloaded" });
  await p3.waitForFunction(() => new URL(location.href).searchParams.get("role") === "human:U1" && document.querySelector('.ci.top[data-room="chat:wrOld"]'), null, { timeout: 8000 });
  await p3.click('.ci.top[data-room="chat:wrOld"]');
  await p3.waitForTimeout(300);
  const seat = await p3.evaluate(() => location.search);
  known = true;
  await p3.waitForTimeout(3500);
  assert.equal(await p3.evaluate(() => location.search), seat, "人点过别处后不再自动改视图");
  assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join(" / "));
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
console.log("new-chat-fresh.dom ok");
