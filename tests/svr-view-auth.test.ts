// svr 的读路由登录人: 把浏览器的 Cookie 经控制 socket 转给 daemon 的 GET /web/who; 问不到 = 没有登录人; 肯定的回答短暂缓存。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { createSvrAuthn, WHO_TTL_MS } from "../src/svr/view-auth.js";

const dir = mkdtempSync(join(tmpdir(), "svr-auth-"));
const sock = join(dir, "d.sock");
let hits = 0, mode: "ok" | "junk" | "500" = "ok";
const seen: string[] = [];
const server = createServer((req, res) => {
  hits++;
  seen.push(`${req.method} ${req.url} cookie=${req.headers.cookie ?? ""}`);
  if (mode === "500") { res.statusCode = 500; res.end("boom"); return; }
  if (mode === "junk") { res.end("<html>"); return; }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(/sess=good/.test(String(req.headers.cookie)) ? { ok: true, who: { human: "U1", transport: "wecom" } } : { ok: false }));
});
await new Promise<void>((r) => server.listen(sock, r));
const req = (cookie?: string) => ({ headers: cookie ? { cookie } : {}, socket: { remoteAddress: "10.0.0.9" } }) as unknown as IncomingMessage;
let t = 1_000_000;
const authn = createSvrAuthn(sock, () => t);

assert.equal(await authn(req()), undefined, "没有 Cookie 不用问 daemon");
assert.equal(hits, 0);
assert.equal(await authn(req("sess=bad")), undefined, "daemon 否认 = 没有登录人");
assert.deepEqual(await authn(req("sess=good")), { who: { kind: "human", id: "U1" } });
assert.match(seen.at(-1)!, /^GET \/web\/who cookie=sess=good$/, "Cookie 原样转给 daemon");
const before = hits;
assert.ok(await authn(req("sess=good")), "TTL 内走缓存");
assert.equal(hits, before);
t += WHO_TTL_MS + 1;
assert.ok(await authn(req("sess=good")));
assert.equal(hits, before + 1, "过期重问 (作废 / 登出几秒内生效)");
const n = hits;
await authn(req("sess=bad")); await authn(req("sess=bad"));
assert.equal(hits, n + 2, "否认不缓存");
// 坏回答 / 5xx / daemon 不在 = 一律没有登录人, 不抛
t += WHO_TTL_MS + 1;
mode = "junk";
assert.equal(await authn(req("sess=good")), undefined);
mode = "500";
assert.equal(await authn(req("sess=good")), undefined);
await new Promise<void>((r) => server.close(() => r()));
assert.equal(await createSvrAuthn(join(dir, "nope.sock"))(req("sess=good")), undefined, "socket 不通 = 没有登录人");
rmSync(dir, { recursive: true, force: true });
console.log("svr-view-auth ok");
