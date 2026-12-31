#!/usr/bin/env node
// web 性能基线 / 回归测量: 登录 (本机签码, 缺省 defaultChat) → 首屏 → 列表 → 点 chat item → 新建 chat 搜领主; 记各阶段请求数 / 字节 / 耗时 / long task。
//   node scripts/perf-web.mjs [--runs 3] [--cold] [--role z] [--base http://127.0.0.1:17890] [--json] [--script <chat.js>] [--css <chat.css>] [--trace]
//   --script: 把 /chat/app.js 换成「线上回包里 "// Rolepage SPA" 之前的前导 (chat-render KIT) + 这份 chat.js」, 不上线就能测 worktree 版。
//   --css:    把 /chat/app.css 里的 web/chat.css 段 (从它的首行注释起到结尾) 换成这份, 配 --script 测 worktree 的样式改动。
//   --trace:  每个 /api 请求附发起栈 (chat.js 行号), 找重复请求的源头。
// 测的是**正在跑的**守护进程 (先 build + reload); 与 shot.mjs 一样同时只许一个浏览器 (本机 3.7GB)。票据 / cookie 不落盘、不打印。
import { readFileSync, openSync, closeSync, unlinkSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(join(REPO, "package.json"));
const { chromium } = req("playwright");
const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((s) => { const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true]; }));
const BASE = args.base || "http://127.0.0.1:17890";
const RUNS = Number(args.runs || 3);
const STATE = join(homedir(), ".corps", "state");
const ticket = (() => { const ls = readFileSync(join(STATE, "details.jsonl"), "utf8").split("\n"); for (let i = ls.length - 1; i >= 0; i--) { const l = ls[i]; if (!l.startsWith('{"kind":"turn"')) continue; try { return JSON.parse(l).id; } catch {} } })();
const code = JSON.parse(spawnSync(join(REPO, "cli", "corps.sh"), ["chat", "code", "--json"], { encoding: "utf8" }).stdout).short;
// 与 shot.mjs 共用单实例锁: 两个 chromium 并发会被 earlyoom 点名。
const LOCK = join(homedir(), ".corps", "shots", ".lock");
mkdirSync(dirname(LOCK), { recursive: true });
try { closeSync(openSync(LOCK, "wx")); } catch { console.error("perf-web: 已有截图 / 测量在跑 (~/.corps/shots/.lock), 等它结束"); process.exit(1); }
const dropLock = () => { try { unlinkSync(LOCK); } catch {} };
process.on("exit", dropLock);
const libs = join(homedir(), ".cache", "corps-shot-libs", "root", "usr", "lib", "x86_64-linux-gnu");
const browser = await chromium.launch({ headless: true, env: { ...process.env, LD_LIBRARY_PATH: libs }, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-zygote", "--single-process"] });
const med = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const out = { runs: [] };
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  if (args.script) {
    const mine = readFileSync(String(args.script), "utf8");
    let lead = null;
    await ctx.route(/\/chat\/app\.js(\?|$)/, async (route) => {
      if (lead == null) {
        const live = await (await route.fetch()).text();
        const at = live.indexOf("// Rolepage SPA");
        if (at < 0) throw new Error("perf-web --script: 线上 app.js 里找不到 \"// Rolepage SPA\"");
        lead = live.slice(0, at);
      }
      await route.fulfill({ status: 200, contentType: "application/javascript; charset=utf-8", headers: { "cache-control": "no-store" }, body: lead + mine });
    });
  }
  if (args.css) {
    const mine = readFileSync(String(args.css), "utf8");
    const head = mine.slice(0, mine.indexOf("\n"));
    await ctx.route(/\/chat\/app\.css(\?|$)/, async (route) => {
      const live = await (await route.fetch()).text();
      const at = live.indexOf(head);
      if (at < 0) throw new Error("perf-web --css: 线上 app.css 里找不到 chat.css 的首行");
      await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", headers: { "cache-control": "no-store" }, body: live.slice(0, at) + mine });
    });
  }
  const lr = await ctx.request.post(`${BASE}/api/web/login`, { data: { code }, headers: { "x-corps-web": "1" } });
  if (!lr.ok()) throw new Error("login " + lr.status());
  for (let run = 0; run < RUNS; run++) {
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    if (run === 0 || args.cold) await cdp.send("Network.clearBrowserCache");
    const reqs = new Map();
    const stackOf = (i) => { const out = []; for (let s = i && i.stack; s; s = s.parent) for (const f of s.callFrames) if (/app\.js/.test(f.url)) out.push(`${f.functionName || "?"}:${f.lineNumber + 1}`); return out.slice(0, 6).join(" < "); };
    cdp.on("Network.requestWillBeSent", (e) => reqs.set(e.requestId, { url: e.request.url.replace(/[?&]id=[^&]+/, ""), t0: e.timestamp, ...(args.trace ? { by: stackOf(e.initiator) } : {}) }));
    cdp.on("Network.responseReceived", (e) => { const r = reqs.get(e.requestId); if (r) { r.status = e.response.status; r.ttfb = e.response.timing ? e.response.timing.receiveHeadersEnd : null; } });
    cdp.on("Network.loadingFinished", (e) => { const r = reqs.get(e.requestId); if (r) { r.t1 = e.timestamp; r.bytes = e.encodedDataLength; } });
    const phase = (name) => { const snap = [...reqs.values()].filter((r) => !r.phase); snap.forEach((r) => (r.phase = name)); };
    await page.addInitScript(() => { window.__lt = []; try { new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__lt.push([e.startTime, e.duration]))).observe({ type: "longtask", buffered: true }); } catch {} });
    const t0 = Date.now();
    await page.goto(`${BASE}/role?id=${ticket}&role=${encodeURIComponent(args.role || "z")}`, { waitUntil: "domcontentloaded" });
    const dcl = Date.now() - t0;
    await page.waitForSelector(".ci.top[data-room]", { timeout: 30000 });
    const listAt = Date.now() - t0;
    await page.waitForTimeout(2500);
    phase("first");
    const list = await page.evaluate(() => ({ rows: document.querySelectorAll(".ci").length, dom: document.querySelectorAll("*").length, heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : null, lt: window.__lt.slice(), ls: Object.keys(localStorage).reduce((n, k) => n + k.length + (localStorage.getItem(k) || "").length, 0), nav: (() => { const n = performance.getEntriesByType("navigation")[0]; return n && { ttfb: Math.round(n.responseStart), dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd) }; })() }));
    // 点第 3 个 chat item (跳过已选中的)
    const items = page.locator(".ci.top[data-room]");
    const n = await items.count();
    const pick = items.nth(Math.min(3, n - 1));
    const rid = await pick.getAttribute("data-room");
    const c0 = Date.now();
    await pick.click();
    // 「消息出现」= 点开后的视图落定: 不再压淡 (.switching, 没缓存时点下去同步加上, 新回包画完才摘) 且有消息 / 空态 —— 不拿上一个视图的消息充数。
    await page.waitForFunction(() => { const inner = document.querySelector("#thread-in"); return !!inner && !inner.classList.contains("switching") && !!inner.querySelector("article.rv-msg, .rv-none"); }, null, { timeout: 30000 }).catch(() => {});
    const clickMs = Date.now() - c0;
    await page.waitForTimeout(1500);
    phase("click");
    const msgs = await page.locator("article.rv-msg").count();
    // 新建 chat: 打开领主列表 + 搜索
    let ncOpen = null, ncSearch = null, ncRows = null;
    const nb = page.locator('[data-web="new-chat"]');
    if (await nb.count() && await nb.isVisible()) {
      const s0 = Date.now();
      await nb.click();
      await page.waitForSelector(".wm-stew", { timeout: 30000 }).catch(() => {});
      ncOpen = Date.now() - s0;
      ncRows = await page.locator(".wm-stew").count();
      const fin = page.locator(".wm-modal input, [class*=wm] input[type=search], [class*=wm] input").first();
      const s1 = Date.now();
      await fin.fill("we");
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      ncSearch = Date.now() - s1;
      await page.keyboard.press("Escape");
    }
    await page.waitForTimeout(500);
    phase("newchat");
    const rl = [...reqs.values()].map((r) => ({ phase: r.phase || "tail", url: r.url.replace(BASE, "").slice(0, 120), status: r.status, ms: r.t1 ? Math.round((r.t1 - r.t0) * 1000) : null, bytes: r.bytes || 0, ...(r.by ? { by: r.by } : {}) }));
    out.runs.push({ run, dcl, listAt, clickRoom: rid ? rid.slice(0, 12) : null, clickMs, msgs, ncOpen, ncRows, ncSearch, list, reqs: rl });
    await page.close();
  }
  await ctx.request.post(`${BASE}/api/web/logout`, { data: {}, headers: { "x-corps-web": "1" } }).catch(() => {});
} finally { await browser.close(); }
if (args.json) console.log(JSON.stringify(out));
else for (const r of out.runs) {
  const by = {}; for (const q of r.reqs) { const b = (by[q.phase] ??= { n: 0, kb: 0, maxMs: 0 }); b.n++; b.kb += q.bytes / 1024; b.maxMs = Math.max(b.maxMs, q.ms || 0); }
  const lt = r.list.lt; console.log(`run ${r.run}: dcl ${r.dcl}ms · list ${r.listAt}ms (${r.list.rows} 行, dom ${r.list.dom}) · click ${r.clickMs}ms (${r.msgs} 条) · newchat ${r.ncOpen}ms (${r.ncRows} 位) 搜 ${r.ncSearch}ms · longtask ${lt.length} 个 sum ${Math.round(lt.reduce((a, b) => a + b[1], 0))}ms max ${Math.round(Math.max(0, ...lt.map((x) => x[1])))}ms · localStorage ${Math.round(r.list.ls / 1024)}KB`);
  for (const [k, b] of Object.entries(by)) console.log(`   ${k}: ${b.n} req ${Math.round(b.kb)}KB 最慢 ${b.maxMs}ms`);
  for (const q of r.reqs.filter((q) => (q.ms || 0) > 500)) console.log(`     slow ${q.ms}ms ${Math.round(q.bytes / 1024)}KB ${q.url.slice(0, 90)}`);
  // 各阶段 /api 请求逐条列 (路径 + 关键参数): 验「同一个请求只发一次」。
  for (const q of r.reqs.filter((q) => /\/api\//.test(q.url))) console.log(`     ${q.phase.padEnd(7)} ${String(q.ms ?? "-").padStart(5)}ms ${q.url.replace(/^\/?/, "/").slice(0, 100)}${q.by ? "  ← " + q.by : ""}`);
}
