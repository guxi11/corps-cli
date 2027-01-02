// DOM 验收 (手动跑, 不进 CI): 本轮提交 diff —— 交代卡的 commit chip 点一下 = 开 diff 弹层 (diff2html 画: 文件列表 / 按文件折叠 /
// 字级增删 / hljs 语法高亮 / 逐行 ⇄ 并排且记住选择 / 「换行」「全屏」两个开关也记住; 渲染库第一次开弹层才懒加载), chip 尾的小按钮仍是复制;
// 过程块摘要里有 commit 时触发条上多一枚「diff」, 点它开弹层、不展开过程块; Esc / ✕ 关。数据来自临时 git 仓库 (/api/diff 以 git 为准)。
// 末了在本仓库上量两个真提交的首屏渲染耗时 (2b09ddde: 598 个文件; 517e62c9: 普通提交; 浅克隆里没有就跳过)。
// 跑法: LD_LIBRARY_PATH=… npx tsx tests/commit-diff.dom.mjs  (WZ_SHOT_DIR=<目录> 另存截图, 含并排视图 diff2html-shot.png、换行 + 并排 + 全屏 diff-wrap-full.png)
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) { console.log("commit-diff-dom: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

const { createChatRoutes, chatRouteTable } = await import("../src/shared/chat-http.ts");
const { buildRoomFacts } = await import("../src/shared/room-view.ts");
const { applyOp, DAEMON, emptyRoom } = await import("../src/shared/room.ts");
const { createGitCommitReader } = await import("../src/shared/git-show.ts");

// 临时仓库: 两个提交 (第二个改了两个文件, a.txt 末尾加一条长行给「自动换行」量)
const LONG = "long line " + "lorem ipsum dolor sit amet ".repeat(24) + "x".repeat(260);
const repo = mkdtempSync(join(tmpdir(), "corps-diff-dom-"));
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
git("init", "-q");
writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
writeFileSync(join(repo, "c.ts"), "export const answer = (n: number): number => n + 1;\n"); git("add", "."); git("commit", "-qm", "first");
writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\n" + LONG + "\n"); writeFileSync(join(repo, "b.md"), "hi\n");
writeFileSync(join(repo, "c.ts"), "export const answer = (n: number): number => n * 2; // doubled\n"); git("add", "."); git("commit", "-qm", "second: 改 a 加 b");
const SHA = git("rev-parse", "HEAD"), SHORT = SHA.slice(0, 7);

const A = "w" + "1".padStart(12, "0"), H1 = { kind: "human", id: "U1" };
const G = "chat:wrG", RA = "chat:wrG#alice";
const now = Date.now();
const room = (() => {
  const s = emptyRoom(G);
  applyOp(s, { op: "open", at: now - 10000, room: G, kind: "wecom-group", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9500, room: G, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON });
  applyOp(s, { op: "join", at: now - 9300, room: G, who: H1, ord: 2, via: "founder", by: DAEMON });
  return s;
})();
const msg = (id, seq, at, who, ord, text) => ({ op: "msg", at, room: G, id, seq, author: who, ord, speak: who.kind === "human" ? "human" : "member", kind: "say", text, wake: [] });
const ASK = "0000000c.1", MA = "0000000c.2";
applyOp(room, { ...msg(ASK, 1, now - 8000, H1, 2, "改一下 a"), kind: "ask", to: [{ kind: "wizard", id: A }], wake: [{ kind: "wizard", id: A }] });
applyOp(room, { ...msg(MA, 2, now - 6000, { kind: "wizard", id: A }, 1, "改好了 commit " + SHA.slice(0, 9)), kind: "reply", re: [ASK], status: "done", closes: [ASK + "@wizard:" + A] });
const use = (id, toolName, input, ts) => ({ t: "tool_use", toolUseId: id, toolName, toolInput: input, ts });
const res = (id, body, ts) => ({ t: "tool_result", toolUseId: id, body, ts });
const turns = [
  { kind: "turn", id: "tA", createdAt: now - 7500, updatedAt: now - 5500, closed: true, target: RA, sessionId: "sa", userQuery: "q", cwd: repo,
    items: [use("a1", "Bash", { command: "git commit -am x" }, now - 7400), res("a1", "[main " + SHORT + "] second: 改 a 加 b\n 2 files changed", now - 7390),
      use("a2", "mcp__corps__chat_reply", { re: ASK, status: "done", text: "改好了 commit " + SHA.slice(0, 9) }, now - 6100), res("a2", JSON.stringify({ ok: true, room: G, id: MA }), now - 6000)] },
];
// 本仓库的两个真提交 (量渲染耗时): 正文里提过 sha 就可看, cwd = 本仓库
const HERE = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const BENCH = ["2b09ddde", "517e62c9"].filter((c) => { try { execFileSync("git", ["-C", HERE, "cat-file", "-e", c + "^{commit}"]); return true; } catch { return false; } });
// 挂在 tA 上 (轮要对登录人可见): `cd <本仓库> &&` 让本仓库进 repoDirs, 正文提过 sha 即可看
turns[0].items.push(use("a3", "Bash", { command: "cd " + HERE + " && git log -1" }, now - 5900), res("a3", "bench " + BENCH.join(" "), now - 5890));
const records = [{ kind: "chat", id: "tk", createdAt: now - 9000, target: RA }, ...turns];
const store = { get: (id) => records.find((r) => r.id === id), list: () => records };
const nm = { [A]: "alice", U1: "张一" };
const NAMES = { nameOf: (w) => nm[w.id] || w.id, roomLabel: (r) => r };
const facts = {
  wizards: [{ target: RA, name: "alice", uid: A, description: "", chat: "群G", cwd: repo, model: "m", cli: "claude", busy: false, alive: true, bornAt: now - 9000, lastActivity: now - 100, summary: "" }],
  rooms: buildRoomFacts([room], NAMES), plans: [], schedules: [], chatNames: { [G]: "群G" }, names: nm, humanNames: { "human:U1": "张一" },
};
const rooms = { ids: () => [G], get: () => room };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: H1 }) }, undefined, createGitCommitReader());
const table = chatRouteTable(routes);
const server = createServer((req, r) => {
  const u = new URL(req.url || "/", "http://x");
  const h = table["GET " + u.pathname];
  if (!h) { r.statusCode = 404; r.end("no"); return; }
  h(req, r, u);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=tk&role=" + encodeURIComponent(RA) + "&room=" + encodeURIComponent(G), { waitUntil: "load" });
  const chip = '.rv-msg[data-id="' + MA + '"] .rv-art.commit';
  await page.waitForSelector(chip + " .dv-open", { timeout: 8000 });
  if (process.env.WZ_SHOT_DIR) await page.screenshot({ path: join(process.env.WZ_SHOT_DIR, "commit-diff-chip.png") });

  // 0. 渲染库懒加载: 开弹层之前页面上没有 diff2html
  assert.deepEqual(await page.evaluate(() => [typeof window.Diff2HtmlUI, !!document.querySelector('script[src*="chat/diff.js"]'), !!document.querySelector('link[href*="chat/diff.css"]')]), ["undefined", false, false], "diff2html 不随页面加载");
  const d2hAt = await page.evaluate(() => [document.body.dataset.diffJs, document.body.dataset.diffCss]);
  assert.ok(/^chat\/diff\.js\?v=[0-9a-f]{12}$/.test(d2hAt[0]) && /^chat\/diff\.css\?v=[0-9a-f]{12}$/.test(d2hAt[1]), "壳上给带版本的懒加载 URL: " + d2hAt);

  // 1. 点 chip 的 sha = 开 diff 弹层 (缺省逐行)
  await page.evaluate(() => localStorage.removeItem("corps.diff.format"));
  await page.click(chip + " .dv-open");
  await page.waitForSelector(".dv-modal .d2h-wrapper .d2h-file-wrapper", { timeout: 8000 });
  await page.waitForSelector(".dv-modal .d2h-file-wrapper .hljs-keyword", { timeout: 5000 });
  const v = await page.evaluate(() => {
    const m = document.querySelector(".dv-modal");
    const bg = (sel) => { const e = m.querySelector(sel); return e && getComputedStyle(e).backgroundColor; };
    return { subj: m.querySelector(".dv-subj").textContent, lib: typeof window.Diff2HtmlUI,
      files: [...m.querySelectorAll(".d2h-file-wrapper .d2h-file-name")].map((e) => e.textContent.trim()),
      listed: m.querySelectorAll(".d2h-file-list > li").length,
      lbl: m.querySelectorAll(".d2h-file-diff").length, sbs: m.querySelectorAll(".d2h-files-diff").length,
      hljs: m.querySelectorAll('.d2h-file-wrapper[data-lang="ts"] .d2h-code-line-ctn [class^="hljs-"]').length,
      words: m.querySelectorAll(".d2h-code-line-ctn ins, .d2h-code-line-ctn del").length,
      ins: bg(".d2h-ins"), del: bg(".d2h-del"), ctx: bg(".d2h-cntx"),
      on: m.querySelector(".dv-fm.on").getAttribute("data-dv-fmt") };
  });
  assert.equal(v.subj, "second: 改 a 加 b");
  assert.equal(v.lib, "function", "第一次开弹层才载入 diff2html");
  assert.deepEqual(v.files, ["a.txt", "b.md", "c.ts"], "每个文件一块: " + JSON.stringify(v));
  assert.equal(v.listed, 3, "文件列表三行");
  assert.deepEqual([v.lbl, v.sbs, v.on], [3, 0, "line-by-line"], "缺省逐行");
  assert.ok(v.hljs > 0, "ts 文件有 hljs 高亮的 span");
  assert.ok(v.words > 0, "字级增删 (diffStyle: word)");
  assert.ok(v.ins !== v.ctx && v.del !== v.ctx && v.ins !== v.del, "增 / 删 / 上下文各自上色 (token): " + JSON.stringify(v));
  assert.equal(v.ins, await page.evaluate(() => { const p = document.createElement("i"); p.style.background = "var(--diff-add-bg)"; document.body.appendChild(p); const c = getComputedStyle(p).backgroundColor; p.remove(); return c; }), "增行底 = chat.css 的 --diff-add-bg");
  // 文件可折叠 (diff2html 的「Viewed」)
  await page.click(".dv-modal .d2h-file-wrapper:first-of-type .d2h-file-collapse");
  assert.equal(await page.evaluate(() => document.querySelector(".dv-modal .d2h-file-wrapper .d2h-file-diff").classList.contains("d2h-d-none")), true, "点文件头的 Viewed = 收起");
  // 文件列表的锚点不改地址栏
  const h0 = await page.evaluate(() => location.hash);
  await page.click(".dv-modal .d2h-file-list > li:last-child a");
  assert.equal(await page.evaluate(() => location.hash), h0, "文件列表的链接在弹层里滚, 不改 hash");
  // 切并排: 立即重画, 选择记住
  await page.click('.dv-modal .dv-fm[data-dv-fmt="side-by-side"]');
  await page.waitForSelector(".dv-modal .d2h-files-diff", { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => [document.querySelectorAll(".dv-modal .d2h-files-diff").length, document.querySelectorAll(".dv-modal .d2h-file-side-diff").length, localStorage.getItem("corps.diff.format")]), [3, 6, "side-by-side"], "并排: 每个文件左右两栏, 选择写进 localStorage");
  await page.waitForSelector(".dv-modal .d2h-file-wrapper .hljs-keyword", { timeout: 5000 });
  if (process.env.WZ_SHOT_DIR) await page.screenshot({ path: join(process.env.WZ_SHOT_DIR, "diff2html-shot.png") });
  // Esc 关
  await page.keyboard.press("Escape");
  assert.equal(await page.$(".dv-modal"), null, "Esc 关弹层");
  // 再开: 记住并排
  await page.click(chip + " .dv-open");
  await page.waitForSelector(".dv-modal .d2h-files-diff", { timeout: 8000 });
  assert.equal(await page.evaluate(() => document.querySelector(".dv-modal .dv-fm.on").getAttribute("data-dv-fmt")), "side-by-side", "再开仍是并排");
  assert.equal(await page.evaluate(() => document.querySelectorAll('script[src*="chat/diff.js"]').length), 1, "库只载一次");

  // 1b. 顶栏「换行 / 全屏」两个开关: 各记 localStorage, 再开弹层沿用; 全屏不重画; 关掉恢复原样
  const geo = () => page.evaluate(() => {
    const m = document.querySelector(".dv-modal"), card = m.querySelector(".wm-diff").getBoundingClientRect();
    const ctn = [...m.querySelectorAll(".d2h-code-line-ctn")].find((e) => e.textContent.startsWith("long line "));
    const td = ctn.closest("td"), tr = td.closest("tr");
    const box = td.closest(".d2h-file-side-diff, .d2h-file-diff, .d2h-files-diff");
    // 并排不换行 = 两张表: 左栏与长行同一序号的那行; 换行 = 一张四列的表, 左右同在一行
    const side = td.closest(".d2h-file-side-diff");
    const mate = side ? [...side.parentNode.querySelectorAll(".d2h-file-side-diff")].find((s) => s !== side).querySelectorAll("tbody > tr")[[...tr.parentNode.children].indexOf(tr)] : null;
    const cells = [...tr.children].map((c) => Math.round(c.getBoundingClientRect().height));
    const num = [...tr.querySelectorAll(".d2h-code-linenumber, .d2h-code-side-linenumber")].map((c) => { const r = document.createRange(); r.selectNodeContents(c); const q = [...r.getClientRects()]; return q.length ? Math.max(...q.map((x) => x.bottom)) - Math.min(...q.map((x) => x.top)) : 0; });   // 行号字形的纵向跨度
    return { full: m.classList.contains("dv-full"), wrapped: !!m.querySelector(".d2h-wrap-lines"),
      cardW: card.width, cardH: card.height, vw: innerWidth, vh: innerHeight,
      boxW: box.clientWidth, boxSW: box.scrollWidth, tdW: td.getBoundingClientRect().width, tdH: td.getBoundingClientRect().height,
      lineH: parseFloat(getComputedStyle(ctn).lineHeight), cells, mateH: mate ? Math.round(mate.getBoundingClientRect().height) : null, num,
      pressed: [...m.querySelectorAll(".dv-op")].map((b) => b.getAttribute("data-dv-opt") + "=" + b.getAttribute("aria-pressed")),
      ls: [localStorage.getItem("corps.diff.wrap"), localStorage.getItem("corps.diff.full")] };
  });
  const g0 = await geo();   // 缺省都关: 现在的样子 (并排, 长行横向溢出, 弹层 ≤1100 宽)
  assert.deepEqual([g0.full, g0.wrapped, g0.pressed], [false, false, ["wrap=false", "full=false"]], "两个开关缺省关: " + JSON.stringify(g0));
  assert.ok(g0.boxSW > g0.boxW + 50 && g0.tdH < g0.lineH * 2, "不换行: 长行横向溢出、一行高: " + JSON.stringify(g0));
  assert.ok(g0.cardW <= 1100 && g0.cardW < g0.vw - 100, "不全屏: 原尺寸: " + JSON.stringify(g0));
  // 开换行 (并排): 重画成 wrapLines
  await page.click('.dv-modal .dv-op[data-dv-opt="wrap"]');
  await page.waitForSelector(".dv-modal .d2h-files-diff.d2h-wrap-lines", { timeout: 5000 });
  const g1 = await geo();
  assert.ok(g1.boxSW <= g1.boxW + 1 && g1.tdW <= g1.boxW + 1, "换行 (并排): 长行不超出容器、无横向溢出: " + JSON.stringify(g1));
  assert.ok(g1.tdH > g1.lineH * 3, "换行 (并排): 长行折成多行: " + JSON.stringify(g1));
  assert.ok(g1.cells.length === 4 && g1.cells.every((h) => h === g1.cells[0]), "换行 (并排): 左右对应行 (行号 / 代码四格) 等高: " + JSON.stringify(g1));
  assert.ok(g1.num.length === 2 && g1.num.every((n) => n <= g1.lineH), "行号列不跟着折: " + JSON.stringify(g1));
  assert.deepEqual(g1.ls, ["1", null], "换行写进 corps.diff.wrap");
  // 换行 (逐行) 也生效
  await page.click('.dv-modal .dv-fm[data-dv-fmt="line-by-line"]');
  await page.waitForSelector(".dv-modal .d2h-file-diff.d2h-wrap-lines", { timeout: 5000 });
  const g2 = await geo();
  assert.ok(g2.boxSW <= g2.boxW + 1 && g2.tdW <= g2.boxW + 1 && g2.tdH > g2.lineH * 2, "换行 (逐行): 长行折行、不溢出: " + JSON.stringify(g2));
  assert.ok(g2.num.length === 1 && g2.num[0] > 0 && g2.num[0] <= g2.lineH, "逐行: 行号列不跟着折: " + JSON.stringify(g2));
  await page.click('.dv-modal .dv-fm[data-dv-fmt="side-by-side"]');
  await page.waitForSelector(".dv-modal .d2h-files-diff.d2h-wrap-lines", { timeout: 5000 });
  // 开全屏: 弹层 ≈ 视口, diff 不重画 (同一个节点)
  await page.evaluate(() => { window.__d2h = document.querySelector(".dv-modal .dv-d2h"); });
  await page.click('.dv-modal .dv-op[data-dv-opt="full"]');
  const g3 = await geo();
  assert.ok(g3.full && Math.abs(g3.cardW - g3.vw) <= 24 && Math.abs(g3.cardH - g3.vh) <= 24, "全屏: 弹层宽高 ≈ 视口: " + JSON.stringify(g3));
  assert.equal(await page.evaluate(() => window.__d2h === document.querySelector(".dv-modal .dv-d2h") && window.__d2h.isConnected), true, "全屏只换尺寸, 不重画 diff");
  assert.ok(g3.boxSW <= g3.boxW + 1 && g3.cells.every((h) => h === g3.cells[0]), "全屏后换行照旧: " + JSON.stringify(g3));
  assert.deepEqual(g3.ls, ["1", "1"], "全屏写进 corps.diff.full");
  await page.waitForSelector(".dv-modal .d2h-file-wrapper .hljs-keyword", { timeout: 5000 });
  if (process.env.WZ_SHOT_DIR) await page.screenshot({ path: join(process.env.WZ_SHOT_DIR, "diff-wrap-full.png") });
  // 关掉再开: 两个开关都还开着
  await page.keyboard.press("Escape");
  assert.equal(await page.$(".dv-modal"), null, "全屏时 Esc 照样关");
  await page.click(chip + " .dv-open");
  await page.waitForSelector(".dv-modal .d2h-files-diff.d2h-wrap-lines", { timeout: 8000 });
  const g4 = await geo();
  assert.deepEqual([g4.full, g4.wrapped, g4.pressed], [true, true, ["wrap=true", "full=true"]], "再开沿用换行 + 全屏: " + JSON.stringify(g4));
  // 点遮罩关 (全屏时四周 8px 就是遮罩)
  await page.mouse.click(2, 2);
  assert.equal(await page.$(".dv-modal"), null, "全屏时点遮罩照样关");
  await page.click(chip + " .dv-open");
  await page.waitForSelector(".dv-modal .d2h-files-diff.d2h-wrap-lines", { timeout: 8000 });
  // 两个都关: 恢复原样
  await page.click('.dv-modal .dv-op[data-dv-opt="full"]');
  await page.click('.dv-modal .dv-op[data-dv-opt="wrap"]');
  await page.waitForFunction(() => !document.querySelector(".dv-modal .d2h-wrap-lines") && document.querySelector(".dv-modal .d2h-file-side-diff"), null, { timeout: 5000 });
  const g5 = await geo();
  assert.deepEqual([g5.full, g5.wrapped, g5.pressed, g5.ls], [false, false, ["wrap=false", "full=false"], ["0", "0"]], "关掉两个开关: " + JSON.stringify(g5));
  assert.ok(g5.boxSW > g5.boxW + 50 && g5.tdH < g5.lineH * 2 && Math.abs(g5.cardW - g0.cardW) < 1 && Math.abs(g5.cardH - g0.cardH) < 1, "关掉后恢复原样 (溢出 / 一行高 / 原尺寸): " + JSON.stringify(g5));
  await page.evaluate(() => localStorage.setItem("corps.diff.format", "line-by-line"));
  await page.click(".dv-modal .dv-x");

  // 2. chip 尾的小按钮 = 复制 (不开弹层)
  await page.evaluate(() => { window.__copied = []; try { navigator.clipboard.writeText = (t) => { window.__copied.push(t); return Promise.resolve(); }; } catch (e) { /* 没有 clipboard */ } });
  await page.click(chip + " .dv-cp");
  const cp = await page.evaluate((c) => ({ copied: document.querySelector(c).classList.contains("copied"), modal: !!document.querySelector(".dv-modal") }), chip);
  assert.deepEqual(cp, { copied: true, modal: false }, "复制按钮: chip 闪「已复制」, 不开弹层");

  // 3. 过程块触发条上的「diff」: 开弹层, 不展开过程块
  const blk = '.rv-wproc[data-turn="tA"]';
  await page.waitForSelector(blk + " .rv-tpb-diff", { timeout: 5000 });
  assert.equal(await page.evaluate((b) => document.querySelector(b + " .rv-tpb-diff").getAttribute("data-diff-sha"), blk), SHORT, "摘要里的 commit 就是 diff 入口的 sha");
  await page.click(blk + " .rv-tpb-diff");
  await page.waitForSelector(".dv-modal .d2h-file-wrapper", { timeout: 8000 });
  assert.equal(await page.evaluate((b) => document.querySelector(b).classList.contains("open"), blk), false, "点 diff 不展开过程块");
  await page.click(".dv-modal .dv-x");
  assert.equal(await page.$(".dv-modal"), null, "✕ 关弹层");
  // 过程块本身照常能点开
  await page.click(blk + " .rv-tproc-bar .rv-tpb-dg");
  await page.waitForSelector(blk + ".open", { timeout: 5000 });

  // 4. 真提交的首屏渲染耗时 (画完 + 视口附近文件的高亮, 到下一帧; dvDraw 记在 .dv-d2h[data-ms]), 各开 3 次取中位数
  const times = [];
  for (const c of BENCH) {
    const runs = [];
    for (let k = 0; k < 3; k++) {
      await page.evaluate(([c]) => { const b = document.createElement("span"); b.setAttribute("data-diff-turn", "tA"); b.setAttribute("data-diff-sha", c); document.body.appendChild(b); b.click(); b.remove(); }, [c]);
      await page.waitForSelector(".dv-modal .dv-d2h[data-ms]", { timeout: 20000, state: "attached" });
      const first = await page.evaluate(() => { const h = document.querySelector(".dv-modal .dv-d2h"); return { ms: Number(h.dataset.ms), big: h.dataset.big, first: h.querySelectorAll(".d2h-file-wrapper").length }; });
      await page.waitForSelector(".dv-modal .dv-d2h[data-done]", { timeout: 20000, state: "attached" });
      runs.push({ ...first, files: await page.evaluate(() => document.querySelectorAll(".dv-modal .d2h-file-wrapper").length), listed: await page.evaluate(() => document.querySelectorAll(".dv-modal .d2h-file-list > li").length) });
      await page.keyboard.press("Escape");
    }
    assert.ok(runs.every((r) => r.files > 0 && r.files === r.listed), c + " 分批接完后文件数 = 文件列表行数: " + JSON.stringify(runs));
    const ms = runs.map((r) => r.ms);
    times.push(c + ": " + runs[0].files + " 个文件, 中位 " + [...ms].sort((x, y) => x - y)[1] + "ms [" + ms.join("/") + "]" + (runs[0].big === "1" ? " (大 diff: 关行配对)" : ""));
  }
  if (times.length) console.log("commit-diff-dom: 首屏渲染 " + times.join(" · "));

  assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join(" / "));
  console.log("commit-diff-dom: OK");
} finally {
  await browser.close();
  server.close();
  rmSync(repo, { recursive: true, force: true });
}
