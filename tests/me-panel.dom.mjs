// DOM 验收 (手动跑, 不进 CI): rolepage 的「我」面板 (docs/design/me-panel.md) ——
//   导航按钮开 / 关面板 (#me)、四节渲染 (对账条 / 规则 / 候选 / 预测行)、「你没说好」标记、点预测行回到原 room、
//   没有画像目录时的空态、窄屏不溢出。ME_SHOT=<png 路径> 时顺手截一张桌面图。
// 跑法: node --import tsx tests/me-panel.dom.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) { console.log("me-panel-dom: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

const { createChatRoutes, chatRouteTable } = await import("../src/shared/chat-http.ts");
const { buildRoomFacts } = await import("../src/shared/room-view.ts");
const { applyOp, DAEMON, emptyRoom } = await import("../src/shared/room.ts");


const { createMeReader } = await import("../src/shared/me-view.ts");
const { meUser } = await import("../src/shared/user-id.ts");
const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");

const A = "w" + "1".padStart(12, "0"), H1 = { kind: "human", id: "U1" };
const G = "chat:wrG", role = "chat:wrG#alice";
const now = Date.now();
const room = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: now - 10000, room: G, kind: "wecom-group", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9500, room: G, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9400, room: G, who: H1, ord: 2, via: "founder", by: DAEMON });
  applyOp(s, { op: "msg", at: now - 9000, room: G, id: "m1.1", seq: 1, author: { kind: "wizard", id: A }, ord: 1, speak: "member", kind: "reply", text: "方案 A 还是 B?", wake: [], status: "need", to: [H1] });
  return s;
})();

// 画像目录: 与 cli/me-shadow.ts 同一份目录布局 (memory/users/<meUser(uid)>/)。
const mk = (withData) => {
  const users = mkdtempSync(join(tmpdir(), "me-panel-"));
  if (!withData) return users;
  const dir = join(users, meUser(H1.id));
  mkdirSync(dir, { recursive: true });
  const h = (n) => now - n * 3600_000;
  const P = (k, at, cls, prediction, rule, rm = G) => ({ t: "predict", at, key: k + "@human:U1", room: rm, cls, prediction, ...(rule ? { rule } : {}) });
  const O = (k, at, verdict, actual, affirm) => ({ t: "outcome", at, key: k + "@human:U1", verdict, actual, affirm });
  const rows = [
    P("m1.1", h(5), "A2", "选 A: 改动面小, 先落地再说", "R1"), O("m1.1", h(4.9), "agree", "好, 就 A", true),
    P("m4.2", h(4), "A3", "会让它先 push 到 main 再发版"), O("m4.2", h(3.9), "opposite", "先别推, 等我看完 diff", false),
    P("m5.3", h(3), "A2", "选 B (保持现状, 不加兼容层)", "R2"), O("m5.3", h(2.9), "partial", "B, 但命名要改成 meView", false),
    P("m6.1", h(2), "A1", "把已有结论指给它: 见上一条"), O("m6.1", h(1.9), "lapsed", "(无人答复就被系统关)", false),
    P("m7.4", h(1), "A2", "继续, 不用再问", "R1"),
  ];
  writeFileSync(join(dir, "decisions.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(dir, "profile.md"), [
    "# 已采纳的规则",
    "- R1 · 情境: 成员给出 A/B 方案, 其中一个是继续推进 · 选择: 选推进落地的那个 · 范围: 全部 · 档位: 建议 · 证据: m1.1,m2.3,m9.1",
    "- R2 · 情境: 命名 / 兼容层的取舍 · 选择: 不留旧名, 不加兼容层 · 范围: corps 仓库 · 档位: 自动 · 证据: m3.2,m3.5",
  ].join("\n"));
  const cand = (id, status, sit, cho) => JSON.stringify({ id, at: h(6), situation: sit, choice: cho, scope: "全部", evidence: ["x.1", "x.2", "x.3"], status });
  writeFileSync(join(dir, "candidates.jsonl"), [
    cand("C1", "proposed", "git pull 被未提交改动拦住", "stash 后对齐 origin"),
    cand("C1", "briefed", "git pull 被未提交改动拦住", "stash 后对齐 origin"),
    cand("C2", "adopted", "改动已验收, 只等授权 push", "他一个字授权, 没授权前不 push"),
  ].join("\n") + "\n");
  writeFileSync(join(dir, "state.json"), JSON.stringify({ start: h(7), hours: 24, ruleStats: { R1: { hit: 2, overturned: 0 } } }));
  return users;
};

const records = [{ kind: "chat", id: "tk", createdAt: now - 9000, target: role }];
const store = { get: (id) => records.find((r) => r.id === id), list: () => records };
const NAMES = { nameOf: (w) => (w.kind === "human" ? "张一" : "alice"), roomLabel: (r) => r };
const facts = {
  wizards: [{ target: role, name: "alice", uid: A, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy: false, alive: true, bornAt: now - 9000, lastActivity: now - 100, summary: "" }],
  rooms: buildRoomFacts([room], NAMES), plans: [], schedules: [], chatNames: { [G]: "群G" }, names: { [A]: "alice", U1: "张一" }, humanNames: { "human:U1": "张一" },
};
const rooms = { ids: () => [G], get: () => room };
let usersDir = mk(true);
const mkServer = (usersDir) => {
  const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: H1 }) }, createMeReader(usersDir));
  const table = chatRouteTable(routes);
  return createServer((req, res) => {
    const u = new URL(req.url || "/", "http://x");
    const h = table["GET " + u.pathname] ?? (u.pathname === "/api/me" ? routes.me : undefined);
    if (!h) { res.statusCode = 404; res.end("no"); return; }
    h(req, res, u);
  });
};
const listen = async (s) => { await new Promise((r) => s.listen(0, "127.0.0.1", r)); return "http://127.0.0.1:" + s.address().port; };
const server = mkServer(usersDir), empty = mkServer(mk(false));
const base = await listen(server), baseEmpty = await listen(empty);
const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=", { waitUntil: "load" });

  // 1. 导航按钮开面板, URL 带 #me
  const btn = page.locator('button.nav-tool[data-nav="me"]');
  await btn.waitFor({ timeout: 8000 });
  assert.equal(await btn.getAttribute("aria-pressed"), "false");
  await btn.click();
  await page.waitForSelector("#me-in .me-sec", { timeout: 8000 });
  assert.equal(await page.locator('button.nav-tool[data-nav="me"]').getAttribute("aria-pressed"), "true");
  assert.ok((await page.evaluate(() => location.hash)) === "#me", "面板开着时 URL 带 #me");
  assert.equal(await page.locator("#me-in .me-sec").count(), 4, "四节");

  // 2. 对账: 条与「没说好」切片 (4 条对账, 其中 1 个 lapsed 不计入; judged = 3: agree / opposite / partial)
  const bars = await page.locator("#me-in .me-bar").allInnerTexts();
  assert.equal(bars.length, 2);
  assert.match(bars[0], /全部[\s\S]*33%[\s\S]*1 \/ 3/, "全部严格一致 1/3: " + bars[0]);
  assert.match(bars[1], /你没说好的[\s\S]*0%[\s\S]*0 \/ 2/, "你没说好的 0/2: " + bars[1]);
  assert.equal(await page.locator("#me-in .me-mark").count(), 1, "「全部」条上有基线竖线");
  assert.ok(await page.locator("#me-in .me-warn").isVisible(), "样本 < 30 有警示");
  // 3. 规则 / 候选
  assert.equal(await page.locator("#me-in .me-sec").nth(1).locator(".me-item").count(), 2);
  assert.match(await page.locator("#me-in .me-sec").nth(1).innerText(), /命中 2 · 推翻 0[\s\S]*命中 — · 推翻 —/);
  const cands = await page.locator("#me-in .me-sec").nth(2).innerText();
  assert.match(cands, /C1[\s\S]*已简报 · 等你点头[\s\S]*回「\.me 采纳 C1」/, "同 id 取最新快照 (briefed)");
  assert.match(cands, /已采纳/);
  // 4. 预测行: 5 条, 「你没说好」标 2 个 (opposite + partial; lapsed / waiting 不标)
  assert.equal(await page.locator("#me-in .me-row").count(), 5);
  assert.equal(await page.locator("#me-in .me-neg").count(), 2);
  assert.match(await page.locator("#me-in .me-row").first().innerText(), /等你/, "最新一条还在等你答复");
  // 5. 不溢出
  const ov = await page.evaluate(() => { const e = document.querySelector("#me-in"); return e.scrollWidth - e.clientWidth; });
  assert.ok(ov <= 1, "桌面不横向溢出: " + ov);
  if (process.env.ME_SHOT_ROWS) await page.locator("#me-in .me-sec").nth(3).screenshot({ path: process.env.ME_SHOT_ROWS });
  if (process.env.ME_SHOT) { await page.waitForTimeout(300); await page.screenshot({ path: process.env.ME_SHOT }); }

  // 6. 点预测行 → 回到原 room 的那条
  await page.locator("#me-in .me-row").nth(4).click();
  await page.waitForSelector('.rv-msg[data-id="m1.1"]', { timeout: 8000 });
  assert.equal(await page.locator("#pane-me").isHidden(), true, "跳走后面板收起");
  assert.equal(await page.locator('button.nav-tool[data-nav="me"]').getAttribute("aria-pressed"), "false");

  // 7. 再点一次导航 = 开; 再点 = 关
  await page.locator('button.nav-tool[data-nav="me"]').click();
  await page.waitForSelector("#me-in .me-sec", { timeout: 8000 });
  await page.locator('button.nav-tool[data-nav="me"]').click();
  await page.waitForSelector("#pane-me", { state: "hidden", timeout: 4000 });

  // 8. 窄屏: 开 #me 直达, 不溢出
  const m = await browser.newPage({ viewport: { width: 390, height: 844 } });
  m.on("pageerror", (e) => errs.push(String(e)));
  await m.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=#me", { waitUntil: "load" });
  await m.waitForSelector("#me-in .me-sec", { timeout: 8000 });
  const ovm = await m.evaluate(() => { const e = document.querySelector("#me-in"); return Math.max(e.scrollWidth - e.clientWidth, document.documentElement.scrollWidth - innerWidth); });
  assert.ok(ovm <= 1, "窄屏不横向溢出: " + ovm);
  if (process.env.ME_SHOT_MOBILE) await m.screenshot({ path: process.env.ME_SHOT_MOBILE });

  // 9. 没有画像目录: 空态说明怎么开
  const e = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  e.on("pageerror", (x) => errs.push(String(x)));
  await e.goto(baseEmpty + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=#me", { waitUntil: "load" });
  await e.waitForSelector("#me-in .bd-none", { timeout: 8000 });
  assert.match(await e.locator("#me-in").innerText(), /还没有你的 me 画像[\s\S]*me-shadow\.js install/);
  assert.deepEqual(errs, [], "页面没有脚本错误");
  console.log("me-panel-dom: ok");
} finally {
  await browser.close();
  server.close(); empty.close();
}
