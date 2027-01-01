// rolepage 改名弹框 / 显示 DOM 回归:
//   - 输入框不是登录码样式 (不能 text-transform:uppercase 把实际 value 变大小写);
//   - 保存成功后顶栏、侧栏条目与右栏房间名片立即显示新名 (不等 /api/world 回来);
//   - 在途/滞后的旧 /api/world 与 /api/room 回包 (仍带旧名) 不会把刚改的新名盖回去;
//   - room 视图顶栏显示 room 名 (不被选中 duty 的标题盖掉); 显式 title 优先于 LLM 摘要。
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
const P = "chat:wrP", G = "chat:wrG";
const T0 = Date.now() - 60_000;
const member = { who: { kind: "wizard", id: A }, name: "alice", via: "founder", since: 1, ord: 1, host: true };
const ROOM_DEFS = {
  [P]: { id: P, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "父房间", summary: "旧摘要", bound: true, host: { kind: "wizard", id: A }, members: [member], openDuties: 0, last: { seq: 1, at: T0 + 1000 } },
  [G]: { id: G, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "旧名", bound: true, host: { kind: "wizard", id: A }, members: [member], openDuties: 0, last: { seq: 1, at: T0 + 1000 } },
};
const world = () => ({
  ok: true, at: Date.now(), base: G, self: "chat:wrG#guide", rooms: [ROOM_DEFS[P], ROOM_DEFS[G]], uidTargets: { [A]: "chat:wrG#guide" },
  nodes: [{ target: "chat:wrG#guide", kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群", cwd: "/w", busy: false, alive: true, lastTs: T0 + 1000, rels: [] }],
  plans: [], schedules: [], chatNames: { [G]: "群" }, names: { [A]: "alice" }, humanNames: {}, degraded: false,
});
const roomResp = (id) => {
  const rf = ROOM_DEFS[id] || ROOM_DEFS[G];
  return {
    ok: true, at: Date.now(), room: rf, label: rf.title,
    members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true }],
    duties: [], createdAt: T0, msgs: [], total: 0,
  };
};
const wizardOf = (role, card) => ({
  ok: true, at: Date.now(), role: { id: "chat:wrG#guide", kind: "wizard", name: "alice", label: "alice", description: "host", cwd: "/w", model: "m", bornAt: 1, chat: "群", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
  uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null,
  ...(card ? {} : { all: false, msgs: [], total: 0, rooms: [ROOM_DEFS[P], ROOM_DEFS[G]] }),
});
const node = (card, children = []) => ({ card, children, summary: card.blocker, descendants: children.length, closed: 0 });
const card = (key, room, title) => ({ key, msg: key, room, holder: { kind: "wizard", id: A }, holderName: "alice", title, openedAt: T0, blocker: "running" });
const TREE = [node(card("root", P, "父任务"), [node(card("child", G, "子任务标题"))])];
const renames = [];
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  const json = (o) => send("application/json", JSON.stringify(o));
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return json(world());
  if (u.pathname === "/api/room") return json(roomResp(u.searchParams.get("room") || ""));
  if (u.pathname === "/api/wizard") return json(wizardOf(u.searchParams.get("role") || "", u.searchParams.get("card") === "1"));
  if (u.pathname === "/api/duties") return json({ ok: true, tree: { roots: TREE, total: 1 }, columns: [], loaded: 0, archived: 0 });
  if (u.pathname === "/api/web/me") return json({ ok: true, who: { id: "U1", name: "张三", transport: "wecom" }, rooms: [P, G], anyAgent: true, perMinute: 20 });
  if (u.pathname === "/api/web/seen") return json({ ok: true, seen: {} });
  if (u.pathname === "/api/web/room/rename" && req.method === "POST") {
    let raw = ""; req.on("data", (c) => { raw += c; });
    req.on("end", () => { const b = JSON.parse(raw || "{}"); renames.push(b); json({ ok: true, room: b.room, name: b.name, changed: true, messageId: "z." + renames.length }); });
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
  await page.goto(base + "/role?id=t-ticket&role=chat%3AwrG%23guide&room=" + encodeURIComponent(P), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rv-ttl", { timeout: 10000 });
  await page.waitForTimeout(300);
  const look = () => page.evaluate(([p, g]) => ({
    ttl: (document.querySelector(".rv-ttl") || {}).innerText || "",
    rb: (document.querySelector(".rb-roomid .nm") || {}).innerText || "",
    top: ((document.querySelector('.ci.top[data-room="' + p + '"] .nm') || {}).innerText || "").trim(),
    kid: ((document.querySelector('.ci.kid[data-room="' + g + '"] .nm') || {}).innerText || "").trim(),
  }), [P, G]);
  const before = await look();
  assert.match(before.ttl, /父房间/, "初始顶栏 = room 名 (不是摘要/子任务标题): " + JSON.stringify(before));
  assert.match(before.rb, /父房间/, "初始右栏房间名片 = room 名: " + JSON.stringify(before));
  assert.equal(before.top, "父房间", "侧栏顶层条目: 显式 room title 优先于 LLM 摘要: " + JSON.stringify(before));
  assert.equal(before.kid, "旧名", "子会话 chat item: 显式 room 名优先于 duty 标题「子任务标题」: " + JSON.stringify(before));

  // 1) 改名父 room: 输入框大小写保留 + 顶栏/侧栏/房间名片立即更新 + 旧回包不覆盖
  await page.click("#rv-ttl-edit");
  await page.waitForSelector(".web-modal .wm-in");
  const input = await page.evaluate(() => {
    const i = document.querySelector(".web-modal .wm-in"); const cs = getComputedStyle(i);
    return { transform: cs.textTransform, ls: cs.letterSpacing };
  });
  assert.equal(input.transform, "none", "改名输入框不能 text-transform:uppercase (显示大写、实际值小写)");
  assert.equal(input.ls, "normal", "改名输入框不能带登录码的 letter-spacing");
  await page.fill(".web-modal .wm-in", "New Parent Name");
  await page.click(".web-modal .wm-ok");
  await page.waitForFunction(() => !document.querySelector(".web-modal"), null, { timeout: 3000 });
  assert.deepEqual(renames[0], { room: P, name: "New Parent Name" }, "提交值大小写保持原样");
  await page.waitForTimeout(150);
  const after = await look();
  assert.match(after.ttl, /New Parent Name/, "保存后顶栏立即显示新名: " + JSON.stringify(after));
  assert.match(after.rb, /New Parent Name/, "保存后右栏房间名片立即显示新名: " + JSON.stringify(after));
  assert.equal(after.top, "New Parent Name", "保存后侧栏条目立即显示新名: " + JSON.stringify(after));
  await page.waitForTimeout(1600);
  const later = await look();
  assert.match(later.ttl, /New Parent Name/, "旧 world 回包不覆盖新名 (顶栏): " + JSON.stringify(later));
  assert.match(later.rb, /New Parent Name/, "旧 world 回包不覆盖新名 (右栏名片): " + JSON.stringify(later));
  assert.equal(later.top, "New Parent Name", "旧 world 回包不覆盖新名 (侧栏): " + JSON.stringify(later));

  // 2) 子会话 chat detail (成员视图): 侧栏子行点行身 (不是话题) → 成员视图; room 起过显式名时顶栏话题用 room 名,
  //    改名后子会话顶栏立即变新名 (不看会话列表)
  await page.click('.ci.kid[data-room="' + G + '"] .av');   // 行身 = 头像 (第二行没有最后一条消息时是空的, 不可点)
  await page.waitForFunction(() => /alice：旧名/.test((document.querySelector(".rv-ttl") || {}).innerText || ""), null, { timeout: 5000 });
  const childMember = await look();
  assert.match(childMember.ttl, /alice：旧名/, "子会话 chat detail 顶栏 = 成员：room 名 (不是 duty 标题「子任务标题」): " + JSON.stringify(childMember));
  assert.equal(await page.locator("#rv-ttl-edit").count(), 1, "组合视图 <member,[room]> 标题保留改名按钮: " + JSON.stringify(childMember));
  await page.click("#rv-ttl-edit");
  await page.waitForSelector(".web-modal .wm-in");
  await page.fill(".web-modal .wm-in", "SHOW NEW RULES");
  await page.click(".web-modal .wm-ok");
  await page.waitForFunction(() => !document.querySelector(".web-modal"), null, { timeout: 3000 });
  assert.deepEqual(renames[1], { room: G, name: "SHOW NEW RULES" });
  await page.waitForTimeout(150);
  const childAfter = await look();
  assert.match(childAfter.ttl, /alice：SHOW NEW RULES/, "子会话 chat detail 改名后顶栏立即显示新名: " + JSON.stringify(childAfter));
  assert.equal(childAfter.kid, "SHOW NEW RULES", "子会话 chat item 立即采用新 room 名: " + JSON.stringify(childAfter));
  await page.waitForTimeout(1600);
  const childLater = await look();
  assert.match(childLater.ttl, /alice：SHOW NEW RULES/, "子会话新名不被滞后回包盖回: " + JSON.stringify(childLater));
  assert.equal(childLater.kid, "SHOW NEW RULES", "子会话 chat item 新名不被滞后回包盖回: " + JSON.stringify(childLater));
  // 点标题成员 → 只选成员本身 (成员视图, 列出全部 rooms): 维持原样, 不出改名按钮
  await page.click(".rv-ttl .rv-ttl-mem");
  await page.waitForFunction(() => /New Parent Name/.test((document.querySelector(".rv-ttl") || {}).innerText || "") && /SHOW NEW RULES/.test((document.querySelector(".rv-ttl") || {}).innerText || ""), null, { timeout: 5000 });
  const memAll = await look();
  assert.match(memAll.ttl, /alice：.*New Parent Name.*SHOW NEW RULES/, "成员视图标题列出该成员全部 rooms (room 名用改后的名): " + JSON.stringify(memAll));
  assert.equal(await page.locator("#rv-ttl-edit").count(), 0, "成员视图 (自动补全全部 rooms) 不出改名按钮: " + JSON.stringify(memAll));

  // 3) 嵌套子 room 的 room 视图 (点子行话题 .nm): 顶栏仍是 room 名, 不是子任务标题
  await page.click('.ci.kid[data-room="' + G + '"] .nm');
  await page.waitForFunction(() => ((document.querySelector(".rb-roomid .nm") || {}).innerText || "").includes("SHOW NEW RULES"), null, { timeout: 5000 });
  assert.equal(((await look()).ttl || "").trim(), "SHOW NEW RULES", "子 room 视图顶栏 = room 名 (不是 成员：话题): " + JSON.stringify(await look()));
  const childRoom = await look();
  assert.match(childRoom.ttl, /SHOW NEW RULES/, "子 room 视图顶栏 = room 名 (不被 duty 标题盖掉): " + JSON.stringify(childRoom));
  assert.match(childRoom.rb, /SHOW NEW RULES/, "子 room 视图右栏名片 = 新名: " + JSON.stringify(childRoom));

  // 4) 清掉显式 room 名 (name=""): chat item 回落到原口径 (子会话 = duty 标题)
  await page.click("#rv-ttl-edit");
  await page.waitForSelector(".web-modal .wm-in");
  await page.fill(".web-modal .wm-in", "");
  await page.click(".web-modal .wm-ok");
  await page.waitForFunction(() => !document.querySelector(".web-modal"), null, { timeout: 3000 });
  assert.deepEqual(renames[2], { room: G, name: "" }, "清名提交空串");
  await page.waitForTimeout(150);
  const cleared = await look();
  assert.equal(cleared.kid, "子任务标题", "清掉显式 room 名后子会话 chat item 回退 duty 标题: " + JSON.stringify(cleared));
  await page.waitForTimeout(1600);
  const clearedLater = await look();
  assert.equal(clearedLater.kid, "子任务标题", "清名后滞后旧回包不把 room 名盖回来: " + JSON.stringify(clearedLater));
  assert.deepEqual(errs, [], "页面无脚本错误");
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
console.log("room-rename.dom ok");
