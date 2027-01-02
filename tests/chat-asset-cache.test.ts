// 静态资源缓存头验收 (npx tsx tests/chat-asset-cache.test.ts):
//   · 壳里 app.css / app.js / vendor.js 链接带 ?v=<版本>; 懒加载的 diff.js / diff.css (diff2html) 的带版本 URL 挂在 body 的 data 属性上;
//   · 带当前版本 (短摘要或完整 etag, 热换 CSS 拼的是后者) = immutable 一年; 无 v / v 过期 = no-cache + ETag/304;
//   · accept-encoding 有 br 时, 压好后回 br (内容与原文一致), 压好前回 gzip; 都有 vary。
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { createChatRoutes, chatRouteTable } from "../src/shared/chat-http.js";
import { assetVersion, chatScript, chatStyles, chatVendor, diffScriptAsset, diffStylesAsset, renderChatPage } from "../src/shared/chat-render.js";
import { EMPTY_FACTS } from "../src/shared/world.js";
import type { DetailStore } from "../src/shared/detail-store.js";

const store = { get: () => undefined, list: () => [] } as unknown as DetailStore;
const table = chatRouteTable(createChatRoutes(store, () => EMPTY_FACTS, undefined, undefined, undefined, undefined, undefined, {
  authn: () => ({ who: { kind: "human", id: "t" }, all: true }),
}));
const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const h = table[(req.method || "GET") + " " + u.pathname];
  if (h) { h(req, res, u); return; }
  res.statusCode = 404; res.end("no");
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;

/** 原生 http 取 (fetch 会自己带 accept-encoding 并解压, 看不到 content-encoding / 原始字节)。 */
const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; h: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
  request({ host: "127.0.0.1", port, path, headers }, (res) => {
    const bufs: Buffer[] = [];
    res.on("data", (b: Buffer) => bufs.push(b));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, h: res.headers, body: Buffer.concat(bufs) }));
  }).on("error", reject).end();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  const html = renderChatPage();
  const cssV = assetVersion(chatStyles()), jsV = assetVersion(chatScript()), vendorV = assetVersion(chatVendor());
  assert.ok(html.includes(`href="chat/app.css?v=${cssV}"`), "壳里 app.css 带 v");
  assert.ok(html.includes(`src="chat/app.js?v=${jsV}"`), "壳里 app.js 带 v");
  assert.ok(html.includes(`src="chat/vendor.js?v=${vendorV}"`), "壳里 vendor.js 带 v");
  assert.match(cssV, /^[0-9a-f]{12}$/);
  const d2hJsV = assetVersion(diffScriptAsset()), d2hCssV = assetVersion(diffStylesAsset());
  assert.ok(html.includes(`data-diff-js="chat/diff.js?v=${d2hJsV}"`) && html.includes(`data-diff-css="chat/diff.css?v=${d2hCssV}"`), "壳上给 diff2html 的带版本 URL");
  assert.ok(!/<script[^>]+chat\/diff\.js|<link[^>]+chat\/diff\.css/.test(html), "diff2html 不随壳加载 (第一次开 diff 才取)");
  assert.ok(diffScriptAsset().body.startsWith("/*! diff2html 3.") && diffStylesAsset().body.startsWith("/*! diff2html 3."), "vendor 文件带许可证头");

  const IMMUTABLE = "public, max-age=31536000, immutable";
  for (const [path, a, v] of [["/chat/app.css", chatStyles(), cssV], ["/chat/app.js", chatScript(), jsV], ["/chat/vendor.js", chatVendor(), vendorV], ["/chat/diff.js", diffScriptAsset(), d2hJsV], ["/chat/diff.css", diffStylesAsset(), d2hCssV]] as const) {
    const pinned = await get(`${path}?v=${v}`);
    assert.equal(pinned.status, 200);
    assert.equal(pinned.h["cache-control"], IMMUTABLE, path + " 带当前 v → immutable");
    assert.equal(pinned.h["etag"], a.etag);
    assert.equal(pinned.h["vary"], "accept-encoding");
    const full = await get(`${path}?v=${encodeURIComponent(a.etag)}`);
    assert.equal(full.h["cache-control"], IMMUTABLE, path + " 带完整 etag (热换 CSS 的写法) → immutable");
    const stale = await get(`${path}?v=deadbeef0000`);
    assert.equal(stale.h["cache-control"], "no-cache", path + " v 过期 → no-cache, 不被钉死");
    const bare = await get(path);
    assert.equal(bare.h["cache-control"], "no-cache", path + " 无 v → no-cache");
    assert.equal(bare.h["etag"], a.etag);
    const nm = await get(path, { "if-none-match": a.etag });
    assert.equal(nm.status, 304, path + " If-None-Match → 304");
    assert.equal(nm.h["cache-control"], "no-cache");
    const nmPinned = await get(`${path}?v=${v}`, { "if-none-match": a.etag });
    assert.equal(nmPinned.status, 304);
    assert.equal(nmPinned.h["cache-control"], IMMUTABLE, "304 也带 immutable (刷新时的条件请求)");
  }

  // 编码: 只收 gzip → gzip; 收 br → 压好前 gzip (后台压), 压好后 br; 内容逐字一致
  const want = chatScript().body;
  const gz = await get("/chat/app.js", { "accept-encoding": "gzip" });
  assert.equal(gz.h["content-encoding"], "gzip");
  assert.equal(gunzipSync(gz.body).toString(), want);
  const first = await get("/chat/app.js", { "accept-encoding": "gzip, br" });
  assert.ok(["gzip", "br"].includes(String(first.h["content-encoding"])), "第一次可能还没压好 → gzip");
  let br = first;
  for (let i = 0; i < 100 && br.h["content-encoding"] !== "br"; i++) { await sleep(100); br = await get("/chat/app.js", { "accept-encoding": "gzip, br" }); }
  assert.equal(br.h["content-encoding"], "br", "压好后回 br");
  assert.equal(brotliDecompressSync(br.body).toString(), want, "br 解出来与原文一致");
  assert.ok(br.body.length < gz.body.length, `br ${br.body.length} < gzip ${gz.body.length}`);
  assert.equal(br.h["vary"], "accept-encoding");
  const plain = await get("/chat/app.js", { "accept-encoding": "identity" });
  assert.equal(plain.h["content-encoding"], undefined);
  assert.equal(plain.body.toString(), want);

  // 壳本身不缓存
  const page = await get("/role", { "accept-encoding": "br, gzip" });
  assert.equal(page.h["cache-control"], "no-store");
  console.log(`chat-asset-cache: ok (app.js raw ${Buffer.byteLength(want)} gzip ${gz.body.length} br ${br.body.length})`);
} finally {
  await new Promise<void>((r) => server.close(() => r()));
}
