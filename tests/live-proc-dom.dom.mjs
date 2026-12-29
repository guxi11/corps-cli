// DOM 验收 (手动跑, 不进 CI): 成员「全部聊天记录」视图, 执行中的一轮还没写出任何账本行时
// (登录人有可见范围, 该轮不在 view-scope 的 visibleTurnIds 里) 也看得到实时过程块与「正在」指示,
// 并随 4s 轮询更新。起本地 http 服务 = 真实的 chat-http 路由 (createChatRoutes + chatRouteTable) + 真实的 web/chat.js。
// 跑法: node --import tsx tests/live-proc-dom.dom.mjs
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
if (!chromium) { console.log("live-proc-dom: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

const { createChatRoutes, chatRouteTable } = await import("../src/shared/chat-http.ts");
const { buildRoomFacts } = await import("../src/shared/room-view.ts");
const { applyOp, DAEMON, emptyRoom } = await import("../src/shared/room.ts");

const A = "w" + "1".padStart(12, "0"), H1 = { kind: "human", id: "U1" };
const G = "chat:wrG";
const room = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: 1000, room: G, kind: "wecom-group", by: DAEMON });
  applyOp(s, { op: "join", at: 1001, room: G, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON });
  applyOp(s, { op: "join", at: 1002, room: G, who: H1, ord: 2, via: "founder", by: DAEMON });
  return s;
})();
const now = Date.now();
const role = "chat:wrG#alice";
const bashUse = (id, ts) => ({ t: "tool_use", toolUseId: id, toolName: "Bash", toolInput: { command: "git status" }, ts });
const editUse = (id, ts) => ({ t: "tool_use", toolUseId: id, toolName: "Edit", toolInput: { file_path: "/w/src/a.ts" }, ts });
const LONG = "人 z 补充 (原话: 「注意好像改坏了未读红点的位置」): 左栏对话列表改版后未读红点位置错了 (之前在行右侧, 现在被挤到名字后面, 窄屏下还会被截掉) 请排查并修复, 修完截图确认";
const dispatchUse = (id, ts) => ({ t: "tool_use", toolUseId: id, toolName: "delegate", toolInput: { to: "XavierGreen0", text: LONG }, ts });
let updatedAt = now;
let turn = { kind: "turn", id: "t-open", createdAt: now - 5000, updatedAt: ++updatedAt, closed: false, target: role, sessionId: "s-1", userQuery: "q", items: [bashUse("u-bash", now - 4000)] };
let records = [{ kind: "chat", id: "tk", createdAt: now - 9000, target: role }, turn];
const store = { get: (id) => records.find((r) => r.id === id), list: () => records };
const NAMES = { nameOf: (w) => (w.kind === "human" ? "张一" : "alice"), roomLabel: (r) => r };
const facts = {
  wizards: [{ target: role, name: "alice", uid: A, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy: true, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "" }],
  rooms: buildRoomFacts([room], NAMES), plans: [], schedules: [], chatNames: { [G]: "群G" }, names: { [A]: "alice", U1: "张一" }, humanNames: { "human:U1": "张一" },
};
const rooms = { ids: () => [G], get: () => room };
// 有可见范围的登录人 (不是 all): H1 在群 G 里。
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: H1 }) });
const table = chatRouteTable(routes);
let stepPolls = 0;
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const h = table["GET " + u.pathname];
  if (!h) { res.statusCode = 404; res.end("no"); return; }
  if (u.pathname === "/api/steps") {
    stepPolls++;
    // 第 2 拍起这一轮多了一步 Edit (仍是执行中): 轮询应把它带进过程块。
    if (stepPolls >= 2 && turn.items.length === 1) {
      turn = { ...turn, items: [...turn.items, editUse("u-edit", Date.now()), dispatchUse("u-disp", Date.now())], updatedAt: ++updatedAt };
      records = [records[0], turn];
    }
  }
  h(req, res, u);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=", { waitUntil: "load" });
  await page.waitForSelector(".rv-tproc.live .px-step", { timeout: 8000 });
  const first = await page.evaluate(() => ({
    live: !!document.querySelector(".rv-tproc.live"),
    chip: (document.querySelector(".rv-tproc.live .rv-tpb-live") || {}).textContent || "",
    steps: [...document.querySelectorAll(".rv-tproc .px-step")].map((li) => li.querySelector(".px-nm")?.textContent + " " + (li.querySelector(".px-st")?.textContent || "")),
    pending: [...document.querySelectorAll(".rv-inproc .rv-none")].map((e) => e.textContent),
    typing: (document.querySelector(".rv-typing .ty-one") || {}).textContent || "",
  }));
  assert.ok(first.live, "时间轴有 live 过程块");
  assert.equal(first.chip, "进行中");
  assert.ok(first.steps.some((s) => s.startsWith("Bash") && s.includes("进行中")), "实时步骤有 Bash/进行中: " + JSON.stringify(first.steps));
  assert.ok(first.typing.includes("正在: Bash"), "底部「正在」指示: " + first.typing);
  assert.deepEqual(first.pending, [], "没有 pending 提示: " + JSON.stringify(first.pending));

  // 4s 轮询: 第二拍多出一步 Edit, 过程块应更新 (不用刷新页面)。
  await page.waitForFunction(() => [...document.querySelectorAll(".rv-tproc .px-step .px-nm")].some((e) => e.textContent === "Edit"), null, { timeout: 9000 });
  const second = await page.evaluate(() => [...document.querySelectorAll(".rv-tproc .px-step")].map((li) => li.querySelector(".px-nm")?.textContent));
  assert.ok(second.includes("Bash") && second.includes("Edit"), "轮询后步骤更新: " + JSON.stringify(second));

  // 长参数的步骤行 (含「→ 派给 X : …」) 一律单行行内省略, 不折成两行 (全部记录视图 .rv-tproc 也一样)。
  await page.waitForSelector(".rv-tproc .px-step.k-dispatch", { timeout: 9000 });
  const rows = await page.evaluate(() => [...document.querySelectorAll(".rv-tproc .px-step .px-row")].map((r) => {
    const tg = r.querySelector(".px-tg"), cs = tg && getComputedStyle(tg);
    return { h: Math.round(r.getBoundingClientRect().height), ws: cs ? cs.whiteSpace : "", to: cs ? cs.textOverflow : "", clipped: tg ? tg.scrollWidth > tg.clientWidth : false, disp: r.parentElement.classList.contains("k-dispatch") };
  }));
  assert.ok(rows.some((r) => r.disp), "有派活行: " + JSON.stringify(rows));
  assert.ok(rows.every((r) => r.h <= 40), "每步一行 (不折行): " + JSON.stringify(rows));
  assert.ok(rows.filter((r) => r.disp).every((r) => r.ws === "nowrap" && r.to === "ellipsis" && r.clipped), "派活行长参数行内省略: " + JSON.stringify(rows));

  // 点底部「正在」: liveEl 块经 /api/steps?uid= 也拿到同一轮步骤 (不落 pending)。
  await page.click(".rv-typing .ty-one");
  await page.waitForSelector(".rv-live .px-step", { timeout: 5000 });
  const liveSteps = await page.evaluate(() => ({ steps: [...document.querySelectorAll(".rv-live .px-step .px-nm")].map((e) => e.textContent), pending: [...document.querySelectorAll(".rv-live .rv-none")].map((e) => e.textContent) }));
  assert.ok(liveSteps.steps.includes("Bash"), "「正在」块按 uid 拿到步骤: " + JSON.stringify(liveSteps));
  assert.deepEqual(liveSteps.pending, [], "「正在」块没有 pending: " + JSON.stringify(liveSteps.pending));

  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  const dir = join(homedir(), ".corps", "shots");
  mkdirSync(dir, { recursive: true });
  const shot = join(dir, "live-proc-dom-" + Date.now() + ".png");
  await page.screenshot({ path: shot });
  console.log("live-proc-dom: OK → " + shot);
} finally {
  await browser.close();
  server.close();
}
