// DOM 验收 (手动跑, 不进 CI): 图片灯箱 (M-23) —— dvh / 安全区 · 捏合缩放 · 下滑关闭 · 轻点关闭 · 系统返回只关灯箱 · 加载失败出「无法加载」条。
// 灯箱代码段直接从 web/chat.js 切出来跑 (不起整页); 手势用合成 PointerEvent 驱动。
// 跑法: LD_LIBRARY_PATH=$HOME/.cache/corps-shot-libs/root/usr/lib/x86_64-linux-gnu node --import tsx tests/img-lightbox.dom.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) { console.log("img-lightbox: 跳过 (playwright 不在 node_modules)"); process.exit(0); }

const js = readFileSync(new URL("../src/web/chat.js", import.meta.url), "utf8");
const a = js.indexOf("  var IMG_MAX = 6");
const b = js.indexOf("  // error 不冒泡");
assert.ok(a > 0 && b > a, "chat.js 的灯箱段标记找不到了");
const lightbox = js.slice(a, b);
const css = readFileSync(new URL("../src/web/chat.css", import.meta.url), "utf8");

// ── 纯数学: 钳位 / 捏合 ──
const { imgClampG, imgPinchG } = new Function(`${lightbox.slice(0, lightbox.indexOf("  var imgDlg = null"))}; return { imgClampG, imgPinchG };`)();
assert.deepEqual(imgClampG({ s: 1, x: 50, y: 50 }, 400, 800, 400, 300), { s: 1, x: 0, y: 0 }, "未放大: 图不出舞台, 平移锁中心");
const c2 = imgClampG({ s: 3, x: 9999, y: -9999 }, 400, 800, 400, 300);
assert.equal(c2.x, 400, "放大后横向最多平移 (w*s-W)/2");
assert.equal(c2.y, -50, "高度 300*3=900 > 800 → 纵向最多 ±50, -9999 钳到 -50");
const p1 = imgPinchG({ s: 1, x: 0, y: 0 }, 100, { x: 40, y: 0 }, 200, { x: 40, y: 0 });
assert.equal(p1.s, 2); assert.equal(p1.x, -40, "捏合锚点: 中点下的图上点放大后仍在中点下");
assert.equal(imgPinchG({ s: 1, x: 0, y: 0 }, 100, { x: 0, y: 0 }, 5000, { x: 0, y: 0 }).s, 6, "上限 IMG_MAX");
assert.equal(imgPinchG({ s: 1, x: 0, y: 0 }, 100, { x: 0, y: 0 }, 10, { x: 0, y: 0 }).s, 1, "不缩到比适配还小");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200"><rect width="800" height="1200" fill="#7aa"/></svg>`;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>${css}</style></head><body>
<div class="rv-bub"><div class="rv-files"><a class="rv-imgw" id="ok" href="/ok.svg"><img class="rv-img" src="/ok.svg" alt="ok"></a>
<a class="rv-imgw" id="bad" href="/gone.png"><img class="rv-img" src="/gone.png" alt="gone.png"></a></div></div>
<script>
var S = { stack: [] }; var narrow = function () { return window.matchMedia('(max-width: 760px)').matches; };
window.addEventListener('popstate', function () { var e = S.stack.pop(); if (e && e.k === 'img') closeImgViewer(); });
${lightbox}
var BAD_IMG = {};
document.addEventListener('error', function (e) { var t = e.target; if (t.matches && t.matches('img.rv-img')) { var a = t.closest('a.rv-imgw'); BAD_IMG[a.getAttribute('href')] = 1; var s = document.createElement('span'); s.className = 'rv-imgw bad'; s.textContent = t.alt + ' · 无法加载'; a.replaceWith(s); } }, true);
document.getElementById('ok').addEventListener('click', function (e) { e.preventDefault(); openImageViewer(this.getAttribute('href'), 'ok'); });
</script></body></html>`;
const server = createServer((req, res) => {
  if (req.url === "/ok.svg") { res.setHeader("content-type", "image/svg+xml"); res.end(svg); return; }
  if (req.url === "/") { res.setHeader("content-type", "text/html; charset=utf-8"); res.end(html); return; }
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"] });
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.waitForFunction(() => document.querySelector("#ok img").complete && !document.querySelector("#bad"));

  assert.equal(await page.locator("span.rv-imgw.bad").count(), 1, "加载失败的图换成「无法加载」条, 不留 0×0 空框");
  const sz = await page.$eval("#ok img", (i) => [i.offsetWidth, i.offsetHeight]);
  assert.ok(sz[0] >= 56 && sz[1] >= 56, "缩略图至少 56px, 不会塌成 2×2");

  const isOpen = () => page.evaluate(() => !!document.querySelector(".img-dlg")?.open);
  const hist = () => page.evaluate(() => ({ len: history.length, stack: S.stack.length }));
  const open = async () => { await page.click("#ok"); await page.waitForFunction(() => document.querySelector(".img-dlg")?.open && document.querySelector(".img-dlg-img").complete); };
  const ptr = (type, id, x, y) => page.evaluate(([type, id, x, y]) => {
    document.querySelector(".img-dlg-wrap").dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: y, bubbles: true, pointerType: "touch", isPrimary: id === 1 }));
  }, [type, id, x, y]);
  const scale = () => page.$eval(".img-dlg-img", (i) => new DOMMatrix(getComputedStyle(i).transform).a);

  const h0 = await hist();
  await open();
  const geo = await page.$eval(".img-dlg", (d) => ({ h: d.getBoundingClientRect().height, ih: innerHeight }));
  assert.equal(geo.h, geo.ih, "灯箱高度 = 可视视口高 (dvh), 不是 100vh");
  const ib = await page.$eval(".img-dlg-img", (i) => { const r = i.getBoundingClientRect(); return [r.top, r.bottom, innerHeight]; });
  assert.ok(ib[0] >= 24 && ib[1] <= ib[2] - 24, "图四周留白 ≥ 24px (含 safe-area)");
  assert.deepEqual(await hist(), { len: h0.len + 1, stack: h0.stack + 1 }, "窄屏打开占返回栈一格 + 一条历史");

  // 系统返回只关灯箱, 不退页面
  await page.goBack(); await page.waitForFunction(() => !document.querySelector(".img-dlg").open);
  assert.equal(page.url(), base, "系统返回只关灯箱, 页面没被带走");
  assert.equal((await hist()).stack, h0.stack, "栈回到打开前");

  // ✕ 与 Esc 都走同一条路: 关闭 + 历史格退掉
  await open(); await page.click(".img-dlg-x"); await page.waitForFunction(() => !document.querySelector(".img-dlg").open);
  assert.equal((await hist()).stack, h0.stack, "✕ 关闭后栈回原位"); 
  await open(); await page.keyboard.press("Escape"); await page.waitForFunction(() => !document.querySelector(".img-dlg").open);
  assert.equal((await hist()).stack, h0.stack, "Esc 关闭后栈回原位");

  // 轻点关闭
  await open(); await ptr("pointerdown", 1, 200, 400); await ptr("pointerup", 1, 200, 400);
  await page.waitForFunction(() => !document.querySelector(".img-dlg").open);
  assert.equal((await hist()).stack, h0.stack, "轻点关闭后栈回原位");

  // 双指捏合放大 → 轻点回到适配 → 再轻点才关
  await open();
  await ptr("pointerdown", 1, 150, 400); await ptr("pointerdown", 2, 250, 400);
  await ptr("pointermove", 1, 100, 400); await ptr("pointermove", 2, 300, 400);
  await ptr("pointerup", 1, 100, 400); await ptr("pointerup", 2, 300, 400);
  const z = await scale();
  assert.ok(z > 1.5, `捏合后放大 (scale=${z})`);
  assert.ok(await isOpen(), "捏合不关灯箱");
  await ptr("pointerdown", 1, 200, 400); await ptr("pointerup", 1, 200, 400);
  await page.waitForTimeout(300);
  assert.equal(await scale(), 1, "放大态轻点 = 回到适配");
  assert.ok(await isOpen(), "放大态轻点不关");

  // 下滑够远关闭; 不够远弹回
  await ptr("pointerdown", 1, 200, 300); await ptr("pointermove", 1, 200, 340); await ptr("pointermove", 1, 200, 380); await ptr("pointerup", 1, 200, 380);
  await page.waitForTimeout(300);
  assert.ok(await isOpen(), "下滑 80px 不够远 → 弹回, 不关");
  await ptr("pointerdown", 1, 200, 300); await ptr("pointermove", 1, 200, 360); await ptr("pointermove", 1, 200, 480); await ptr("pointerup", 1, 200, 480);
  await page.waitForFunction(() => !document.querySelector(".img-dlg").open);
  assert.equal((await hist()).stack, h0.stack, "下滑关闭后栈回原位");
  console.log("img-lightbox dom ok");
} finally { await browser.close(); server.close(); }
