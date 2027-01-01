// DOM 验收 (手动跑, 不进 CI): 成员「全部聊天记录」视图里, 过程与消息解耦 —— 气泡上不挂任何过程入口,
// 当前 member 的工具调用按消息切段、一段一块 (.rv-wproc) 按时刻插在消息之间 (点开只取这一段: /api/steps from / to);
// 没有 final reply 特殊块 (收尾那句是普通 say); 4s 轮询重画后展开态不丢; 进行中的那段带「进行中」并默认摊开, 人手动收起后不再强开。
// 跑法: node --import tsx tests/steps-fold-dom.dom.mjs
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
if (!chromium) { console.log("steps-fold-dom: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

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
applyOp(room, sayMsg("e1.1", 1, m1at, "第一轮回复", "say"));
applyOp(room, sayMsg("e2.1", 2, m2at, "第二轮回复", "say"));
applyOp(room, sayMsg("e3.1", 3, m3at, "进行中的一句", "say", "progress"));
// 第四轮 (已收口) 说了两句: 过程按消息切段 —— 每句只挂它之前那段, 最后一句之后的收尾挂在气泡下方。
const t4 = "t-seg", S1 = "0000000a.4", S2 = "0000000a.5";
applyOp(room, sayMsg(S1, 4, now - 300, "先报个进展", "say", "progress"));
applyOp(room, sayMsg(S2, 5, now - 200, "做完了", "reply", "done"));
const toolResult = (id, body, ts) => ({ t: "tool_result", toolUseId: id, body, ts });
turns.push(
  { kind: "turn", id: t1, createdAt: now - 6500, updatedAt: now - 5500, closed: true, target: role, sessionId: "s-1", userQuery: "q1",
    items: [toolUse("u1", "Bash", { command: "git status" }, now - 6400), toolUse("u1b", "Edit", { file_path: "/w/src/a.ts" }, now - 6300), { t: "text", body: "第一轮收尾 final reply 文本", ts: now - 5600, final: true }] },
  { kind: "turn", id: t2, createdAt: now - 3500, updatedAt: now - 2500, closed: true, target: role, sessionId: "s-1", userQuery: "q2",
    items: [toolUse("u2", "Bash", { command: "ls" }, now - 3400), { t: "text", body: "第二轮回复", ts: now - 2600, final: true }] },
  { kind: "turn", id: t3, createdAt: now - 1000, updatedAt: now - 400, closed: false, target: role, sessionId: "s-1", userQuery: "q3",
    items: [toolUse("u3", "Read", { file_path: "/w/src/b.ts" }, now - 900), toolUse("u3c", "Bash", { command: "npm test" }, now - 450)] },
  { kind: "turn", id: t4, createdAt: now - 350, updatedAt: now - 150, closed: true, target: role, sessionId: "s-1", userQuery: "q4",
    items: [toolUse("s1", "Read", { file_path: "/w/src/d.ts" }, now - 340), toolResult("s1", "x", now - 339),
      toolUse("s2", "mcp__corps__chat_say", { text: "先报个进展" }, now - 310), toolResult("s2", JSON.stringify({ ok: true, room: G, id: S1 }), now - 300),
      toolUse("s3", "Edit", { file_path: "/w/src/d.ts" }, now - 290), toolResult("s3", "ok", now - 289),
      toolUse("s4", "Bash", { command: "npm test" }, now - 280), toolResult("s4", "ok", now - 270),
      toolUse("s5", "mcp__corps__chat_reply", { text: "做完了", status: "done" }, now - 210), toolResult("s5", JSON.stringify({ ok: true, room: G, id: S2 }), now - 200),
      toolUse("s6", "Bash", { command: "./cli/corps.sh reload" }, now - 190), toolResult("s6", "ok", now - 180),
      { t: "text", body: "已交代 收尾那句", ts: now - 170, final: true }] },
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

const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(role) + "&room=", { waitUntil: "load" });
  await page.waitForSelector('.rv-msg[data-id="' + S2 + '"]', { timeout: 8000 });
  await page.waitForSelector(".rv-wproc", { timeout: 8000 });
  // 流的顺序: 块 / 消息按时刻穿插 (块 = 上一条消息之后、下一条之前的那段)。
  const layout = await page.evaluate(() => {
    const kids = [...document.querySelectorAll(".rv-msg[data-id], .rv-wproc")];
    return {
      seq: kids.map((e) => e.classList.contains("rv-wproc") ? "P:" + e.querySelector(".rv-tpb-dg").textContent.split(" · ").slice(0, -1).join(" · ") : "M:" + e.getAttribute("data-id")),
      chipsInMsgs: document.querySelectorAll(".rv-msg .rv-dg, .rv-msg .rv-open").length,
      blocksInMsgs: document.querySelectorAll(".rv-msg .rv-tproc, .rv-msg .rv-inproc").length,
      finals: document.querySelectorAll(".k-final").length,
    };
  });
  assert.equal(layout.chipsInMsgs, 0, "气泡上不再挂过程入口: " + JSON.stringify(layout));
  assert.equal(layout.blocksInMsgs, 0, "过程块不在任何一颗气泡里: " + JSON.stringify(layout));
  const at = (x) => layout.seq.indexOf(x);
  assert.ok(/^P:1 步 · 读 1/.test(layout.seq[at("M:" + S1) - 1] || ""), "第四轮第一段 (Read) 紧挨在第一句之前: " + JSON.stringify(layout.seq));
  assert.match(layout.seq[at("M:" + S1) + 1] || "", /^P:2 步 · 改 1 \(d\.ts\) · 跑 1/, "两句之间的那段 (Edit / Bash, 不含发话调用) 独立成块: " + JSON.stringify(layout.seq));
  assert.equal(layout.seq[at("M:" + S1) + 2], "M:" + S2);
  assert.match(layout.seq[at("M:" + S2) + 1] || "", /^P:1 步 · 跑 1/, "最后一句之后的收尾自成一块: " + JSON.stringify(layout.seq));
  const blkKey = (k) => page.evaluate(([a2, k]) => { const bs = [...document.querySelectorAll(".rv-msg[data-id], .rv-wproc")]; const i = bs.findIndex((e) => e.getAttribute("data-id") === a2); return bs[i + k] && bs[i + k].getAttribute("data-ip"); }, [S2, k]);
  const midKey = await blkKey(-1), tailKey = await blkKey(1);
  const openBlk = async (key) => {
    await page.click('.rv-wproc[data-ip="' + key + '"] .rv-tproc-bar');
    await page.waitForSelector('.rv-wproc[data-ip="' + key + '"] .rv-inproc .px-step, .rv-wproc[data-ip="' + key + '"] .rv-inproc .px-say', { timeout: 5000 });
    return page.evaluate((key) => [...document.querySelectorAll('.rv-wproc[data-ip="' + key + '"] .rv-inproc .px-step .px-nm, .rv-wproc[data-ip="' + key + '"] .rv-inproc .px-say')].map((e) => e.classList.contains("px-say") ? "say:" + e.textContent.trim() : e.textContent), key);
  };
  assert.deepEqual(await openBlk(midKey), ["Edit", "Bash"], "点开中间那块: 只有这一段");
  assert.deepEqual(await openBlk(tailKey), ["Bash", "say:已交代 收尾那句"], "收尾块: 之后的调用 + 收尾那句 (普通 say, 不是 final reply)");
  assert.equal(await page.evaluate(() => document.querySelectorAll(".k-final").length), 0, "没有 final reply 特殊块");

  // 过程块的样子: 触发条无底色无边框; 展开后全宽 (= 消息列内容宽); 触发条的 left 展开前后不变; 展开的清单没有左侧竖线。
  const headKey = await blkKey(-3);
  // CLI 浅米色 token 的实际值 (探针取计算色, 与块 / 面板的背景逐字比)
  const tok = await page.evaluate(() => { const d = document.createElement("div"); document.body.appendChild(d); const v = (x) => { d.style.background = "var(" + x + ")"; return getComputedStyle(d).backgroundColor; }; const r = { hover: v("--cli-hover"), bg: v("--cli-bg") }; d.remove(); return r; });
  assert.ok(tok.hover !== "rgba(0, 0, 0, 0)" && tok.bg !== "rgba(0, 0, 0, 0)" && tok.hover !== tok.bg, "有 --cli-hover / --cli-bg 两档浅米色: " + JSON.stringify(tok));
  const alphaOf = (c) => { const m = /\/\s*([\d.]+)\s*\)$/.exec(c) || /rgba\([^)]*,\s*([\d.]+)\)$/.exec(c); return m ? Number(m[1]) : 1; };
  assert.ok(alphaOf(tok.bg) <= 0.35 && alphaOf(tok.hover) < alphaOf(tok.bg), "浅浅的米色: 展开底透明度 ≤ 0.35 (之前 0.62), hover 更浅: " + JSON.stringify(tok));
  const geo = (k) => page.evaluate((k) => {
    const b = document.querySelector('.rv-wproc[data-ip="' + k + '"]'), bar = b.querySelector(".rv-tproc-bar"), cs = getComputedStyle(bar), col = b.closest(".thread") || b.parentElement, cr = col.getBoundingClientRect(), br = b.getBoundingClientRect(), bcs = getComputedStyle(b);
    const ip = b.querySelector(".rv-inproc"), ics = ip && getComputedStyle(ip);
    const sum = b.querySelector(".rv-inproc > .px-sum");
    return { barLeft: Math.round(bar.getBoundingClientRect().left), barW: Math.round(bar.getBoundingClientRect().width), innerW: Math.round(br.width - parseFloat(bcs.paddingLeft) - parseFloat(bcs.paddingRight)),
      blkL: Math.round(br.left), blkR: Math.round(br.right), colL: Math.round(cr.left + col.clientLeft), colR: Math.round(cr.left + col.clientLeft + col.clientWidth), blkBg: bcs.backgroundColor, padL: parseFloat(bcs.paddingLeft), radius: bcs.borderTopLeftRadius + "/" + bcs.borderBottomRightRadius, cur: bcs.cursor, ipCur: ip ? getComputedStyle(ip).cursor : null,
      sumShown: !!(sum && sum.getClientRects().length), bg: cs.backgroundColor, bw: cs.borderTopWidth + "/" + cs.borderLeftWidth, ipBar: ics ? ics.borderLeftWidth : null };
  }, k);
  const g0 = await geo(headKey);
  assert.ok(/rgba\(0, 0, 0, 0\)|transparent/.test(g0.bg) && g0.bw === "0px/0px", "触发条无底色无边框: " + JSON.stringify(g0));
  assert.equal(g0.blkBg, "rgba(0, 0, 0, 0)", "收起且没 hover: 块无底色");
  assert.ok(g0.blkL === g0.colL && g0.blkR === g0.colR, "块左右拉通到消息列边缘 (无空隙): " + JSON.stringify(g0));
  assert.ok(Math.abs(g0.barW - g0.innerW) <= 1, "触发条可点区域 = 整行全宽: " + JSON.stringify(g0));
  await page.hover('.rv-wproc[data-ip="' + headKey + '"] .rv-tproc-bar');
  await page.waitForTimeout(250);
  const gh = await geo(headKey);
  assert.equal(gh.blkBg, tok.hover, "hover: 整行带透明度的浅米色 (--cli-hover): " + JSON.stringify(gh));
  await page.screenshot({ path: join(process.env.WZ_SHOT_DIR || join(homedir(), ".corps", "shots"), "steps-fold-hover.png") });
  await page.click('.rv-wproc[data-ip="' + headKey + '"] .rv-tproc-bar');
  await page.waitForSelector('.rv-wproc[data-ip="' + headKey + '"] .rv-inproc .px-step', { timeout: 5000 });
  await page.mouse.move(5, 5); await page.waitForTimeout(250);
  const g1 = await geo(headKey);
  assert.equal(g1.barLeft, g0.barLeft, "触发条展开前后不左右跳: " + JSON.stringify([g0, g1]));
  assert.equal(g1.blkBg, tok.bg, "展开: 整块浅米色 (--cli-bg): " + JSON.stringify(g1));
  assert.ok(g1.blkL === g1.colL && g1.blkR === g1.colR, "展开后左右仍贴边无空隙: " + JSON.stringify(g1));
  assert.equal(g1.radius, "0px/0px", "展开的米色区域无圆角");
  assert.ok(/^url\(/.test(g1.cur) && /zoom-out$/.test(g1.cur) && g1.cur === g1.ipCur, "左右 padding 处是「收起」光标 (自绘 svg, 退回 zoom-out): " + g1.cur.slice(0, 40) + "… / " + String(g1.ipCur).slice(-20));
  assert.equal(await page.evaluate((k) => getComputedStyle(document.querySelector('.rv-wproc[data-ip="' + k + '"] .px-row')).cursor, headKey), "pointer", "步骤行本身仍是手形 (点了展开那一步)");
  // 组合视图里被过滤高亮的块 (.room-hl) 也铺米色、无圆角、两侧贴边; 点 padding 也是收起 (不被当成点高亮块的空白去切过滤)
  const hl = await page.evaluate((k) => { const b = document.querySelector('.rv-wproc[data-ip="' + k + '"]'); b.classList.add("room-hl", "hl-selected"); const cs = getComputedStyle(b), r = b.getBoundingClientRect(), t = b.closest(".thread"), tr = t.getBoundingClientRect(); return { bg: cs.backgroundColor, radius: cs.borderTopLeftRadius, l: Math.round(r.left), r: Math.round(r.right), tl: Math.round(tr.left + t.clientLeft), tr: Math.round(tr.left + t.clientLeft + t.clientWidth) }; }, headKey);
  assert.ok(hl.bg === tok.bg && hl.radius === "0px" && hl.l === hl.tl && hl.r === hl.tr, "room-hl 的展开块同样米色 / 无圆角 / 贴边: " + JSON.stringify(hl));
  const hp = await page.evaluate((k) => { const b = document.querySelector('.rv-wproc[data-ip="' + k + '"]'), r = b.getBoundingClientRect(), row = b.querySelector(".px-row").getBoundingClientRect(); return { x: Math.round(r.left + 4), y: Math.round(row.top + row.height / 2) }; }, headKey);
  await page.mouse.click(hp.x, hp.y);
  await page.waitForFunction((k) => !document.querySelector('.rv-wproc.open[data-ip="' + k + '"]'), headKey, { timeout: 3000 });
  await page.evaluate((k) => document.querySelector('.rv-wproc[data-ip="' + k + '"]').classList.remove("room-hl", "hl-selected"), headKey);
  await page.click('.rv-wproc[data-ip="' + headKey + '"] .rv-tproc-bar');
  await page.waitForSelector('.rv-wproc[data-ip="' + headKey + '"] .rv-inproc .px-step', { timeout: 5000 });
  assert.equal(g1.ipBar, "0px", "展开的清单没有左侧竖线: " + JSON.stringify(g1));
  assert.equal(g1.sumShown, false, "展开后不再重复「N 步 / N 段话」标题: " + JSON.stringify(g1));
  // 点左右 padding (块自己的内边距 / 清单两侧留白) = 收起 (点步骤行本身仍是展开那一步)
  const gut = await page.evaluate((k) => { const b = document.querySelector('.rv-wproc[data-ip="' + k + '"]'), ip = b.querySelector(".rv-inproc"), row = ip.querySelector(".px-row").getBoundingClientRect(), r = ip.getBoundingClientRect(), br = b.getBoundingClientRect(); return { padX: Math.round(br.left + 4), ipRx: Math.round(r.right - 3), y: Math.round(row.top + row.height / 2), rowL: Math.round(row.left), rowR: Math.round(row.right) }; }, headKey);
  assert.ok(gut.padX < gut.rowL && gut.ipRx > gut.rowR, "清单两侧有空白: " + JSON.stringify(gut));
  await page.mouse.click(gut.padX, gut.y);
  await page.waitForFunction((k) => !document.querySelector('.rv-wproc.open[data-ip="' + k + '"]'), headKey, { timeout: 3000 });
  await page.click('.rv-wproc[data-ip="' + headKey + '"] .rv-tproc-bar');
  await page.waitForSelector('.rv-wproc[data-ip="' + headKey + '"] .rv-inproc .px-step', { timeout: 5000 });
  await page.mouse.click(gut.ipRx, gut.y);
  await page.waitForFunction((k) => !document.querySelector('.rv-wproc.open[data-ip="' + k + '"]'), headKey, { timeout: 3000 });

  // 当前 member 的气泡 = 它的一次工具调用: 右下角有工具标记, 点开 = 这次调用 (chat_say / chat_reply) 的原文 (Input / Output 直接摊开)。
  const tc = await page.evaluate(([s1, s2]) => [s1, s2].map((id) => { const b = document.querySelector('.rv-msg[data-id="' + id + '"] .rv-bub .rv-tcall'); if (!b) return null; const r = b.getBoundingClientRect(), q = b.closest(".rv-bub").getBoundingClientRect(); return { dr: Math.round(q.right - r.right), db: Math.round(q.bottom - r.bottom), bw: getComputedStyle(b).borderTopWidth }; }), [S1, S2]);
  assert.ok(tc[0] && tc[1] && tc.every((x) => x.dr > 0 && x.dr <= 12 && x.db > 0 && x.db <= 12 && x.bw === "0px"), "两颗气泡内右下角都有工具标记 (无边框): " + JSON.stringify(tc));
  await page.click('.rv-msg[data-id="' + S2 + '"] .rv-tcall');
  await page.waitForSelector('.rv-msg[data-id="' + S2 + '"] .rv-inproc.rv-rc .px-step.open .px-body .tb', { timeout: 6000 });
  const rc = await page.evaluate((s2) => { const h = document.querySelector('.rv-msg[data-id="' + s2 + '"] .rv-inproc.rv-rc'); return { bg: getComputedStyle(h).backgroundColor, icon: !!h.closest(".rv-msg").querySelector(".rv-tcall svg.ic-term") }; }, S2);
  assert.equal(rc.bg, tok.bg, "原始调用面板与展开的过程块同一浅米色: " + JSON.stringify(rc));
  assert.ok(rc.icon, "标记换成终端提示符 icon (svg.ic-term)");
  const raw = await page.evaluate((s2) => { const h = document.querySelector('.rv-msg[data-id="' + s2 + '"] .rv-inproc.rv-rc'); return { names: [...h.querySelectorAll(".px-step .px-nm")].map((e) => e.textContent), body: h.querySelector(".px-body").textContent, on: h.closest(".rv-msg").querySelector(".rv-tcall").classList.contains("on") }; }, S2);
  assert.equal(raw.names.length, 1, "只有写下这颗气泡的那一次调用: " + JSON.stringify(raw));
  assert.match(raw.names[0], /chat_reply/, "是 chat_reply: " + JSON.stringify(raw));
  assert.ok(/做完了/.test(raw.body) && raw.on, "摊开的是原始入参 (text) / 回包, 标记亮起: " + JSON.stringify(raw).slice(0, 300));
  await page.click('.rv-msg[data-id="' + S2 + '"] .rv-tcall');
  await page.waitForFunction((s2) => !document.querySelector('.rv-msg[data-id="' + s2 + '"] .rv-inproc'), S2, { timeout: 5000 });
  await page.click('.rv-wproc[data-ip="' + tailKey + '"] .rv-tproc-bar');
  await page.waitForFunction((k) => !document.querySelector('.rv-wproc[data-ip="' + k + '"] .rv-inproc'), tailKey, { timeout: 5000 });

  // 进行中的轮 (t3): 它那段带「进行中」并默认摊开。
  const liveBlk = await page.evaluate(() => { const b = document.querySelector(".rv-wproc.live"); return b ? { key: b.getAttribute("data-ip"), open: b.classList.contains("open"), steps: b.querySelectorAll(".rv-inproc .px-step").length, tag: (b.querySelector(".rv-tpb-live") || {}).textContent || "" } : null; });
  assert.ok(liveBlk && liveBlk.tag === "进行中", "进行中的那段有标: " + JSON.stringify(liveBlk));
  await page.waitForFunction((k) => document.querySelectorAll('.rv-wproc[data-ip="' + k + '"] .rv-inproc .px-step').length >= 1, liveBlk.key, { timeout: 6000 });

  // 4s 轮询重画后展开态回填: 改一轮的 updatedAt 造 sig 变化。
  turns[1] = { ...turns[1], updatedAt: Date.now(), items: [...turns[1].items, toolUse("u2b", "Read", { file_path: "/w/src/c.ts" }, Date.now())] };
  records = [records[0], ...turns];
  await page.waitForTimeout(5000);
  assert.ok(await page.evaluate((k) => !!document.querySelector('.rv-wproc.open[data-ip="' + k + '"] .rv-inproc .px-step'), midKey), "4s 重画后展开的块仍开着");

  // 进行中的那段: 手动收起后再重画不再强开。
  await page.click('.rv-wproc[data-ip="' + liveBlk.key + '"] .rv-tproc-bar');
  await page.waitForFunction((k) => !document.querySelector('.rv-wproc[data-ip="' + k + '"] .rv-inproc'), liveBlk.key, { timeout: 5000 });
  turns[2] = { ...turns[2], updatedAt: Date.now(), items: [...turns[2].items, toolUse("u3b", "Bash", { command: "echo hi" }, now - 420)] };
  records = [records[0], ...turns];
  await page.waitForTimeout(5000);
  assert.ok(await page.evaluate(() => !document.querySelector(".rv-wproc.live .rv-inproc")), "人手动收起的进行中段不再强开: " + liveBlk.key + " → " + JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".rv-wproc")].map((b) => b.getAttribute("data-ip") + (b.classList.contains("open") ? "+open" : "")))));

  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  const dir = process.env.WZ_SHOT_DIR || join(homedir(), ".corps", "shots");
  mkdirSync(dir, { recursive: true });
  const shot = join(dir, "steps-fold-dom-" + Date.now() + ".png");
  await page.click('.rv-msg[data-id="' + S2 + '"] .rv-tcall');   // 截图里带上气泡的原始调用
  await page.waitForSelector('.rv-msg[data-id="' + S2 + '"] .rv-inproc.rv-rc .px-body .tb', { timeout: 6000 });
  await page.evaluate((s2) => document.querySelector('.rv-msg[data-id="' + s2 + '"]').scrollIntoView({ block: "center" }), S2);
  await page.screenshot({ path: shot });
  console.log("steps-fold-dom: OK → " + shot);
} finally {
  await browser.close();
  server.close();
}
