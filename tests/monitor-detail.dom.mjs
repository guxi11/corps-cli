// monitor 判断 detail 的 DOM 验收: 标题旁 👁、成员表不含 monitor、点开只展示每轮输入+判决 (无普通消息流/工具调用)、再点回对话、无 monitor 的 room 没有 👁。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const loadChromium = () => {
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) { console.log("monitor-detail.dom: 跳过 (需要 WZ_PLAYWRIGHT_DIR)"); process.exit(0); }

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./src/shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const T0 = Date.now() - 60_000;
const A = "w" + "1".padStart(12, "0"), B = "w" + "2".padStart(12, "0"), M = "w" + "9".padStart(12, "0");
const G = "chat:wrG", G2 = "chat:wrG2";
const who = (kind, id) => ({ kind, id });
const mem = (kind, id, name, ord, host = false) => ({ id, kind, name, label: name, via: "founder", ord, since: 1, host });
const M_ON = mem("wizard", M, "mon", 3);
const ROOM_G = {
  id: G, kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群", title: "有 monitor 的群", bound: true,
  host: who("wizard", A), members: [
    { who: who("wizard", A), name: "alice", via: "founder", since: 1, ord: 1, host: true },
    { who: who("wizard", B), name: "bob", via: "invite", since: 2, ord: 2, host: false },
  ], monitor: { who: who("wizard", M), name: "mon" }, openDuties: 0, last: { seq: 1, at: T0 + 1000 },
};
const ROOM_G2 = { ...ROOM_G, id: G2, title: "无 monitor 的群", monitor: undefined };
const MSG_G = { id: "aa000001.1", seq: 1, at: T0 + 1000, room: G, author: who("human", "U1"), authorName: "张三", ord: 3, speak: "human", kind: "say", text: "这句话谁来接", origin: "inbound", wakeTo: [who("wizard", A)] };
const MEMBERS_G = [mem("wizard", A, "alice", 1, true), mem("wizard", B, "bob", 2), mem("human", "U1", "张三", 3)];
const ROUNDS = [
  { id: "h1", at: T0 + 1000, kind: "say", author: who("human", "U1"), authorName: "张三", text: "这句话谁来接", re: "h1", wakeInput: "【有 monitor 的群】#aa000001 群\n[0] z: 之前一句上下文\n[1] z: 这句话谁来接", extraInputs: [{ tool: "room_read", args: "{\"limit\":2}", text: "[0] z: 更早的 room 历史回包" }], verdict: { at: T0 + 1500, to: [who("wizard", B)], toNames: ["bob"], byName: "mon", why: "bob 在管这块" } },
  { id: "h2", at: T0 + 2000, kind: "say", author: who("human", "U1"), authorName: "张三", text: "随口一句", re: "h2", verdict: { at: T0 + 2500, to: [], toNames: [], byName: "mon", why: "不需要任何人回应" } },
  { id: "h3", at: T0 + 3000, kind: "say", author: who("human", "U1"), authorName: "张三", text: "还没判的一句", re: "h3" },
  { id: "t4", at: T0 + 3500, kind: "trigger", author: who("daemon", "corps"), authorName: "corps", text: "重判 h3", sys: "monitor-recheck", re: "h3" },
  // 一次性判决 (oneshot): wakeInput = 喂给模型的 prompt, oneshot = 模型原文 / 结局 / 用时
  { id: "h5", at: T0 + 4000, kind: "say", author: who("human", "U1"), authorName: "张三", text: "README 安装那段过时了", re: "h5", turnId: "perceive:h5",
    wakeInput: "你是 room「有 monitor 的群」的 perceptron (感知器)。\n\n## 候选成员 (只能从这里选)\n- host · .alice: 群管家\n- .bob: 文档维护\n\n## 待判的人话\n[h5] 张三: README 安装那段过时了",
    oneshot: { outcome: "verdict", ms: 7182, model: "sonnet/medium", output: "{\"to\": [\".bob\"], \"reason\": \"文档维护归 bob\"}" },
    verdict: { at: T0 + 4100, to: [who("wizard", B)], toNames: ["bob"], byName: "mon", why: "文档维护归 bob" } },
  { id: "h6", at: T0 + 5000, kind: "say", author: who("human", "U1"), authorName: "张三", text: "部署挂了", re: "h6", turnId: "perceive:h6",
    wakeInput: "你是 room「有 monitor 的群」的 perceptron (感知器)。\n\n## 待判的人话\n[h6] 张三: 部署挂了",
    oneshot: { outcome: "host", ms: 60000, model: "sonnet/medium", why: "一次性判决失败 (Command failed · exit null (timeout))" },
    verdict: { at: T0 + 5100, to: [who("wizard", A)], toNames: ["alice"], byName: "corps", byDaemon: true, why: "perceptron 一次性判决失败 (timeout), 交 host" } },
  // 判过、但没有输入记录 (留档上线前 / 过 24h): 不再说「旧版 daemon」
  { id: "h7", at: T0 + 6000, kind: "say", author: who("human", "U1"), authorName: "张三", text: "早上那句", re: "h7", verdict: { at: T0 + 6100, to: [who("wizard", A)], toNames: ["alice"], byName: "mon" } },
];
const WORLD = {
  ok: true, at: Date.now(), base: G, self: "chat:wrG#guide", rooms: [ROOM_G, ROOM_G2],
  uidTargets: { [A]: "chat:wrG#guide", [B]: "chat:wrG#worker", [M]: "chat:wrG#monitor" },
  nodes: [
    { target: "chat:wrG#guide", kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群G", cwd: "/w/wezard", busy: false, alive: true, lastTs: T0 + 1000, rels: [] },
    { target: "chat:wrG#worker", kind: "wizard", uid: B, name: "bob", label: "bob", base: G, tag: "worker", chat: "群G", cwd: "/w/wezard", busy: false, alive: true, lastTs: T0 + 1000, rels: [] },
    { target: "chat:wrG#monitor", kind: "wizard", uid: M, name: "mon", label: "mon", base: G, tag: "monitor", chat: "群G", cwd: "/w/wezard", busy: false, alive: true, lastTs: T0 + 1000, rels: [] },
    { target: "human:U1", kind: "human", name: "张三", label: "👤", base: "", tag: "", chat: "", busy: false, alive: false, lastTs: T0 + 1000, rels: [] },
  ],
  plans: [], schedules: [], chatNames: { [G]: "有 monitor 的群", [G2]: "无 monitor 的群" }, names: { [A]: "alice", [B]: "bob", [M]: "mon", U1: "张三" }, humanNames: { "human:U1": "张三" }, degraded: false,
};
const ROOM_RESP = (id) => ({
  ok: true, at: Date.now(), room: id === G ? ROOM_G : ROOM_G2, label: id === G ? "有 monitor 的群" : "无 monitor 的群",
  members: MEMBERS_G.map((m) => ({ ...m, lastAt: T0 + 1000 })), duties: [], graph: { after: [], total: 0, nodes: [] },
  verdicts: [{ msg: "h1", at: T0 + 1500, to: [who("wizard", B)], toNames: ["bob"], why: "bob 在管这块" }],
  monitorRounds: id === G ? ROUNDS : [],
  msgs: id === G ? [MSG_G] : [], total: 1, createdAt: T0,
});
const wizardOf = (role) => ({ ok: true, at: Date.now(), role: { id: "chat:wrG#guide", kind: "wizard", name: "alice", label: "alice", description: "职责", cwd: "/w/wezard", model: "m", bornAt: 1, chat: "群G", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 }, uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, stats: null });

const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return send("application/json", JSON.stringify(WORLD));
  if (u.pathname === "/api/room") return send("application/json", JSON.stringify(ROOM_RESP(u.searchParams.get("room") || G)));
  if (u.pathname === "/api/wizard") return send("application/json", JSON.stringify(wizardOf(u.searchParams.get("role") || "")));
  if (u.pathname === "/api/duties") return send("application/json", JSON.stringify({ ok: true, tree: { roots: [], total: 0 }, columns: [], loaded: 0, archived: 0 }));
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const pg = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errs = [];
  pg.on("pageerror", (e) => errs.push(String(e)));
  await pg.addInitScript(() => { try { localStorage.setItem("corps.role.ctxCollapsed", "0"); } catch {} });
  await pg.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await pg.waitForSelector(".rv-ttl", { timeout: 8000 });
  await pg.waitForSelector("#rv-mon", { timeout: 8000 });
  await pg.waitForSelector(".rv-msg", { timeout: 8000 });
  const before = await pg.evaluate(() => ({
    monBtn: !!document.querySelector(".rv-ttl #rv-mon"),
    sub: (document.querySelector(".rv-sub") || {}).textContent || "",
    memberCount: (document.querySelector(".cx-members .cx-sh b") || {}).textContent || "",
    memberNames: [...document.querySelectorAll(".cx-members .gs-mem .nm")].map((e) => e.textContent),
  }));
  assert.equal(before.monBtn, true, "标题旁有 monitor icon");
  assert.ok(/3 人/.test(before.sub), "副行人数 3 (不含 monitor): " + before.sub);
  assert.equal(before.memberCount, "3", "成员表人数 3 (不含 monitor): " + before.memberCount);
  assert.equal(before.memberNames.includes("mon"), false, "成员列表里没有 monitor: " + JSON.stringify(before.memberNames));

  await pg.click("#rv-mon");
  await pg.waitForSelector(".mon-detail", { timeout: 8000 });
  const det = await pg.evaluate(() => ({
    rounds: document.querySelectorAll(".mon-round").length,
    msgs: document.querySelectorAll(".rv-msg").length,
    txt: document.querySelector(".mon-detail").textContent,
    pending: document.querySelectorAll(".mon-round.pending").length,
    special: !!document.querySelector(".mon-head-tag"),
    pressed: document.querySelector("#rv-mon").getAttribute("aria-pressed"),
  }));
  assert.equal(det.rounds, 7, "七轮输入 (6 人话 + 1 触发)");
  assert.equal(det.msgs, 0, "monitor detail 里没有普通聊天消息流");
  assert.equal(det.pending, 2, "未判的人话 + 它的重判触发都标 pending");
  assert.equal(det.special, true, "有特殊视角标记");
  assert.equal(det.pressed, "true");
  assert.ok(det.txt.includes("这句话谁来接") && det.txt.includes("bob") && det.txt.includes("bob 在管这块"), "输入与判给谁 + 理由");
  assert.ok(det.txt.includes("之前一句上下文") && det.txt.includes("实际注入原文"), "完整唤醒注入原文 (含窗口里更早的消息)");
  assert.ok(det.txt.includes("补充读取 · room_read") && det.txt.includes("更早的 room 历史回包"), "额外读取的 room_read 回包");
  assert.ok(det.txt.includes("判不回应") && det.txt.includes("不需要任何人回应"), "空判决 + 为什么不判");
  assert.ok(det.txt.includes("还没判的一句") && det.txt.includes("未判"), "未判轮次");
  assert.ok(det.txt.includes("触发 · monitor-recheck"), "触发轮次");
  assert.ok(!det.txt.includes("Bash") && !det.txt.includes("room_activate"), "不展示工具调用");
  assert.ok(det.txt.includes("一次性判决输入") && det.txt.includes("sonnet/medium") && det.txt.includes("7.2s"), "oneshot 轮: 输入标题 + 模型 + 用时");
  assert.ok(det.txt.includes("候选成员 (只能从这里选)") && det.txt.includes("模型原样回复") && det.txt.includes("文档维护归 bob"), "oneshot 轮: prompt 原文 + 模型原文");
  assert.ok(det.txt.includes("模型没给出可用判决, 已交 host") && det.txt.includes("timeout"), "oneshot 没成: 写明交了 host 与原因");
  assert.ok(det.txt.includes("没找到这一轮的判决输入记录"), "没有输入记录的判决轮: 新文案");
  assert.ok(!det.txt.includes("旧版 daemon"), "不再报「旧版 daemon」");
  if (process.env.WZ_SHOT) {
    // 截图要真样式 (外壳只带布局骨架): 注入 rolepage 的完整样式表。
    const css = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatStyles } from "./src/shared/chat-render.ts"; process.stdout.write(chatStyles().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });
    await pg.addStyleTag({ content: css });
    await pg.waitForTimeout(300);
    await pg.locator('.mon-round[data-round="h5"]').scrollIntoViewIfNeeded();
    await pg.screenshot({ path: process.env.WZ_SHOT, fullPage: false });
  }

  await pg.click("#rv-mon");
  await pg.waitForSelector(".rv-msg", { timeout: 5000 });
  assert.equal(await pg.locator(".mon-detail").count(), 0, "再点回到普通对话");

  await pg.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G2), { waitUntil: "load" });
  await pg.waitForSelector(".rv-ttl", { timeout: 8000 });
  await pg.waitForTimeout(500);
  assert.equal(await pg.locator("#rv-mon").count(), 0, "没有 monitor 的 room 标题旁没有 icon");
  assert.deepEqual(errs, [], "页面无 JS 报错: " + JSON.stringify(errs));
  console.log("monitor-detail.dom ok");
} finally {
  await browser.close();
  server.close();
}
