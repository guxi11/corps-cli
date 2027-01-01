// DOM 验收 (手动跑, 不进 CI): 本轮提交 diff —— 交代卡的 commit chip 点一下 = 开 diff 弹层 (按文件折叠, +/- 上色), chip 尾的小按钮仍是复制;
// 过程块摘要里有 commit 时触发条上多一枚「diff」, 点它开弹层、不展开过程块; Esc 关。数据来自临时 git 仓库 (/api/diff 以 git 为准)。
// 跑法: node --import tsx tests/commit-diff.dom.mjs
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

// 临时仓库: 两个提交 (第二个改了两个文件)
const repo = mkdtempSync(join(tmpdir(), "corps-diff-dom-"));
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
git("init", "-q");
writeFileSync(join(repo, "a.txt"), "one\ntwo\n"); git("add", "."); git("commit", "-qm", "first");
writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\n"); writeFileSync(join(repo, "b.md"), "hi\n"); git("add", "."); git("commit", "-qm", "second: 改 a 加 b");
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

  // 1. 点 chip 的 sha = 开 diff 弹层
  await page.click(chip + " .dv-open");
  await page.waitForSelector(".dv-modal .dv-file", { timeout: 8000 });
  const v = await page.evaluate(() => {
    const m = document.querySelector(".dv-modal");
    const files = [...m.querySelectorAll(".dv-file")].map((d) => ({ path: d.querySelector(".dv-fp").textContent, st: d.querySelector(".dv-st").textContent, n: d.querySelector(".dv-fn").textContent, open: d.open }));
    const add = m.querySelector(".dv-l.add"), del = m.querySelector(".dv-l.del");
    return { subj: m.querySelector(".dv-subj").textContent, files, adds: m.querySelectorAll(".dv-l.add").length, dels: m.querySelectorAll(".dv-l.del").length,
      addBg: add && getComputedStyle(add).backgroundColor, delBg: del && getComputedStyle(del).backgroundColor, ctxBg: getComputedStyle(m.querySelector(".dv-l.ctx")).backgroundColor };
  });
  assert.equal(v.subj, "second: 改 a 加 b");
  assert.deepEqual(v.files, [{ path: "a.txt", st: "M", n: "+2−1", open: true }, { path: "b.md", st: "A", n: "+1", open: true }], "按文件一块, 带状态与 +/- 计数: " + JSON.stringify(v));
  assert.deepEqual([v.adds, v.dels], [3, 1]);
  assert.ok(v.addBg !== v.ctxBg && v.delBg !== v.ctxBg && v.addBg !== v.delBg, "+/- 行各自上色 (token): " + JSON.stringify(v));
  if (process.env.WZ_SHOT_DIR) await page.screenshot({ path: join(process.env.WZ_SHOT_DIR, "commit-diff-modal.png") });
  // 文件可折叠
  await page.click(".dv-modal details.dv-file:first-of-type > summary");
  assert.equal(await page.evaluate(() => document.querySelector(".dv-modal .dv-file").open), false, "点文件头 = 收起");
  // Esc 关
  await page.keyboard.press("Escape");
  assert.equal(await page.$(".dv-modal"), null, "Esc 关弹层");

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
  await page.waitForSelector(".dv-modal .dv-file", { timeout: 8000 });
  assert.equal(await page.evaluate((b) => document.querySelector(b).classList.contains("open"), blk), false, "点 diff 不展开过程块");
  await page.click(".dv-modal .dv-x");
  assert.equal(await page.$(".dv-modal"), null, "✕ 关弹层");
  // 过程块本身照常能点开
  await page.click(blk + " .rv-tproc-bar .rv-tpb-dg");
  await page.waitForSelector(blk + ".open", { timeout: 5000 });

  assert.deepEqual(errs, [], "页面无脚本错误: " + errs.join(" / "));
  console.log("commit-diff-dom: OK");
} finally {
  await browser.close();
  server.close();
  rmSync(repo, { recursive: true, force: true });
}
