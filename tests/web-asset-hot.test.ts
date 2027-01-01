// 前端资源热更新验收:
//   1) /chat/assets 清单路由: css/js ETag 与 /chat/app.css、/chat/app.js 响应头一致, no-store;
//   2) 真浏览器: 起真实 shell + 真实 chat.js, CSS 变后 <link> 自动热替换 (不刷新/不丢状态),
//      JS 变后不自动 reload: 新 ETag 稳定 30s 才挂「前端已更新 · 点此刷新」, 期间再变则重新计时, 点了才整页 reload 一次。
//      页面时钟用 page.clock 假时钟推进 (轮询 2s 一拍, 真等 30s 太慢)。运行: npx tsx tests/web-asset-hot.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { demoChannelWorld } from "./fixture-channel-world.mjs";
import { createChatRoutes, chatRouteTable } from "../src/shared/chat-http.js";
import { chatScript, chatStyles, renderChatPage } from "../src/shared/chat-render.js";
import { EMPTY_FACTS } from "../src/shared/world.js";
import type { DetailStore } from "../src/shared/detail-store.js";

const loadChromium = async (): Promise<any> => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(dir + "/noop.cjs")("playwright").chromium; } catch { return undefined; }
};

const routeContract = async (): Promise<void> => {
  const store = { get: () => undefined, list: () => [] } as unknown as DetailStore;
  const routes = createChatRoutes(store, () => EMPTY_FACTS, undefined, undefined, undefined, undefined, undefined, {
    authn: () => ({ who: { kind: "human", id: "t" }, all: true }),
  });
  const table = chatRouteTable(routes);
  const server = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://x");
    const h = table[(req.method || "GET") + " " + u.pathname];
    if (h) { h(req, res, u); return; }
    res.statusCode = 404; res.end("no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const a = await fetch(base + "/chat/assets");
    assert.equal(a.status, 200, "/chat/assets 200");
    assert.match(a.headers.get("cache-control") || "", /no-store/, "清单不缓存");
    const j = await a.json() as { ok: boolean; css: string; js: string };
    assert.equal(j.ok, true);
    const css = await fetch(base + "/chat/app.css");
    const js = await fetch(base + "/chat/app.js");
    assert.equal(j.css, css.headers.get("etag"), "清单 css ETag = app.css ETag");
    assert.equal(j.js, js.headers.get("etag"), "清单 js ETag = app.js ETag");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
};

const browserHot = async (): Promise<void> => {
  const chromium = await loadChromium();
  if (!chromium) {
    console.log("web-asset-hot: 跳过浏览器段 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
    return;
  }
  let cssVer = 1, jsVer = 1;
  let jsHits = 0;
  const cssEtag = (): string => 'W/"hot-css-' + cssVer + '"';
  const jsEtag = (): string => 'W/"hot-js-' + jsVer + '"';
  const cssBody = (): string => chatStyles().body + "\n.hot-probe { color: rgb(" + cssVer + ", 0, 0); }\n";
  const appBody = (): string => chatScript().body;
  const server = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://x");
    const send = (type: string, body: string, headers: Record<string, string> = {}): void => {
      res.statusCode = 200;
      res.setHeader("content-type", type);
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      res.end(body);
    };
    const json = (o: unknown): void => send("application/json", JSON.stringify(o), { "cache-control": "no-store" });
    if (u.pathname === "/role") return send("text/html; charset=utf-8", renderChatPage(), { "cache-control": "no-store" });
    if (u.pathname === "/chat/app.css") return send("text/css; charset=utf-8", cssBody(), { "cache-control": "no-cache", etag: cssEtag() });
    if (u.pathname === "/chat/app.js") { jsHits++; return send("text/javascript; charset=utf-8", appBody(), { "cache-control": "no-cache", etag: jsEtag() }); }
    if (u.pathname === "/chat/vendor.js") return send("text/javascript; charset=utf-8", "");
    if (u.pathname === "/chat/assets") return json({ ok: true, css: cssEtag(), js: jsEtag() });
    const world = demoChannelWorld();
    if (u.pathname === "/api/world") return json(world);
    if (u.pathname === "/api/wizard") {
      const n = world.nodes.find((x: any) => x.target === world.self)!;
      return json({ ok: true, at: world.at, role: { id: n.target, kind: "wizard", name: n.name, label: n.name, description: "演示", cwd: "/demo", model: "m", bornAt: 1, chat: "Demo", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 }, uid: n.uid, ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null });
    }
    res.statusCode = 404; res.end("no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
  try {
    const page = await browser.newPage();
    const errs: string[] = [];
    page.on("pageerror", (e: Error) => errs.push(String(e)));
    await page.clock.install();
    await page.goto(base + "/role?id=demo", { waitUntil: "domcontentloaded" });
    // 推进假时钟一拍轮询 (2s), 再真等一下让 fetch 落地。
    const tick = async (n = 1): Promise<void> => { for (let i = 0; i < n; i++) { await page.clock.runFor(2000); await page.waitForTimeout(150); } };
    const until = async (pred: () => Promise<boolean>, what: string, maxTicks = 10): Promise<void> => {
      for (let i = 0; i < maxTicks; i++) { if (await pred()) return; await tick(); }
      assert.fail("等不到: " + what);
    };
    const barOn = (): Promise<boolean> => page.evaluate(() => !!document.querySelector(".asset-bar.on"));
    await tick();
    await page.evaluate(() => {
      const d = document.createElement("div");
      d.id = "hot-probe"; d.className = "hot-probe"; d.textContent = "x";
      document.body.appendChild(d);
      (window as any).__noReload = 1;
    });
    const color0 = await page.evaluate(() => getComputedStyle(document.getElementById("hot-probe")!).color);
    assert.equal(color0, "rgb(1, 0, 0)", "初始 CSS 生效");
    // 改 CSS 版本 -> 页面轮询发现 ETag 变化, 自动换 <link>, 不刷新页面
    cssVer = 2;
    await until(() => page.evaluate(() => getComputedStyle(document.getElementById("hot-probe")!).color === "rgb(2, 0, 0)"), "CSS 热替换");
    const linkState = await page.evaluate(() => ({
      n: document.querySelectorAll('link[rel="stylesheet"]').length,
      href: (document.querySelector('link[rel="stylesheet"]') as HTMLLinkElement).getAttribute("href") || "",
      marker: (window as any).__noReload,
    }));
    assert.equal(linkState.marker, 1, "CSS 热替换没有整页 reload, 页面状态还在");
    assert.equal(linkState.n, 1, "旧样式表已移除, 只剩新 link");
    assert.ok(linkState.href.includes("chat/app.css?v="), "新 link 带版本 query: " + linkState.href);

    // 改 JS 版本 -> 不自动 reload; 20s 后又变一次 (连续保存), 防抖从第二次起重新计时
    jsVer = 2;
    await tick(10);   // 20s
    assert.equal(await page.evaluate(() => (window as any).__noReload), 1, "JS 变化不自动整页 reload");
    assert.equal(await barOn(), false, "ETag 未稳定 30s, 不挂提示");
    jsVer = 3;
    await tick(12);   // 距 v2 44s, 距 v3 24s
    assert.equal(await barOn(), false, "ETag 又变过, 防抖重新计时");
    await until(barOn, "ETag 稳定 30s 后挂出刷新提示", 6);
    assert.equal(await page.evaluate(() => (window as any).__noReload), 1, "挂提示时仍没刷新");
    // 改回页面载入时那一版 -> 提示收起; 再变 -> 稳定后重新挂出
    jsVer = 1;
    await until(async () => !(await barOn()), "ETag 回到载入版后收起提示", 3);
    jsVer = 2;
    await until(barOn, "再次稳定后挂出", 20);
    const hitsBefore = jsHits;
    const nav = page.waitForEvent("framenavigated", { timeout: 8000 });
    await page.click(".asset-bar");
    await nav;
    await page.waitForLoadState("domcontentloaded");
    await tick(2);
    assert.equal(await page.evaluate(() => (window as any).__noReload), undefined, "点提示后整页 reload");
    assert.equal(await barOn(), false, "reload 后载入的就是新版, 不再挂提示");
    assert.ok(jsHits - hitsBefore <= 1, "只 reload 一次, 不循环拉 app.js (hits=" + (jsHits - hitsBefore) + ")");
    assert.deepEqual(errs, [], "无页面脚本错误: " + JSON.stringify(errs));
  } finally {
    await browser.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
};

routeContract()
  .then(browserHot)
  .then(() => console.log("ok web-asset-hot"))
  .catch((e) => { console.error(e); process.exitCode = 1; });
