// 节点链路 v2 应用层加密 (§8.10 t1): 中枢钥文件 / 指纹、帧 AEAD (篡改 / 重放 / 乱序)、sealed redeem、来源闸 public + insecure (纯),
// 以及 svr 升级口 + 节点客户端的进程内联调 (假 daemon socket + 真 ws): v2 往返、4005 / 4002、重放握手挤不掉在线连接、
// TOFU 钉住后换钥 = hub-key-changed、sealed redeem 经 svr、`corps attach` 指纹不符不发码。
// 运行: npx tsx tests/node-link-crypto.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import pino from "pino";
import WebSocket, { WebSocketServer } from "ws";
import {
  canonicalV2, ephemeral, frameBox, hubFpOf, hubKeyFileOf, hubSessionKeys, loadOrCreateHubKey, nodeSessionKeys, openFrame, openRedeem,
  sealFrame, sealRedeem, splitAttachToken, type FrameBox,
} from "../src/shared/link-crypto.js";
import {
  CLOSE, REJECT, closeErrorCode, generateNodeKey, handshakeHeaders, headerName, isLoopbackUrl, judgeHandshake, linkUrlOf, nodeLinkGate, parseHandshake,
  reconnectAfterClose, rejectResponse, remoteAllowed, type KeyAnswer,
} from "../src/shared/node-link.js";
import { attachReceipt } from "../src/shared/node-attach.js";
import { nodeIdOf } from "../src/shared/node-registry.js";
import { nodeKeyFileOf, readNodeLink, writeNodeLink } from "../src/shared/node-local.js";
import { createNodeLink } from "../src/svr/node-link.js";
import { createNodeLinkClient } from "../src/daemon/node-link-client.js";
import type { Config } from "../src/shared/config.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const HUB = "hubhost:0123abcd";
const log = pino({ level: "silent" });
const nonce = (): string => randomBytes(16).toString("base64url");
const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "link-crypto-")); dirs.push(d); return d; };

// ── 中枢钥文件与指纹 ─────────────────────────────────────────────────────
{
  const sd = tmp();
  const a = loadOrCreateHubKey(sd);
  const b = loadOrCreateHubKey(sd);
  assert.equal(a.pub, b.pub, "已存在就复用");
  assert.equal(statSync(hubKeyFileOf(sd)).mode & 0o777, 0o600);
  assert.match(a.fp, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(a.fp, hubFpOf(a.pub));
  const bad = tmp();
  writeFileSync(hubKeyFileOf(bad), "garbage");
  assert.throws(() => loadOrCreateHubKey(bad), /不是可用的 X25519 私钥/, "坏文件不悄悄换钥");
  assert.ok(isLoopbackUrl("http://127.0.0.1:1") && isLoopbackUrl("http://localhost:1") && isLoopbackUrl("http://[::1]:1") && !isLoopbackUrl("http://10.0.0.1:1"));
  ok("hub-link-key: 0600、复用、坏文件抛; 指纹 22 字符 base64url; loopback URL 判定");
}

// ── 帧 AEAD ───────────────────────────────────────────────────────────
{
  const hub = loadOrCreateHubKey(tmp());
  const nodeEph = ephemeral();
  const hubEph = ephemeral();
  const canonical = canonicalV2({ nodeId: "n0123456789abcdef", hubId: HUB, ts: 1, nonce: "A".repeat(22), kx: nodeEph.pub, hubFp: hub.fp })!;
  assert.equal(canonical.split("\n").length, 9);
  const nk = nodeSessionKeys(nodeEph.privateKey, hub.pub, hubEph.pub, canonical)!;
  const hk = hubSessionKeys(hub.privateKey, hubEph.privateKey, nodeEph.pub, canonical)!;
  assert.ok(nk.n2h.equals(hk.n2h) && nk.h2n.equals(hk.h2n) && !nk.n2h.equals(nk.h2n), "两端派生出同一对、两方向不同");
  const other = loadOrCreateHubKey(tmp());
  assert.ok(!nodeSessionKeys(nodeEph.privateKey, other.pub, hubEph.pub, canonical)!.n2h.equals(hk.n2h), "换了中枢静态钥算不出同一把");
  assert.equal(nodeSessionKeys(nodeEph.privateKey, "A".repeat(43), hubEph.pub, canonical), undefined, "低阶点 / 坏公钥 = undefined");

  const n = frameBox(nk, "node"), h = frameBox(hk, "hub");
  const f1 = n.seal('{"a":1}'), f2 = n.seal('{"a":2}');
  assert.equal(f1.readBigUInt64BE(0), 1n);
  assert.deepEqual(h.open(f1), { ok: true, text: '{"a":1}' });
  assert.equal(h.open(f1).ok, false, "重放 (同计数器再来一次)");
  const h2 = frameBox(hk, "hub");
  assert.equal(h2.open(f2).ok, false, "乱序 (先来 2)");
  const t = Buffer.from(f1); t[t.length - 1]! ^= 1;
  assert.equal(frameBox(hk, "hub").open(t).ok, false, "篡改 tag");
  const c = Buffer.from(f1); c[9]! ^= 1;
  assert.equal(frameBox(hk, "hub").open(c).ok, false, "篡改密文");
  assert.equal(openFrame(hk.n2h, "h2n", 1n, f1).ok, false, "方向标签进 AAD: 换方向拆不开");
  assert.equal(frameBox(hk, "hub").open(Buffer.alloc(10)).ok, false, "过短");
  assert.deepEqual(frameBox(nk, "node").open(sealFrame(hk.h2n, "h2n", 1n, "x")), { ok: true, text: "x" });
  assert.equal(closeErrorCode(CLOSE.badBox), "bad-box");
  assert.ok(reconnectAfterClose(CLOSE.badBox), "4005 退避重连");
  ok("帧: 两端同钥; 重放 / 乱序 / 篡改 / 换方向 / 过短一律拆不开; 4005 = bad-box 且重连");
}

// ── sealed redeem / attach 码 ─────────────────────────────────────────
{
  const hub = loadOrCreateHubKey(tmp());
  const s = sealRedeem(hub.pub, { code: "ABCDE-12345", pubkey: "p", label: "mac" })!;
  assert.ok(!JSON.stringify(s.body).includes("ABCDE"), "码不出现在请求体明文里");
  const o = openRedeem(hub, s.body as unknown as Record<string, unknown>)!;
  assert.deepEqual(o.plain, { code: "ABCDE-12345", pubkey: "p", label: "mac" });
  assert.deepEqual(s.openReply(o.sealReply({ ok: true, nodeId: "n1" })), { ok: true, nodeId: "n1" });
  assert.equal(openRedeem(loadOrCreateHubKey(tmp()), s.body as unknown as Record<string, unknown>), undefined, "别的中枢钥拆不开");
  const evil = loadOrCreateHubKey(tmp());
  const swapped = sealRedeem(evil.pub, { code: "ABCDE-12345", pubkey: "p", label: "mac" })!;
  assert.equal(openRedeem(hub, swapped.body as unknown as Record<string, unknown>), undefined, "中间人换成自己的钥封的, 真中枢拆不开");
  const tampered = { ...s.body, box: s.body.box.slice(0, -2) + (s.body.box.endsWith("A") ? "BB" : "AA") };
  assert.equal(openRedeem(hub, tampered as unknown as Record<string, unknown>), undefined);
  assert.equal(s.openReply(sealRedeem(hub.pub, { code: "x", pubkey: "p", label: "l" })!.body.box), undefined, "回包钥与请求钥不同");
  assert.deepEqual(splitAttachToken(`ABCDE-12345.${hub.fp}`), { code: "ABCDE-12345", fp: hub.fp });
  assert.deepEqual(splitAttachToken("ABCDE-12345"), { code: "ABCDE-12345" });
  assert.deepEqual(splitAttachToken("ABCDE-12345.short"), { code: "ABCDE-12345", fp: null });
  assert.match(attachReceipt({ short: "ABCDE12345", ttlMs: 600_000, hub: "http://h:1", fp: hub.fp }), new RegExp(`corps attach http://h:1 ABCDE-12345\\.${hub.fp}\``));
  ok("sealed redeem: 往返; 别的中枢钥 / 换公钥 / 篡改拆不开; 回包另一把钥; 码 `<短码>.<hubFp>` 拆分与回执");
}

// ── 来源闸 public / insecure ──────────────────────────────────────────
{
  assert.ok(remoteAllowed("203.0.113.9", [], true) && remoteAllowed("127.0.0.1", [], true, true), "public: 任意来源, 含经反代的");
  assert.ok(remoteAllowed("203.0.113.9", ["203.0.113.0/24"], true) && !remoteAllowed("198.51.100.1", ["203.0.113.0/24"], true), "public + allowFrom = 加固");
  assert.ok(remoteAllowed("127.0.0.1", ["203.0.113.0/24"], true), "本机直连不受加固影响");
  assert.ok(!remoteAllowed("127.0.0.1", ["203.0.113.0/24"], true, true) && remoteAllowed("127.0.0.1", ["127.0.0.1"], true, true), "经反代的按 socket 地址 (反代地址) 匹配");
  assert.deepEqual(REJECT.insecure, { http: 426, retry: false });
  const k = generateNodeKey();
  const nodeId = nodeIdOf(k.pubkey);
  const hub = loadOrCreateHubKey(tmp());
  const f = { nodeId, hubId: HUB, ts: 1000, nonce: nonce() };
  const kx = ephemeral().pub;
  const hdr = handshakeHeaders(k.privatePem, f, { kx, hubFp: hub.fp });
  assert.equal(hdr[headerName("version")], "2");
  const p = parseHandshake((n) => hdr[n]);
  assert.ok(p.ok && p.value.version === 2 && p.value.kx === kx);
  const key: KeyAnswer = { ok: true, pubkey: k.pubkey, hubId: HUB, owner: "o", label: "l" };
  const j = judgeHandshake(p.ok ? p.value : (undefined as never), key, 1000, () => false, hub.fp);
  assert.ok(j.ok && j.canonical === canonicalV2({ ...f, kx, hubFp: hub.fp }));
  assert.equal((judgeHandshake(p.ok ? p.value : (undefined as never), key, 1000, () => false, loadOrCreateHubKey(tmp()).fp) as { code: string }).code, "bad-sig", "钉的不是这把中枢钥 = bad-sig");
  assert.equal((judgeHandshake(p.ok ? p.value : (undefined as never), key, 1000, () => false, undefined) as { code: string }).code, "hub-down", "中枢钥读不到 = hub-down");
  ok("public 开 = 任意来源, allowFrom 非空 = 加固 (反代按反代地址); insecure 426 不重连; v2 规范串签 kx + hubFp");
}

// ── 进程内联调 ────────────────────────────────────────────────────────
const listen = (s: Server): Promise<void> => new Promise((r) => s.listen(0, "127.0.0.1", () => r()));
const until = async (what: string, pred: () => boolean, ms = 8_000): Promise<void> => {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`); await new Promise((r) => setTimeout(r, 25)); }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

{
  const root = tmp();
  const sock = join(root, "d.sock");
  const node = generateNodeKey();
  const nodeId = nodeIdOf(node.pubkey);
  const reg = new Map<string, string>([[nodeId, node.pubkey]]);
  const frames: Array<{ nodeId: string; connId: string; type: string }> = [];
  const redeems: Array<Record<string, unknown>> = [];
  const keyAsks: string[] = [];
  const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return c.length ? JSON.parse(Buffer.concat(c).toString()) : {};
  };
  const fakeDaemon = createServer(async (req, res) => {
    const send = (s: number, b: unknown): void => { res.statusCode = s; res.end(JSON.stringify(b)); };
    const u = new URL(req.url!, "http://x");
    if (u.pathname === "/node/key") {
      keyAsks.push(u.searchParams.get("id") ?? "");
      const pk = reg.get(u.searchParams.get("id") ?? "");
      return pk ? send(200, { ok: true, pubkey: pk, hubId: HUB, owner: "wecom:zs", label: "lap" }) : send(404, { ok: false, code: "unknown-node", reason: "未登记" });
    }
    if (u.pathname === "/node/frame") {
      const b = await body(req);
      const f = b.frame as { type: string; seq: number };
      frames.push({ nodeId: String(b.nodeId), connId: String(b.connId), type: f.type });
      if (f.type === "hello") return send(200, { frames: [{ type: "ack", re: f.seq, hubId: HUB, owner: "wecom:zs", seats: [], hubTime: Date.now() }] });
      return send(200, { frames: [{ type: "error", re: f.seq, code: "unknown-type", reason: "?", retry: false }] });
    }
    if (u.pathname === "/node/redeem") {
      const b = await body(req);
      redeems.push(b);
      if (b.code !== "GOODC-0DE00") return send(401, { ok: false, code: "bad-code", reason: "入网码无效或已过期" });
      const id = nodeIdOf(String(b.pubkey));
      reg.set(id, String(b.pubkey));
      return send(200, { ok: true, nodeId: id, hubId: HUB, owner: "wecom:zs", label: String(b.label), fresh: true });
    }
    if (u.pathname === "/node/links") return send(200, { ok: true, revoked: [] });
    send(404, {});
  });
  await new Promise<void>((r) => fakeDaemon.listen(sock, () => r()));

  const hk1 = loadOrCreateHubKey(join(root, "hub1"));
  const hk2 = loadOrCreateHubKey(join(root, "hub2"));
  let curHub = hk1;
  let isPublic = false;
  const bag = new Map<string, unknown>();
  const mk = () => createNodeLink({ log, bag, daemonSock: sock, isPublic: () => isPublic, allowFrom: () => [], daemonToken: () => "tok", hubKey: () => curHub });
  let gen = mk();
  const svr = createServer((req, res) => {
    if (req.url === "/node/redeem" && req.method === "POST") { void gen.redeem(req, res); return; }
    if (req.url === "/node/hubkey" && req.method === "GET") { gen.hubkey(req, res); return; }
    res.statusCode = 404; res.end();
  });
  /** 经过本 svr 的每次握手头 (T3: 截下真节点的头, 清空 nonce 表后重放)。 */
  const seenHeaders: Array<Record<string, string>> = [];
  svr.on("upgrade", (req, s, head) => {
    seenHeaders.push(Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith("x-")).map(([k, v]) => [k, String(v)])));
    gen.upgrade(req, s, head);
  });
  await listen(svr);
  const base = `http://127.0.0.1:${(svr.address() as { port: number }).port}`;
  const clearLimits = (): void => { for (const k of ["nodeHandshakes", "nodeIdsBySrc"]) (bag.get(k) as Map<string, unknown> | undefined)?.clear(); };

  // 伪造来源 (PassThrough socket): v1 / 明文 redeem 在非本机直连时一律 426 insecure
  const fakeUpgrade = async (remote: string, headers: Record<string, string>): Promise<string> => {
    const fake = new PassThrough();
    let wrote = "";
    fake.on("data", (c: Buffer) => { wrote += c.toString(); });
    gen.upgrade({ url: "/node/link", headers, socket: { remoteAddress: remote } } as unknown as IncomingMessage, fake, Buffer.alloc(0));
    await until(`${remote} 的回包`, () => wrote.includes("\r\n\r\n"));
    return wrote.split("\r\n")[0]!;
  };
  const v1h = (): Record<string, string> => handshakeHeaders(node.privatePem, { nodeId, hubId: HUB, ts: Date.now(), nonce: nonce() });
  const fakeRedeem = async (remote: string, headers: Record<string, string>, b: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const src = new PassThrough();
    const req = Object.assign(src, { headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;
    let status = 0, out = "";
    const res = { statusCode: 0, setHeader: () => undefined, end: (x: string) => { status = res.statusCode; out = x; } } as unknown as Parameters<typeof gen.redeem>[1];
    src.end(JSON.stringify(b));
    await gen.redeem(req, res);
    return { status, body: JSON.parse(out) as Record<string, unknown> };
  };
  {
    isPublic = true;
    assert.equal(await fakeUpgrade("203.0.113.9", v1h()), "HTTP/1.1 426 insecure", "公网来源的 v1 握手");
    assert.equal(await fakeUpgrade("127.0.0.1", { ...v1h(), "x-forwarded-for": "203.0.113.9" }), "HTTP/1.1 426 insecure", "本机 + 转发头的 v1 握手");
    const plain = await fakeRedeem("203.0.113.9", {}, { code: "GOODC-0DE00", pubkey: node.pubkey, label: "x" });
    assert.deepEqual([plain.status, plain.body.code], [426, "insecure"], "公网来源的明文 redeem");
    const plainP = await fakeRedeem("127.0.0.1", { forwarded: "for=1.2.3.4" }, { code: "GOODC-0DE00", pubkey: node.pubkey, label: "x" });
    assert.equal(plainP.status, 426, "本机 + 转发头的明文 redeem");
    assert.equal(redeems.length, 0, "都没打到 daemon");
    // M3: public 开着时本机来的明文也不收 (L4 隧道进来的在 svr 看来就是 127.0.0.1)
    assert.equal(await fakeUpgrade("127.0.0.1", v1h()), "HTTP/1.1 426 insecure", "public 下本机直连的 v1 握手");
    const localPlain = await fakeRedeem("127.0.0.1", {}, { code: "GOODC-0DE00", pubkey: node.pubkey, label: "x" });
    assert.deepEqual([localPlain.status, localPlain.body.code], [426, "insecure"], "public 下本机直连的明文 redeem");
    assert.equal(redeems.length, 0, "都没打到 daemon");
    isPublic = false;
    assert.equal(await fakeUpgrade("203.0.113.9", v1h()), "HTTP/1.1 403 remote-refused", "public 关 = 来源闸先拒");
    clearLimits();
    ok("insecure: 非本机直连 (公网 / 带转发头) 的 v1 握手与明文 redeem 一律 426; public 开时本机来的也 426 (M3); 不打 daemon; public 关时来源闸先拒");
  }

  // sealed redeem 经 svr: 往返; 封给别的中枢钥 = 400 bad-box (不打 daemon)
  {
    isPublic = true;
    const other = generateNodeKey();
    const s = sealRedeem(hk1.pub, { code: "GOODC-0DE00", pubkey: other.pubkey, label: "mac" })!;
    const r = await fakeRedeem("203.0.113.9", {}, s.body);
    assert.equal(r.status, 200);
    assert.equal(r.body.v, 2);
    const opened = s.openReply(r.body.box)!;
    assert.deepEqual([opened.ok, opened.nodeId], [true, nodeIdOf(other.pubkey)]);
    assert.deepEqual(redeems.at(-1), { code: "GOODC-0DE00", pubkey: other.pubkey, label: "mac" }, "svr 拆封后转 daemon 的是明文三字段");
    const n = redeems.length;
    const wrong = sealRedeem(hk2.pub, { code: "GOODC-0DE00", pubkey: other.pubkey, label: "mac" })!;
    const r2 = await fakeRedeem("203.0.113.9", {}, wrong.body);
    assert.deepEqual([r2.status, r2.body.code], [400, "bad-box"]);
    assert.equal(redeems.length, n, "拆不开的不打 daemon");
    const bad = sealRedeem(hk1.pub, { code: "WRONG-C0DE0", pubkey: other.pubkey, label: "mac" })!;
    const r3 = await fakeRedeem("203.0.113.9", {}, bad.body);
    assert.equal(r3.status, 401);
    assert.equal(s.openReply(r3.body.box), undefined, "回包按这一次的钥封");
    assert.equal(bad.openReply(r3.body.box)!.code, "bad-code", "拒绝也封着回");
    const hkr = await fetch(`${base}/node/hubkey`);
    assert.deepEqual(await hkr.json(), { ok: true, v: 2, pub: hk1.pub, fp: hk1.fp });
    isPublic = false;
    ok("sealed redeem 经 svr: 拆封转 daemon、封回包 (拒绝也封); 别的中枢钥封的 400 bad-box 不打 daemon; GET /node/hubkey 回 {pub, fp}");
  }

  // 节点客户端: 没钉中枢钥 → TOFU 钉住 → v2 连通; 加密链路上的请求往返
  let realHandshake: Record<string, string> = {};
  const sd = tmp();
  writeFileSync(nodeKeyFileOf(sd), node.privatePem, { mode: 0o600 });
  writeNodeLink(sd, { url: base, nodeId, hubId: HUB, owner: "wecom:zs", label: "lap", attachedAt: Date.now() });
  const cfg = { daemon: { stateDir: sd } } as unknown as Config;
  const c = createNodeLinkClient({ cfg: () => cfg, log, version: "test", pollMs: 100 });
  {
    await until("v2 连通", () => c.status().state === "up");
    assert.equal(c.status().linkV, 2);
    assert.equal(c.status().hubKeyPinned, "tofu");
    realHandshake = seenHeaders.filter((h) => h[headerName("nodeId")] === nodeId && h[headerName("kx")]).at(-1)!;
    const conf = readNodeLink(sd)!.conf;
    assert.deepEqual([conf.hubKey, conf.hubKeyPin], [hk1.pub, "tofu"], "钉进 node-link.json");
    const hellos = frames.filter((f) => f.type === "hello").length;
    await sleep(400);
    assert.equal(frames.filter((f) => f.type === "hello").length, hellos, "自己写 node-link.json 不触发重连");
    const r = await c.request({ type: "probe" }, 5_000);
    assert.ok(r.ok && r.frame.type === "error" && r.frame.code === "unknown-type", "加密链路上一问一答");
    assert.ok(frames.some((f) => f.type === "probe"), "svr 解密后原样转 daemon");
    ok("老接入 (没 hubKey): TOFU 取 /node/hubkey 钉住 (/status hubKeyPinned=tofu), 走 v2; 自己写配置不重连; 帧解密后转 daemon、回帧加密");
  }

  // 手搓 v2 连接: 篡改 / 重放 / 乱序 → 4005, 文本帧 → 4002; 重放握手挤不掉在线连接
  const rawV2 = async (k = node): Promise<{ w: WebSocket; box: FrameBox; closed: Promise<number>; got: string[] }> => {
    const eph = ephemeral();
    const fields = { nodeId: nodeIdOf(k.pubkey), hubId: HUB, ts: Date.now(), nonce: nonce() };
    const v2 = { kx: eph.pub, hubFp: hk1.fp };
    const w = new WebSocket(linkUrlOf(base), { headers: handshakeHeaders(k.privatePem, fields, v2) });
    let box: FrameBox | undefined;
    const got: string[] = [];
    w.on("upgrade", (res) => {
      const kx = String(res.headers[headerName("hubKx")]);
      box = frameBox(nodeSessionKeys(eph.privateKey, hk1.pub, kx, canonicalV2({ ...fields, ...v2 })!)!, "node");
    });
    w.on("message", (d) => { const o = box!.open(d as Buffer); got.push(o.ok ? o.text : "<bad>"); });
    const closed = new Promise<number>((r) => w.on("close", (code) => r(code)));
    await new Promise<void>((r, j) => { w.on("open", () => r()); w.on("error", j); w.on("unexpected-response", (_q, x) => j(new Error(`http ${x.statusCode}`))); });
    return { w, box: box!, closed, got };
  };
  const hello = (seq = 1): string => JSON.stringify({ v: 1, type: "hello", seq, node: { nodeId, label: "lap", corps: "t" } });
  {
    clearLimits();
    const a = await rawV2();
    const t = a.box.seal(hello()); t[t.length - 1]! ^= 1;
    a.w.send(t);
    assert.equal(await a.closed, CLOSE.badBox, "篡改 → 4005");

    const d = await rawV2();
    d.box.seal("skip");
    d.w.send(d.box.seal(hello()));
    assert.equal(await d.closed, CLOSE.badBox, "乱序 (计数器跳过 1) → 4005");

    const e = await rawV2();
    e.w.send(hello());
    assert.equal(await e.closed, CLOSE.protocol, "v2 上的文本帧 → 4002");
    assert.equal(c.status().state, "up", "以上都没挤掉在线的真节点");

    // 重放握手 (T3): 截下真节点那次握手的头, 清空 nonce 表 (= svr 重启) 后原样重放 —— 握手能过, 但截获者没有节点的临时私钥,
    // 发不出能解的 hello, 挤不掉真节点
    assert.ok(Date.now() - Number(realHandshake[headerName("ts")]) < 50_000, "还在 ±60s 时窗里");
    const replayRejected = await new Promise<number>((r) => {
      const w0 = new WebSocket(linkUrlOf(base), { headers: realHandshake });
      w0.on("unexpected-response", (_q, x) => r(x.statusCode ?? 0)); w0.on("open", () => { w0.terminate(); r(101); }); w0.on("error", () => undefined);
    });
    assert.equal(replayRejected, 401, "nonce 表还在时原样重放 = 401 replay");
    (bag.get("nodeNonces") as Map<string, number>).clear();
    const replayer = new WebSocket(linkUrlOf(base), { headers: realHandshake });
    const rClosed = new Promise<number>((r) => replayer.on("close", (code) => r(code)));
    await new Promise<void>((r, j) => { replayer.on("open", () => r()); replayer.on("error", j); });
    await sleep(300);
    assert.equal(c.status().state, "up", "握手通过但没 hello 的连接不取代");
    replayer.send(randomBytes(64));
    assert.equal(await rClosed, CLOSE.badBox);
    await sleep(100);
    assert.equal(c.status().state, "up", "重放握手挤不掉在线连接");
    assert.ok((gen.links().find((l) => l.nodeId === nodeId)?.v) === 2);

    // 正常的 hello: 解开验过才取代 —— 真节点收到 4003
    const g = await rawV2();
    const gh = g.box.seal(hello());
    g.w.send(gh);
    await until("ack", () => g.got.length > 0);
    const ack = JSON.parse(g.got[0]!) as Record<string, unknown>;
    assert.equal(ack.type, "ack");
    assert.ok((ack.limits as { maxFrame?: number }).maxFrame, "svr 补的 limits 随密文回来");
    await until("真节点被取代", () => c.status().state === "stopped");
    assert.equal(c.status().lastError?.code, "superseded");
    g.w.send(gh);
    assert.equal(await g.closed, CLOSE.badBox, "重放同一帧 (计数器回退) → 4005");
    ok("手搓 v2: 篡改 / 重放 / 乱序 → 4005, 文本帧 → 4002; 重放的握手 (没有临时私钥) 挤不掉在线连接; 解开的 hello 才取代 (4003)");
  }

  // TOFU 钉住后中枢换钥 → hub-key-changed; 这是明文问到的, 所以长退避而不是停 (M1)
  {
    clearLimits();
    curHub = hk2;
    writeNodeLink(sd, { ...readNodeLink(sd)!.conf, label: "lap2" }); // 改配置 = 重新外拨 (上一步停在 superseded)
    await until("hub-key-changed", () => c.status().lastError?.code === "hub-key-changed", 10_000);
    const st = c.status();
    assert.equal(st.state, "backoff");
    assert.ok(st.nextRetryAt! - Date.now() > 9 * 60_000, "长退避 (10–30 分钟)");
    assert.ok(st.lastError?.unauthenticated && /未经认证, 长退避/.test(st.lastError.reason), "/status 注明未经认证、长退避");
    c.stop();
    curHub = hk1;
    ok("钉住后中枢换钥: 握手 bad-sig → 问 /node/hubkey 对不上 → lastError hub-key-changed (未经认证), 长退避不进 stopped");
  }

  // 本机老中枢 (没有 /node/hubkey) 才退回 v1; 非本机老中枢 = hub-too-old 停下
  {
    clearLimits();
    const sd2 = tmp();
    writeFileSync(nodeKeyFileOf(sd2), node.privatePem, { mode: 0o600 });
    writeNodeLink(sd2, { url: base, nodeId, hubId: HUB, owner: "o", label: "lap", attachedAt: Date.now() });
    const old = createNodeLinkClient({ cfg: () => ({ daemon: { stateDir: sd2 } }) as unknown as Config, log, version: "t", pollMs: 100,
      fetchHubKey: async () => ({ ok: false, code: "no-endpoint", reason: "404", retry: false }) });
    await until("v1 连通", () => old.status().state === "up");
    assert.equal(old.status().linkV, 1);
    old.stop();
    const sd3 = tmp();
    writeFileSync(nodeKeyFileOf(sd3), node.privatePem, { mode: 0o600 });
    writeNodeLink(sd3, { url: "http://203.0.113.9:1", nodeId, hubId: HUB, owner: "o", label: "lap", attachedAt: Date.now() });
    const far = createNodeLinkClient({ cfg: () => ({ daemon: { stateDir: sd3 } }) as unknown as Config, log, version: "t", pollMs: 100,
      fetchHubKey: async () => ({ ok: false, code: "no-endpoint", reason: "404", retry: false }) });
    await until("hub-too-old", () => far.status().lastError?.code === "hub-too-old");
    assert.equal(far.status().state, "backoff", "明文的 404 也是中间人伪造得出的: 长退避");
    assert.ok(far.status().nextRetryAt! - Date.now() > 9 * 60_000);
    far.stop();
    ok("退回 v1 只在本机中枢且它没有 /node/hubkey; 非本机老中枢 = hub-too-old, 长退避");
  }


  // M2: 握手限流只记失败的 —— 刷失败挤不掉握着钥的真节点; 同一来源一批真节点重连不撞「不同 id 数」
  {
    clearLimits();
    const status = (headers: Record<string, string>): Promise<number> => new Promise((r) => {
      const w = new WebSocket(linkUrlOf(base), { headers });
      w.on("unexpected-response", (_q, x) => r(x.statusCode ?? 0)); w.on("open", () => { w.terminate(); r(101); }); w.on("error", () => undefined);
    });
    const forged = (): Record<string, string> => handshakeHeaders(generateNodeKey().privatePem, { nodeId, hubId: HUB, ts: Date.now(), nonce: nonce() }, { kx: ephemeral().pub, hubFp: hk1.fp });
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push(await status(forged()));
    assert.deepEqual(codes, [...Array(10).fill(401), 429], "拿明文头里的 nodeId 刷 10 次失败 → 第 11 次 429");
    for (let i = 0; i < 20; i++) await status(forged());
    const lens = [...(bag.get("nodeHandshakes") as Map<string, number[]>).values()].map((xs) => xs.length);
    assert.ok(lens.length && lens.every((n) => n <= 10), `L-a: 每个键只留最近 10 个时间戳 (${lens})`);
    const real = await rawV2();
    real.w.terminate();
    ok("(M2a 前提) 刷满失败后真节点照样握手成功; L-a: 刷 31 次失败, 每个键的时间戳数组 ≤ 10");

    // 缓存过期 (攻击持续 > 查钥缓存 TTL) / svr 重启清空后有过一次 ok: 再刷超限, 真节点仍能握手 —— 超限分支照常 keyOf 再验签
    const kc = bag.get("nodeKeyCache") as Map<string, { at: number; answer: unknown }>;
    kc.clear(); clearLimits(); (bag.get("nodeNonces") as Map<string, number>).clear(); // = svr 重启
    (await rawV2()).w.terminate(); // 重启后第一次 (未超限) 的握手: 查钥 ok 进缓存
    for (let i = 0; i < 11; i++) await status(forged());
    assert.equal(await status(forged()), 429, "又刷到超限");
    for (const [id, e] of kc) kc.set(id, { ...e, at: e.at - 60 * 60_000 }); // 缓存里那次 ok 已是一小时前
    const asked = keyAsks.length;
    const again = await rawV2();
    again.w.terminate();
    assert.equal(keyAsks.length, asked + 1, "缓存过期: 超限分支重新问 daemon 一次 (keyOf) 再验签");
    ok("M2a: 查钥缓存过期 / svr 重启后有过一次 ok, 再刷超限, 真节点仍握手成功");

    kc.clear();
    const asked2 = keyAsks.length;
    assert.equal(await status(handshakeHeaders(node.privatePem, { nodeId, hubId: HUB, ts: Date.now(), nonce: nonce() }, { kx: ephemeral().pub, hubFp: hk1.fp })), 429, "超限且缓存里没有 ok 回答 (未登记 / 撤销后已删) = 429");
    assert.equal(keyAsks.length, asked2, "这一条不打 daemon");
    clearLimits();
    const many = Array.from({ length: 7 }, () => generateNodeKey());
    for (const k of many) reg.set(nodeIdOf(k.pubkey), k.pubkey);
    for (const k of many) { const x = await rawV2(k); x.w.terminate(); }
    assert.ok(!(bag.get("nodeIdsBySrc") as Map<string, unknown>).size, "成功的握手不进「每来源不同 id」计数");
    clearLimits();
    ok("M2: 限流只记失败的握手; 超限时缓存里上次回答 ok 的 id 照常 keyOf 验签、验过放行 (真节点挤不掉), 没有 ok 回答 = 429 不打 daemon; 同一来源 7 个真节点连着握手都成功");
  }

  // L1: TOFU 取钥期间 corps attach 写了新配置 → 放弃这次钉钥, 不覆盖新配置, 按新配置连
  {
    clearLimits();
    const sdL = tmp();
    writeFileSync(nodeKeyFileOf(sdL), node.privatePem, { mode: 0o600 });
    writeNodeLink(sdL, { url: "http://127.0.0.1:9", nodeId, hubId: HUB, owner: "o", label: "old", attachedAt: 1 });
    const cl = createNodeLinkClient({ cfg: () => ({ daemon: { stateDir: sdL } }) as unknown as Config, log, version: "t", pollMs: 60_000,
      fetchHubKey: async () => {
        await sleep(30);
        writeNodeLink(sdL, { url: base, nodeId, hubId: HUB, owner: "o", label: "new", attachedAt: 2, hubKey: hk1.pub, hubKeyPin: "code" }); // attach 此刻写入
        return { ok: true, pub: hk2.pub, fp: hk2.fp };
      } });
    await until("按新配置连通", () => cl.status().state === "up");
    const conf = readNodeLink(sdL)!.conf;
    assert.deepEqual([conf.label, conf.hubKey, conf.hubKeyPin], ["new", hk1.pub, "code"], "attach 写的配置没被 TOFU 覆盖");
    assert.equal(cl.status().label, "new");
    cl.stop();
    ok("L1: TOFU 钉钥前重读 node-link.json (CAS), 取钥期间被 attach 改过就放弃钉钥、按新配置连");
  }

  // corps attach: 指纹不符 = 不发码; 指纹对 = sealed 兑换并钉 hubKey (pin=code)
  {
    const home = tmp();
    const stateDir = join(home, "state");
    writeFileSync(join(home, "config.jsonc"), JSON.stringify({ bot: { botId: "b", secret: "s" }, daemon: { stateDir } }));
    const env: NodeJS.ProcessEnv = { ...process.env, CORPS_HOME: home };
    for (const k of Object.keys(env)) if (/_(DAEMON_SOCK|STATE_DIR)$/.test(k)) delete env[k];
    // 异步起子进程: svr 就在本进程里, spawnSync 会把它堵死。
    const attach = (token: string): Promise<{ status: number | null; stderr: string }> => new Promise((resolve) => {
      const p = spawn(process.execPath, ["--import", "tsx", "src/cli/node-link.ts", "attach", base, token, "--label", "cli"], { env, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      p.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
      p.on("close", (status) => resolve({ status, stderr }));
    });
    const n0 = redeems.length;
    const bad = await attach(`GOODC-0DE00.${hk2.fp}`);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /指纹不符/);
    assert.equal(redeems.length, n0, "指纹不符: 码没发出去");
    const good = await attach(`GOODC-0DE00.${hk1.fp}`);
    assert.equal(good.status, 0, good.stderr);
    assert.equal(redeems.length, n0 + 1);
    const conf = readNodeLink(stateDir)!.conf;
    assert.deepEqual([conf.hubKey, conf.hubKeyPin, conf.hubId], [hk1.pub, "code", HUB]);
    assert.ok(JSON.parse(readFileSync(join(stateDir, "node-link.json"), "utf8")).hubKey);
    ok("corps attach <中枢> <码>.<hubFp>: 指纹不符停下且不发码; 指纹对 → sealed redeem → 钉 hubKey (hubKeyPin=code)");
  }

  gen.shutdown();
  svr.closeAllConnections();
  await new Promise((r) => svr.close(() => r(undefined)));
  await new Promise((r) => fakeDaemon.close(() => r(undefined)));
}


// ── T2 / M1: 真链路客户端对着各种假中枢 (钉着 hk 的公钥) ───────────────────
{
  const root = tmp();
  const node = generateNodeKey();
  const nodeId = nodeIdOf(node.pubkey);
  const hk = loadOrCreateHubKey(join(root, "hub"));
  const evil = loadOrCreateHubKey(join(root, "evil"));
  type Mode = "ok" | "tamper" | "wrong-static" | "no-kx" | "bad-kx" | "bare-4001" | "auth-4001" | "reject-revoked";
  const fakeHub = async (mode: Mode): Promise<{ url: string; close: () => Promise<void> }> => {
    const statik = mode === "wrong-static" ? evil : hk;
    const server = createServer((_q, r) => { r.statusCode = 404; r.end(); });
    const wss = new WebSocketServer({ noServer: true });
    const keysOf = new WeakMap<IncomingMessage, ReturnType<typeof hubSessionKeys>>();
    wss.on("headers", (headers, req) => {
      const g = (n: string): string => String(req.headers[n] ?? "");
      const kx = g(headerName("kx"));
      const eph = ephemeral();
      const canonical = canonicalV2({ nodeId: g(headerName("nodeId")), hubId: HUB, ts: Number(g(headerName("ts"))), nonce: g(headerName("nonce")), kx, hubFp: hk.fp })!;
      keysOf.set(req, hubSessionKeys(statik.privateKey, eph.privateKey, kx, canonical));
      if (mode !== "no-kx") headers.push(`${headerName("hubKx")}: ${mode === "bad-kx" ? ephemeral().pub : eph.pub}`);
    });
    server.on("upgrade", (req, sock, head) => {
      if (mode === "reject-revoked") { sock.end(rejectResponse("revoked", "已撤销 (假的)")); return; }
      wss.handleUpgrade(req, sock, head, (ws) => {
        const box = frameBox(keysOf.get(req)!, "hub");
        let sent = 0;
        ws.on("message", (d) => {
          const o = box.open(d as Buffer);
          const f = o.ok ? (JSON.parse(o.text) as { seq: number; type: string }) : undefined;
          if (f && f.type !== "hello") { ws.send(box.seal(JSON.stringify({ v: 1, type: "ack", seq: ++sent, re: f.seq }))); return; }
          if (sent) return;
          const ack = box.seal(JSON.stringify({ v: 1, type: "ack", seq: ++sent, re: f?.seq ?? 1, hubId: HUB, owner: "o", seats: [] }));
          if (mode === "tamper") ack[ack.length - 1]! ^= 1;
          ws.send(ack);
          if (mode === "bare-4001") setTimeout(() => ws.close(CLOSE.revoked, "revoked"), 100);
          if (mode === "auth-4001") setTimeout(() => { ws.send(box.seal(JSON.stringify({ v: 1, type: "error", seq: ++sent, code: "revoked", reason: "已撤销", retry: false }))); ws.close(CLOSE.revoked, "revoked"); }, 100);
        });
      });
    });
    await listen(server);
    return {
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      close: async () => { wss.clients.forEach((c) => c.terminate()); server.closeAllConnections(); await new Promise((r) => server.close(() => r(undefined))); },
    };
  };
  const clientAt = (url: string) => {
    const sd = tmp();
    writeFileSync(nodeKeyFileOf(sd), node.privatePem, { mode: 0o600 });
    writeNodeLink(sd, { url, nodeId, hubId: HUB, owner: "o", label: "lap", attachedAt: Date.now(), hubKey: hk.pub, hubKeyPin: "code" });
    return createNodeLinkClient({ cfg: () => ({ daemon: { stateDir: sd } }) as unknown as Config, log, version: "t", pollMs: 60_000 });
  };

  {
    const h = await fakeHub("ok");
    const c = clientAt(h.url);
    await until("假中枢 ok 模式连通 (夹具自检)", () => c.status().state === "up");
    c.stop(); await h.close();
  }
  for (const mode of ["tamper", "wrong-static", "bad-kx", "no-kx"] as const) {
    const h = await fakeHub(mode);
    const c = clientAt(h.url);
    await until(`${mode}: bad-box`, () => c.status().lastError?.code === "bad-box");
    const st = c.status();
    assert.notEqual(st.state, "up", `${mode}: 没连通`);
    assert.ok(st.state === "backoff" || st.state === "connecting", `${mode}: 普通退避重连 (${st.state})`);
    if (mode === "no-kx") assert.match(st.lastError!.reason, /hub-kx/);
    c.stop(); await h.close();
  }
  ok("T2 节点侧: h2n 帧被篡改 / 假中枢 (换了静态钥) / 101 改了 hub-kx / 101 缺 hub-kx → 节点 bad-box, 不连通, 退避重连");

  {
    const h = await fakeHub("bare-4001");
    const c = clientAt(h.url);
    await until("裸 4001", () => c.status().lastError?.code === "revoked");
    const st = c.status();
    assert.notEqual(st.state, "stopped", "裸 4001 (没有加密的 error 帧) 不停");
    assert.match(st.lastError!.reason, /未经认证的关闭码/);
    assert.ok(!st.nextRetryAt || st.nextRetryAt - Date.now() < 5 * 60_000, "按普通断线退避重连");
    await until("重连回来", () => c.status().state === "up", 10_000);
    c.stop(); await h.close();
  }
  {
    const h = await fakeHub("auth-4001");
    const c = clientAt(h.url);
    await until("加密 error 后的 4001 = 停", () => c.status().state === "stopped");
    assert.equal(c.status().lastError?.code, "revoked");
    c.stop(); await h.close();
  }
  {
    const h = await fakeHub("reject-revoked");
    const c = clientAt(h.url);
    await until("明文 403 revoked", () => c.status().lastError?.code === "revoked");
    const st = c.status();
    assert.equal(st.state, "backoff", "升级前明文拒连 retry=否 → 不停");
    assert.ok(st.nextRetryAt! - Date.now() > 9 * 60_000 && st.nextRetryAt! - Date.now() <= 30 * 60_000 + 1000, "长退避 10–30 分钟");
    assert.ok(st.lastError?.unauthenticated);
    c.stop(); await h.close();
  }
  ok("M1: 裸 4001 (中间人注入) 只当断线重连; 先收到加密 error{revoked} 的 4001 才停; v2 升级前明文 retry=否 的拒连 = 长退避 (未经认证)");
}

// ── T1 / L2: corps attach 的拒绝路径 ─────────────────────────────────────
{
  const hk = loadOrCreateHubKey(tmp());
  let mode: "plain-ok" | "bad-box" = "plain-ok";
  const redeemHits: string[] = [];
  const hub = createServer(async (req, res) => {
    for await (const _ of req) { /* 读完 */ }
    res.setHeader("content-type", "application/json");
    if (req.url === "/node/hubkey") { res.end(JSON.stringify({ ok: true, v: 2, pub: hk.pub, fp: hk.fp })); return; }
    if (req.url === "/node/redeem") {
      redeemHits.push(mode);
      res.end(JSON.stringify(mode === "plain-ok" ? { ok: true, nodeId: "n0000000000000000", hubId: HUB } : { v: 2, box: randomBytes(48).toString("base64url") }));
      return;
    }
    res.statusCode = 404; res.end("{}");
  });
  await listen(hub);
  const hubUrl = `http://127.0.0.1:${(hub.address() as { port: number }).port}`;
  const home = tmp();
  const stateDir = join(home, "state");
  writeFileSync(join(home, "config.jsonc"), JSON.stringify({ bot: { botId: "b", secret: "s" }, daemon: { stateDir } }));
  const env: NodeJS.ProcessEnv = { ...process.env, CORPS_HOME: home };
  for (const k of Object.keys(env)) if (/_(DAEMON_SOCK|STATE_DIR)$/.test(k)) delete env[k];
  const attach = (...args: string[]): Promise<{ status: number | null; stderr: string }> => new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx", "src/cli/node-link.ts", "attach", ...args], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
    p.on("close", (status) => resolve({ status, stderr }));
  });
  const a = await attach(hubUrl, `GOODC-0DE00.${hk.fp}`);
  assert.ok(a.status !== 0 && /明文成功包/.test(a.stderr), a.stderr);
  mode = "bad-box";
  const b = await attach(hubUrl, `GOODC-0DE00.${hk.fp}`);
  assert.ok(b.status !== 0 && /拆不开/.test(b.stderr), b.stderr);
  assert.deepEqual(redeemHits, ["plain-ok", "bad-box"]);
  assert.equal(readNodeLink(stateDir), undefined, "两条都不写 node-link.json");
  const c = await attach("http://203.0.113.9:1", "GOODC-0DE00");
  assert.ok(c.status === 2 && /--tofu/.test(c.stderr), c.stderr);
  assert.equal(redeemHits.length, 2, "码不带指纹 + 非本机中枢: 没有 --tofu 就不发请求");
  hub.closeAllConnections();
  await new Promise((r) => hub.close(() => r(undefined)));
  ok("T1: sealed 兑换收到明文 ok:true / 回包拆不开 → 拒, 不写配置; L2: 码不带指纹的非本机中枢不加 --tofu 就拒");
}

// ── T4 / L3 / L4 ─────────────────────────────────────────────────────────
{
  const { ConfigSchema } = await import("../src/shared/config.js");
  const gate = (nodeLink: unknown) => nodeLinkGate(ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, svr: { nodeLink } }).svr.nodeLink);
  assert.deepEqual(gate({}), { public: false, allowFrom: [] });
  assert.equal(gate({ allowRemote: true }).public, true, "allowRemote 是 public 的旧名");
  assert.equal(gate({ public: true }).public, true);
  assert.deepEqual(gate({ public: false, allowFrom: ["10.0.0.0/8"] }), { public: false, allowFrom: ["10.0.0.0/8"] });
  ok("T4: svr.nodeLink.allowRemote: true 经配置 schema 读成 public");

  // L4: 权限比 0600 宽 → warn 并收回
  const sd = tmp();
  loadOrCreateHubKey(sd);
  chmodSync(hubKeyFileOf(sd), 0o644);
  const warns: string[] = [];
  loadOrCreateHubKey(sd, (m) => warns.push(m));
  assert.equal(statSync(hubKeyFileOf(sd)).mode & 0o777, 0o600);
  assert.ok(warns.length === 1 && /0644/.test(warns[0]!));
  ok("L4: 读中枢钥时权限比 0600 宽 = warn 并 chmod 回 0600");

  // L3: svr 按 mtime 重读中枢钥 (删钥轮换后跟上 daemon); 经 createApp 的 GET /node/hubkey 看
  const home = tmp();
  const stateDir = join(home, "state");
  writeFileSync(join(home, "config.jsonc"), JSON.stringify({ bot: { botId: "b", secret: "s" }, daemon: { stateDir } }));
  const prevHome = process.env.CORPS_HOME;
  process.env.CORPS_HOME = home;
  const first = loadOrCreateHubKey(stateDir);
  const { createApp } = await import("../src/svr/app.js");
  const args = { host: "127.0.0.1", port: 0, portSpan: 0, stateDir: join(home, "svr"), roomsDir: join(home, "rooms"), statsDir: join(home, "stats"), daemonSock: join(home, "none.sock"), tokenFile: join(home, "t"), logLevel: "silent" };
  const app = createApp({ args, log, token: "t", state: { store: {}, factsBySource: new Map(), factsPath: join(home, "facts.json"), mergeMemo: new Map() } as never });
  const srv = createServer((q, r) => void app(q, r));
  await listen(srv);
  const fpNow = async (): Promise<string> => ((await (await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/node/hubkey`)).json()) as { fp: string }).fp;
  assert.equal(await fpNow(), first.fp);
  rmSync(hubKeyFileOf(stateDir));
  await sleep(20);
  const second = loadOrCreateHubKey(stateDir); // daemon 签发时建了新钥
  assert.notEqual(second.fp, first.fp);
  assert.equal(await fpNow(), second.fp, "svr 跟上新钥, 不等热载");
  app.shutdown?.();
  await new Promise((r) => srv.close(() => r(undefined)));
  if (prevHome === undefined) delete process.env.CORPS_HOME; else process.env.CORPS_HOME = prevHome;
  ok("L3: svr 按 hub-link-key 的 mtime 重读, 删钥轮换后 /node/hubkey 立刻是新指纹");
}

for (const d of dirs) rmSync(d, { recursive: true, force: true });
console.log("node-link-crypto: all ok");
process.exit(0);
