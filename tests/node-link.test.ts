// 节点链路 v1 (阶段 2 步骤 2): 规范串 / 验签 / 握手判定与拒连码 / 帧解析 / 退避 (纯), 以及 svr 升级口 + 节点客户端的进程内联调
// (假 daemon socket + 真 ws), 含伪造 remoteAddress 的来源闸。
// 运行: npx tsx tests/node-link.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import pino from "pino";
import WebSocket from "ws";
import {
  CLOSE, CLOSE_TOO_BIG, LINK_VERSION, REJECT, closeErrorCode, TS_WINDOW_MS, backoffMs, canonicalString, generateNodeKey, handshakeHeaders, headerName, judgeHandshake,
  linkUrlOf, parseFrame, parseHandshake, pubkeyOfPrivate, reconnectAfterClose, rejectResponse, remoteAllowed, verifySig, viaProxy, type KeyAnswer,
  NODE_IDS_PER_MIN, UNKNOWN_TTL_MS, compileAllowFrom, noteNodeId, parseCidr, unknownCached, unmapV4,
} from "../src/shared/node-link.js";
import { nodeIdOf } from "../src/shared/node-registry.js";
import { loadOrCreateNodeKey, nodeKeyFileOf, readNodeLink, writeNodeLink, forgetNodeLink } from "../src/shared/node-local.js";
import { createNodeLink } from "../src/svr/node-link.js";
import { createNodeLinkClient } from "../src/daemon/node-link-client.js";
import { ephemeral, loadOrCreateHubKey } from "../src/shared/link-crypto.js";
import type { Config } from "../src/shared/config.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const T0 = Date.UTC(2026, 11, 31, 12, 0, 0);
const HUB = "hubhost:0123abcd";
const log = pino({ level: "silent" });
const nonce = (): string => randomBytes(16).toString("base64url");
const getter = (h: Record<string, string>) => (n: string): string | undefined => h[n];

// ── 规范串与签名 ───────────────────────────────────────────────────────
{
  const f = { nodeId: "n0123456789abcdef", hubId: HUB, ts: T0, nonce: "AAAAAAAAAAAAAAAAAAAAAA" };
  assert.equal(canonicalString(f), `corps-link\n1\nn0123456789abcdef\n${HUB}\n${T0}\nAAAAAAAAAAAAAAAAAAAAAA\nGET /node/link`);
  assert.equal(canonicalString({ ...f, hubId: "a\nb" }), undefined);
  const k = generateNodeKey();
  assert.equal(pubkeyOfPrivate(k.privatePem), k.pubkey);
  assert.equal(pubkeyOfPrivate("not a pem"), undefined);
  const h = handshakeHeaders(k.privatePem, { ...f, nodeId: nodeIdOf(k.pubkey) });
  const sig = h[headerName("sig")]!;
  assert.match(sig, /^[A-Za-z0-9_-]{86}$/);
  const msg = canonicalString({ ...f, nodeId: nodeIdOf(k.pubkey) })!;
  assert.ok(verifySig(k.pubkey, msg, sig));
  assert.ok(!verifySig(generateNodeKey().pubkey, msg, sig), "别人的公钥验不过");
  assert.ok(!verifySig(k.pubkey, msg.replace(HUB, "other:hub"), sig), "换了 hubId 验不过 (签名绑中枢)");
  // 改签名: 翻转中段一个字节 (改 base64url 末两位不行 —— 末位只有部分比特有效, ~1/256 解出来还是原签名)。
  const flipped = Buffer.from(sig, "base64url"); flipped[32]! ^= 0xff;
  assert.ok(!verifySig(k.pubkey, msg, flipped.toString("base64url")));
  assert.ok(!verifySig("short", msg, sig));
  assert.deepEqual([CLOSE_TOO_BIG, CLOSE.revoked, CLOSE.superseded, 1006].map(closeErrorCode), ["frame-too-large", "revoked", "superseded", "close-1006"], "1009 在 lastError 里记成 frame-too-large");
  ok("规范串固定 7 段、含换行拒; ed25519 签/验, 换钥匙 / 换 hubId / 改签名都验不过");
}

// ── 握手头解析与判定 ───────────────────────────────────────────────────
{
  const k = generateNodeKey();
  const nodeId = nodeIdOf(k.pubkey);
  const good = (ts = T0, n = nonce()) => handshakeHeaders(k.privatePem, { nodeId, hubId: HUB, ts, nonce: n });
  const key: KeyAnswer = { ok: true, pubkey: k.pubkey, hubId: HUB, owner: "wecom:zs", label: "lap" };
  const never = (): boolean => false;
  const judge = (h: Record<string, string>, ans = key, now = T0, seen = never) => {
    const p = parseHandshake(getter(h));
    return p.ok ? judgeHandshake(p.value, ans, now, seen) : p;
  };
  assert.equal(judge(good()).ok, true);
  const noV = { ...good() }; delete noV[headerName("version")];
  assert.equal((judge(noV) as { code: string }).code, "bad-version");
  assert.equal((judge({ ...good(), [headerName("version")]: "3" }) as { code: string }).code, "bad-version");
  assert.equal((judge({ ...good(), [headerName("version")]: "2" }) as { code: string }).code, "bad-request", "v2 缺 kx 头 = bad-request");
  assert.equal((judge({ ...good(), [headerName("nodeId")]: "zzz" }) as { code: string }).code, "bad-request");
  assert.equal((judge({ ...good(), [headerName("nonce")]: "short" }) as { code: string }).code, "bad-request");
  assert.equal((judge({ ...good(), [headerName("ts")]: "yesterday" }) as { code: string }).code, "bad-request");
  // 旧品牌头也认 (读侧两代)
  const legacy = Object.fromEntries(Object.entries(good()).map(([n, v]) => [n.replace("x-corps-", "x-wezard-"), v]));
  assert.equal(judge(legacy).ok, true);
  // 时窗: 恰好 ±60s 过, 多 1ms 不过
  assert.equal(judge(good(T0 - TS_WINDOW_MS)).ok, true);
  assert.equal(judge(good(T0 + TS_WINDOW_MS)).ok, true);
  assert.equal((judge(good(T0 - TS_WINDOW_MS - 1)) as { code: string }).code, "clock-skew");
  assert.equal((judge(good(T0 - TS_WINDOW_MS - 1)) as { hubTime?: number }).hubTime, T0, "clock-skew 带中枢时间");
  assert.equal((judge(good(T0 + TS_WINDOW_MS + 1)) as { code: string }).code, "clock-skew");
  assert.equal((judge(good(), key, T0, () => true) as { code: string }).code, "replay");
  assert.equal((judge(good(), { ...key, hubId: "other:hub" }) as { code: string }).code, "bad-sig");
  assert.equal((judge(good(), { ...key, pubkey: generateNodeKey().pubkey }) as { code: string }).code, "bad-sig");
  assert.equal((judge(good(), { ok: false, code: "revoked", reason: "r" }) as { code: string }).code, "revoked");
  assert.equal((judge(good(), { ok: false, code: "unknown-node", reason: "r" }) as { code: string }).code, "unknown-node");
  assert.equal((judge(good(), { ok: false, code: "hub-down", reason: "r" }) as { code: string }).code, "hub-down");
  ok("握手: 版本先判 → 头形 → 登记/撤销 → ±60s → nonce → 验签; 旧品牌头也认");
}

// ── 拒连码表 / 回包 / 关闭码 / 来源闸 ─────────────────────────────────
{
  assert.deepEqual(Object.entries(REJECT).filter(([, v]) => v.retry).map(([k]) => k).sort(), ["clock-skew", "hub-down", "rate-limited", "replay"]);
  const r = rejectResponse("bad-version", "x");
  assert.match(r, /^HTTP\/1\.1 426 /);
  assert.match(r, new RegExp(`${headerName("reject")}: bad-version`));
  assert.match(r, new RegExp(`${headerName("version")}: ${LINK_VERSION},2`));
  assert.deepEqual(JSON.parse(r.split("\r\n\r\n")[1]!), { ok: false, code: "bad-version", reason: "x" });
  assert.match(rejectResponse("revoked", "y"), /^HTTP\/1\.1 403 /);
  assert.equal(JSON.parse(rejectResponse("clock-skew", "z", { hubTime: T0 }).split("\r\n\r\n")[1]!).hubTime, T0);
  assert.ok(!reconnectAfterClose(CLOSE.revoked) && !reconnectAfterClose(CLOSE.superseded));
  assert.ok(reconnectAfterClose(CLOSE.restart) && reconnectAfterClose(CLOSE.heartbeat) && reconnectAfterClose(1006));
  assert.ok(remoteAllowed("127.0.0.1", [], false) && remoteAllowed("::1", [], false) && remoteAllowed("::ffff:127.0.0.1", [], false));
  assert.ok(!remoteAllowed("10.0.0.5", [], false) && !remoteAllowed("100.100.1.1", [], false) && !remoteAllowed(undefined, [], false));
  assert.ok(remoteAllowed("10.0.0.5", [], true));
  // 带转发头 = 经过反代: socket 上的 loopback 不算本机 (同机明文反代会把所有来源都变成 127.0.0.1); allowRemote 照旧放行
  for (const h of ["x-forwarded-for", "forwarded", "x-real-ip"]) {
    const proxied = viaProxy((n) => (n === h ? "203.0.113.9" : undefined));
    assert.ok(proxied && !remoteAllowed("127.0.0.1", [], false, proxied), `${h}: 本机 + 转发头 → 按非本机拒`);
    assert.ok(!remoteAllowed("100.73.81.102", ["100.73.81.102/32", "127.0.0.0/8"], false, proxied), `${h}: 命中 allowFrom 也不放经反代的`);
    assert.ok(remoteAllowed("127.0.0.1", [], true, proxied), `${h}: allowRemote 打开 → 放行`);
  }
  assert.ok(!viaProxy(() => undefined) && remoteAllowed("127.0.0.1", [], false, viaProxy(() => undefined)), "没有转发头的本机直连照旧放行");
  ok("可重试的只有 clock-skew / replay / rate-limited / hub-down; 4001/4003 不重连; 缺省只收 loopback");
}

// ── 来源白名单 allowFrom / 负缓存 / 每来源不同 nodeId 上限 (附录 A.5 / A.4) ──
{
  const mac = ["100.73.81.102/32"];
  assert.ok(remoteAllowed("100.73.81.102", mac, false), "命中 /32");
  assert.ok(remoteAllowed("::ffff:100.73.81.102", mac, false), "IPv4-mapped IPv6 按 IPv4 匹配");
  assert.ok(!remoteAllowed("100.73.81.103", mac, false) && !remoteAllowed("100.100.1.1", mac, false), "/32 只放那一台");
  assert.ok(remoteAllowed("10.9.8.7", ["10.0.0.0/8"], false) && !remoteAllowed("11.0.0.1", ["10.0.0.0/8"], false));
  const v6 = ["fd7a:115c:a1e0::/48"];
  assert.ok(remoteAllowed("fd7a:115c:a1e0:ab12::1", v6, false) && !remoteAllowed("fd7a:115c:a1e1::1", v6, false), "IPv6 网段");
  assert.ok(remoteAllowed("100.73.81.102", ["100.73.81.102"], false), "裸地址 = 单机");
  assert.ok(!remoteAllowed("100.73.81.102", [], false) && !remoteAllowed(undefined, mac, false), "缺省 [] 只收本机; 取不到地址 = 拒");
  assert.ok(!remoteAllowed("not-an-ip", ["0.0.0.0/0"], false), "对端不是 IP = 不匹配");
  // 坏条目忽略 (列进 bad), 好条目照样生效
  const m = compileAllowFrom(["100.73.81.102/33", "zz/8", "1.2.3.4/8/9", "", "10.0.0.0/x", "100.73.81.102/32", " 192.0.2.0/24 "]);
  assert.deepEqual(m.bad, ["100.73.81.102/33", "zz/8", "1.2.3.4/8/9", "", "10.0.0.0/x"]);
  assert.ok(m.match("100.73.81.102") && m.match("192.0.2.200") && !m.match("100.73.81.1"));
  assert.ok(remoteAllowed("100.73.81.102", ["bogus", ...mac], false), "坏条目不拖累好条目");
  assert.deepEqual(parseCidr("::ffff:100.73.81.102/32"), { addr: "100.73.81.102", prefix: 32, family: "ipv4" });
  assert.equal(unmapV4("::FFFF:1.2.3.4"), "1.2.3.4");
  assert.equal(unmapV4("fe80::1"), "fe80::1");
  ok("allowFrom: /32 与网段、IPv6、mapped IPv6 按 IPv4 匹配、裸地址 = 单机; 坏条目忽略并报出; 经反代的命中也不放");

  // 负缓存
  assert.ok(unknownCached(T0, T0 + UNKNOWN_TTL_MS - 1) && !unknownCached(T0, T0 + UNKNOWN_TTL_MS) && !unknownCached(undefined, T0));
  // 每来源不同 nodeId 上限
  let seen: Map<string, number> | undefined;
  const verdicts = ["a", "b", "c", "d", "e", "f", "a"].map((id, i) => { const r = noteNodeId(seen, id, T0 + i); seen = r.seen; return r.over; });
  assert.deepEqual(verdicts, [false, false, false, false, false, true, false], `第 ${NODE_IDS_PER_MIN + 1} 个新 id 超限; 已记着的 id 照常通过`);
  assert.ok(!seen!.has("f"), "超限的 id 不记 (刷新 id 不会把窗口越推越长)");
  assert.equal(noteNodeId(seen, "f", T0 + 60_000 + 10).over, false, "一分钟后旧 id 过期, 新 id 又能进");
  ok(`负缓存 ${UNKNOWN_TTL_MS / 60_000} 分钟内命中; 每来源每分钟不同 nodeId > ${NODE_IDS_PER_MIN} 个 = over, 已见过的 id 不受影响`);
}

// ── 帧 / 退避 / URL ─────────────────────────────────────────────────────
{
  assert.ok(parseFrame('{"v":1,"type":"ping","seq":1,"t":5}').ok);
  for (const bad of ["nope", "[]", '{"v":2,"type":"x","seq":1}', '{"v":1,"seq":1}', '{"v":1,"type":"x","seq":0}', '{"v":1,"type":"x","seq":1,"re":-1}'])
    assert.ok(!parseFrame(bad).ok, bad);
  assert.ok(!parseFrame(JSON.stringify({ v: 1, type: "x", seq: 1, pad: "a".repeat(100) }), 50).ok, "超长帧拒");
  for (const rnd of [0, 0.5, 0.999]) {
    const b0 = backoffMs(0, rnd);
    assert.ok(b0 >= 800 && b0 <= 1200, `首次 ${b0}`);
    const big = backoffMs(30, rnd);
    assert.ok(big >= 48_000 && big <= 72_000, `封顶 ${big}`);
  }
  assert.deepEqual([0, 1, 2, 3, 6, 7].map((a) => backoffMs(a, 0.5)), [1000, 2000, 4000, 8000, 60_000, 60_000]);
  assert.equal(linkUrlOf("http://127.0.0.1:18891"), "ws://127.0.0.1:18891/node/link");
  assert.equal(linkUrlOf("https://hub.example/x?y=1"), "wss://hub.example/node/link");
  ok("帧: v/type/seq/re 形状、超长拒; 退避 1s ×2 封顶 60s ±20%; http(s) → ws(s)");
}

// ── 节点本地文件 ───────────────────────────────────────────────────────
const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "node-link-")); dirs.push(d); return d; };
{
  const sd = tmp();
  const a = loadOrCreateNodeKey(sd);
  const b = loadOrCreateNodeKey(sd);
  assert.ok(a.created && !b.created);
  assert.equal(a.nodeId, b.nodeId);
  assert.equal(statSync(nodeKeyFileOf(sd)).mode & 0o777, 0o600);
  writeNodeLink(sd, { url: "http://h", nodeId: a.nodeId, hubId: HUB, owner: "o", label: "l", attachedAt: 1 });
  assert.equal(readNodeLink(sd)?.conf.hubId, HUB);
  assert.deepEqual(forgetNodeLink(sd).length, 2);
  assert.equal(readNodeLink(sd), undefined);
  ok("node-key 0600、已存在就复用 (同 nodeId); node-link.json 读写; detach 两份都删");
}

// ── 进程内联调: 假 daemon socket + svr 升级口 + 节点客户端 ────────────
const listen = (s: Server, where: string | number): Promise<void> => new Promise((r) => s.listen(where as never, "127.0.0.1" as never, () => r()));
const listenSock = (s: Server, p: string): Promise<void> => new Promise((r) => s.listen(p, () => r()));
const until = async (what: string, pred: () => boolean, ms = 8_000): Promise<void> => {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`); await new Promise((r) => setTimeout(r, 25)); }
};

{
  const root = tmp();
  const sock = join(root, "d.sock");
  const node = generateNodeKey();
  const nodeId = nodeIdOf(node.pubkey);
  const reg = new Map<string, { pubkey: string; revoked: boolean }>([[nodeId, { pubkey: node.pubkey, revoked: false }]]);
  const frames: Array<{ nodeId: string; type: string }> = [];
  let linksReport: unknown[] = [];
  let daemonUp = true;
  const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return c.length ? JSON.parse(Buffer.concat(c).toString()) : {};
  };
  const keyAsks = new Map<string, number>();
  const fakeDaemon = createServer(async (req, res) => {
    const send = (s: number, b: unknown): void => { res.statusCode = s; res.end(JSON.stringify(b)); };
    if (!daemonUp) { req.socket.destroy(); return; }
    assert.equal(req.headers["x-corps-token"], "tok", "svr 带 daemon 口令");
    const u = new URL(req.url!, "http://x");
    if (u.pathname === "/node/key") {
      keyAsks.set(u.searchParams.get("id") ?? "", (keyAsks.get(u.searchParams.get("id") ?? "") ?? 0) + 1);
      const r = reg.get(u.searchParams.get("id") ?? "");
      if (!r) return send(404, { ok: false, code: "unknown-node", reason: "未登记" });
      if (r.revoked) return send(403, { ok: false, code: "revoked", reason: "已撤销" });
      return send(200, { ok: true, nodeId: u.searchParams.get("id"), pubkey: r.pubkey, hubId: HUB, owner: "wecom:zs", label: "lap" });
    }
    if (u.pathname === "/node/frame") {
      const b = await body(req);
      const f = b.frame as { type: string; seq: number };
      frames.push({ nodeId: String(b.nodeId), type: f.type });
      if (reg.get(String(b.nodeId))?.revoked) return send(403, { ok: false, code: "revoked", reason: "已撤销" });
      if (f.type === "hello") return send(200, { frames: [{ type: "ack", re: f.seq, hubId: HUB, owner: "wecom:zs", seats: [], hubTime: Date.now() }] });
      return send(200, { frames: [{ type: "error", re: f.seq, code: "unknown-type", reason: "?", retry: false }] });
    }
    if (u.pathname === "/node/redeem") {
      const b = await body(req);
      const id = nodeIdOf(String(b.pubkey));
      reg.set(id, { pubkey: String(b.pubkey), revoked: false });
      return send(200, { ok: true, nodeId: id, hubId: HUB, owner: "wecom:zs" });
    }
    if (u.pathname === "/node/links") {
      const b = await body(req);
      linksReport = b.links as unknown[];
      return send(200, { ok: true, revoked: (linksReport as Array<{ nodeId: string }>).filter((l) => reg.get(l.nodeId)?.revoked).map((l) => l.nodeId) });
    }
    send(404, {});
  });
  await listenSock(fakeDaemon, sock);

  let allowRemote = false;
  let allowFrom: string[] = [];
  const bag = new Map<string, unknown>();
  const hubKey = loadOrCreateHubKey(root);
  const mk = () => createNodeLink({ log, bag, daemonSock: sock, isPublic: () => allowRemote, allowFrom: () => allowFrom, daemonToken: () => "tok", hubKey: () => hubKey });
  let gen = mk();
  const svr = createServer((req, res) => {
    if (req.url === "/node/redeem") { void gen.redeem(req, res); return; }
    res.statusCode = 404; res.end();
  });
  svr.on("upgrade", (req, s, head) => gen.upgrade(req, s, head));
  await listen(svr, 0);
  const port = (svr.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  // 伪造来源: 非 loopback 的升级 / redeem 被拒 (不打 daemon)
  {
    const fake = new PassThrough();
    let wrote = "";
    fake.on("data", (c: Buffer) => { wrote += c.toString(); });
    const req = { url: "/node/link", headers: handshakeHeaders(node.privatePem, { nodeId, hubId: HUB, ts: Date.now(), nonce: nonce() }), socket: { remoteAddress: "203.0.113.9" } } as unknown as IncomingMessage;
    const before = frames.length;
    gen.upgrade(req, fake, Buffer.alloc(0));
    await until("拒连回包", () => wrote.includes("\r\n\r\n"));
    assert.match(wrote, /^HTTP\/1\.1 403 remote-refused/);
    assert.equal(frames.length, before);
    let status = 0, out = "";
    const res = { statusCode: 0, setHeader: () => undefined, end: (b: string) => { status = res.statusCode; out = b; } } as unknown as Parameters<typeof gen.redeem>[1];
    await gen.redeem({ socket: { remoteAddress: "198.51.100.1" } } as unknown as IncomingMessage, res);
    assert.equal(status, 403);
    assert.equal(JSON.parse(out).code, "remote-refused");
    // 本机 socket 但带转发头 (同机明文反代转来的) → 同样按非本机拒
    const fakeP = new PassThrough();
    let wroteP = "";
    fakeP.on("data", (c: Buffer) => { wroteP += c.toString(); });
    const reqP = { url: "/node/link", headers: { ...handshakeHeaders(node.privatePem, { nodeId, hubId: HUB, ts: Date.now(), nonce: nonce() }), "x-forwarded-for": "203.0.113.9" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
    gen.upgrade(reqP, fakeP, Buffer.alloc(0));
    await until("反代拒连回包", () => wroteP.includes("\r\n\r\n"));
    assert.match(wroteP, /^HTTP\/1\.1 403 remote-refused/, "本机 + X-Forwarded-For 的升级被拒");
    assert.equal(frames.length, before);
    await gen.redeem({ headers: { forwarded: "for=203.0.113.9" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage, res);
    assert.equal(status, 403, "本机 + Forwarded 的 redeem 被拒");
    allowRemote = true;
    const fake2 = new PassThrough();
    let wrote2 = "";
    fake2.on("data", (c: Buffer) => { wrote2 += c.toString(); });
    gen.upgrade({ ...req, headers: { ...req.headers, [headerName("version")]: "9" } } as unknown as IncomingMessage, fake2, Buffer.alloc(0));
    await until("开关打开后走到版本判定", () => wrote2.includes("\r\n\r\n"));
    assert.match(wrote2, /^HTTP\/1\.1 426 bad-version/, "allowRemote 打开 = 过了来源闸");
    allowRemote = false;
    ok("伪造 remoteAddress: 非 loopback 的 upgrade / redeem 一律 403 remote-refused; svr.nodeLink.public 打开才放行");
  }

  // 手搓握手: 拒连码经升级前的 HTTP 回包回来
  const rawReject = (headers: Record<string, string>): Promise<{ status: number; code: string }> => new Promise((resolve, reject) => {
    const w = new WebSocket(linkUrlOf(base), { headers });
    w.on("unexpected-response", (_q, res) => resolve({ status: res.statusCode ?? 0, code: String(res.headers[headerName("reject")]) }));
    w.on("open", () => { w.close(); reject(new Error("不该连上")); });
    w.on("error", () => undefined);
  });
  {
    const h = (o: Partial<{ ts: number; n: string; key: string; id: string }> = {}) =>
      handshakeHeaders(o.key ?? node.privatePem, { nodeId: o.id ?? nodeId, hubId: HUB, ts: o.ts ?? Date.now(), nonce: o.n ?? nonce() });
    assert.deepEqual(await rawReject({ ...h(), [headerName("sig")]: h({ key: generateNodeKey().privatePem })[headerName("sig")]! }), { status: 401, code: "bad-sig" });
    assert.deepEqual(await rawReject(h({ ts: Date.now() - 5 * 60_000 })), { status: 401, code: "clock-skew" });
    assert.deepEqual(await rawReject({ ...h(), [headerName("version")]: "9" }), { status: 426, code: "bad-version" });
    const other = generateNodeKey();
    assert.deepEqual(await rawReject(h({ key: other.privatePem, id: nodeIdOf(other.pubkey) })), { status: 401, code: "unknown-node" });
    // 重放: 同一份头第二次
    const once = h();
    const w = new WebSocket(linkUrlOf(base), { headers: once });
    await new Promise<void>((r, j) => { w.on("open", () => r()); w.on("error", j); });
    assert.deepEqual(await rawReject(once), { status: 401, code: "replay" });
    w.terminate();
    ok("手搓握手: 错签名 401 bad-sig / 过期 ts 401 clock-skew / 错版本 426 bad-version / 未登记 401 unknown-node / 重放 401 replay");
  }

  // 伪造来源的升级: 回包首行 (HTTP/1.1 <status> <code>)
  const fakeUpgrade = async (remote: string, headers: Record<string, string>): Promise<string> => {
    const fake = new PassThrough();
    let wrote = "";
    fake.on("data", (c: Buffer) => { wrote += c.toString(); });
    gen.upgrade({ url: "/node/link", headers, socket: { remoteAddress: remote } } as unknown as IncomingMessage, fake, Buffer.alloc(0));
    await until(`${remote} 的回包`, () => wrote.includes("\r\n\r\n"));
    return wrote.split("\r\n")[0]!;
  };
  // 非本机来源只收 v2: 伪造来源的握手一律签 v2 (临时钥随便取, 过不了验签前的各道闸才是这里要测的)。
  const hs = (key = node.privatePem, id = nodeId): Record<string, string> =>
    handshakeHeaders(key, { nodeId: id, hubId: HUB, ts: Date.now(), nonce: nonce() }, { kx: ephemeral().pub, hubFp: hubKey.fp });

  // allowFrom: 白名单里的 tailnet 地址 (含 mapped 写法) 过闸; 别的地址、带转发头的 (即使地址在白名单里) 仍 403
  {
    allowFrom = ["100.73.81.102/32", "not-a-cidr"];
    const badV = { ...hs(), [headerName("version")]: "9" }; // 过了来源闸就停在版本判定, 不打 daemon
    assert.equal(await fakeUpgrade("100.73.81.102", badV), "HTTP/1.1 426 bad-version", "白名单地址过闸");
    assert.equal(await fakeUpgrade("::ffff:100.73.81.102", badV), "HTTP/1.1 426 bad-version", "mapped IPv6 按 IPv4 匹配");
    assert.equal(await fakeUpgrade("100.73.81.103", badV), "HTTP/1.1 403 remote-refused", "白名单外");
    assert.equal(await fakeUpgrade("100.73.81.102", { ...badV, "x-real-ip": "100.73.81.102" }), "HTTP/1.1 403 remote-refused", "带转发头不看 allowFrom");
    let status = 0;
    const res = { statusCode: 0, setHeader: () => undefined, end: () => { status = res.statusCode; } } as unknown as Parameters<typeof gen.redeem>[1];
    await gen.redeem({ headers: { "x-forwarded-for": "1.1.1.1" }, socket: { remoteAddress: "100.73.81.102" } } as unknown as IncomingMessage, res);
    assert.equal(status, 403, "redeem 同一道闸");
    allowFrom = [];
    assert.equal(await fakeUpgrade("100.73.81.102", badV), "HTTP/1.1 403 remote-refused", "热配置: 清空后立刻只收本机");
    ok("allowFrom: 白名单 /32 (含 ::ffff: 写法) 过闸, 白名单外 / 带转发头 403 remote-refused, redeem 同闸, 现读热配置");
  }

  // 负缓存: 未登记 id 5 分钟内只问 daemon 一次; 经 svr 兑换成功即清, 立刻能连
  {
    const fresh = generateNodeKey();
    const fid = nodeIdOf(fresh.pubkey);
    assert.deepEqual(await rawReject(hs(fresh.privatePem, fid)), { status: 401, code: "unknown-node" });
    assert.deepEqual(await rawReject(hs(fresh.privatePem, fid)), { status: 401, code: "unknown-node" });
    assert.equal(keyAsks.get(fid), 1, "第二次握手直接由负缓存答, 不再问 daemon");
    reg.set(fid, { pubkey: fresh.pubkey, revoked: false });
    assert.deepEqual(await rawReject(hs(fresh.privatePem, fid)), { status: 401, code: "unknown-node" }, "绕过 svr 登记的: 负缓存期内仍 unknown-node");
    const r = await fetch(`${base}/node/redeem`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "x", pubkey: fresh.pubkey, label: "new" }) });
    assert.equal(((await r.json()) as { nodeId: string }).nodeId, fid);
    const w = new WebSocket(linkUrlOf(base), { headers: hs(fresh.privatePem, fid) });
    await new Promise<void>((res, rej) => { w.on("open", () => res()); w.on("error", rej); w.on("unexpected-response", (_q, x) => rej(new Error(`http ${x.statusCode}`))); });
    w.terminate();
    assert.equal(keyAsks.get(fid), 2);
    ok("未知 nodeId 负缓存: 缓存期内不问 daemon; redeem 经 svr 成功后清掉, 新节点立刻连上");
  }

  // 每来源每分钟不同 nodeId 上限: 第 6 个新 id 429, 别的来源 / 已见过的 id 不受影响
  {
    allowFrom = ["192.0.2.0/24"];
    const ids = Array.from({ length: NODE_IDS_PER_MIN + 1 }, () => generateNodeKey());
    const lines: string[] = [];
    for (const k of ids) lines.push(await fakeUpgrade("192.0.2.50", hs(k.privatePem, nodeIdOf(k.pubkey))));
    assert.deepEqual(lines.slice(0, NODE_IDS_PER_MIN), Array(NODE_IDS_PER_MIN).fill("HTTP/1.1 401 unknown-node"));
    assert.equal(lines[NODE_IDS_PER_MIN], "HTTP/1.1 429 rate-limited");
    assert.equal(keyAsks.get(nodeIdOf(ids[NODE_IDS_PER_MIN]!.pubkey)), undefined, "超限的不打 daemon");
    assert.equal(await fakeUpgrade("192.0.2.50", hs(ids[0]!.privatePem, nodeIdOf(ids[0]!.pubkey))), "HTTP/1.1 401 unknown-node", "已见过的 id 照常判");
    assert.equal(await fakeUpgrade("192.0.2.51", hs(ids[NODE_IDS_PER_MIN]!.privatePem, nodeIdOf(ids[NODE_IDS_PER_MIN]!.pubkey))), "HTTP/1.1 401 unknown-node", "别的来源不受影响");
    allowFrom = [];
    (bag.get("nodeIdsBySrc") as Map<string, unknown>).clear();
    (bag.get("nodeHandshakes") as Map<string, number[]>).clear();
    ok(`同一来源一分钟内 > ${NODE_IDS_PER_MIN} 个不同 nodeId: 429 rate-limited (不打 daemon); 别的来源与已见过的 id 不受影响`);
  }

  // 节点客户端: 连通 → svr 热载换代后新连接照样被接 → 同节点新连接取代旧的 → 撤销后 lastError=revoked 并停下
  {
    const sd = tmp();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(nodeKeyFileOf(sd), node.privatePem, { mode: 0o600 });
    writeNodeLink(sd, { url: base, nodeId, hubId: HUB, owner: "wecom:zs", label: "lap", attachedAt: Date.now() });
    const cfg = { daemon: { stateDir: sd } } as unknown as Config;
    const c = createNodeLinkClient({ cfg: () => cfg, log, version: "test", pollMs: 100 });
    await until("连通", () => c.status().state === "up");
    assert.equal(c.status().hubId, HUB);
    assert.ok(frames.some((f) => f.nodeId === nodeId && f.type === "hello"));
    await until("svr 报在线快照", () => linksReport.length === 1);
    ok("节点客户端: 读 node-link.json 外拨 → hello/ack → up; svr 把在线链路报给 daemon");

    // 中枢 daemon 不可达: svr 回 hub-down, 节点退避重连; daemon 回来后自己恢复
    // (先断开当前连接: 让 svr 关一下, 节点收到 1012 重连)
    daemonUp = false;
    gen.shutdown();
    await until("1012 后进入退避", () => c.status().state === "backoff" || c.status().state === "connecting");
    await until("中枢不可达的原因写进 lastError", () => c.status().lastError?.code === "hub-down", 10_000);
    daemonUp = true;
    gen = mk(); // 热载换代: 新一代接管同一个 bag
    await until("daemon 回来后自动恢复", () => c.status().state === "up", 15_000);
    ok("svr 关机 (1012) / 中枢 daemon 不可达 (hub-down, 可重试) → 退避 → 换代后的新模块接住重连, 自动恢复");

    // 同节点再来一条: 旧连接 4003, 客户端不重连 (superseded)
    const w = new WebSocket(linkUrlOf(base), { headers: handshakeHeaders(node.privatePem, { nodeId, hubId: HUB, ts: Date.now(), nonce: nonce() }) });
    await new Promise<void>((r, j) => { w.on("open", () => r()); w.on("error", j); });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(c.status().state, "up", "只握了手、没发 hello 的新连接不取代旧的");
    w.send(JSON.stringify({ v: 1, type: "hello", seq: 1, node: { nodeId, label: "lap", corps: "t" } }));
    await until("旧连接被取代", () => c.status().state === "stopped");
    assert.equal(c.status().lastError?.code, "superseded");
    w.terminate();
    ok("同节点新连接在它的 hello 验过之后才取代旧连接: 旧的收 4003, 客户端停下 lastError=superseded");

    // 撤销: 改 node-link.json 触发重连 → 握手 403 revoked → 停下
    reg.get(nodeId)!.revoked = true;
    (bag.get("nodeHandshakes") as Map<string, number[]>).clear(); // 本测试一分钟里握手已超 10 次: 清掉计数, 免得这一步撞上 rate-limited (那一条下面单测)
    await new Promise((r) => setTimeout(r, 20));
    writeNodeLink(sd, { url: base, nodeId, hubId: HUB, owner: "wecom:zs", label: "lap2", attachedAt: Date.now() });
    await until("撤销后被拒", () => c.status().state === "stopped" && c.status().lastError?.code === "revoked", 15_000);
    ok("已撤销: 握手 403 revoked, 客户端不再重连, lastError 写明原因码");
    c.stop();
  }

  // 限频: 同一 nodeId 一分钟第 11 次握手 429 rate-limited (可重试)
  {
    (bag.get("nodeHandshakes") as Map<string, number[]>).clear();
    // 查钥缓存只存有效回答 (≤5s): 撤销前缓存的那份在握手层还能用 5s —— 那期间靠 hello 帧经 daemon 再认一遍 (上一步正是这样被拒的)。
    (bag.get("nodeKeyCache") as Map<string, unknown>).clear();
    const codes: string[] = [];
    for (let i = 0; i < 11; i++)
      codes.push((await rawReject(handshakeHeaders(node.privatePem, { nodeId, hubId: HUB, ts: Date.now(), nonce: nonce() }))).code);
    assert.deepEqual(codes.slice(0, 10), Array(10).fill("revoked"));
    assert.equal(codes[10], "rate-limited");
    // 按 (来源, nodeId) 计: 别的来源 (这里伪造 remoteAddress) 照样能握手, 不受上面刷的影响
    const fake = new PassThrough();
    let wrote = "";
    fake.on("data", (c: Buffer) => { wrote += c.toString(); });
    allowRemote = true;
    gen.upgrade({ url: "/node/link", headers: hs(), socket: { remoteAddress: "192.0.2.7" } } as unknown as IncomingMessage, fake, Buffer.alloc(0));
    await until("另一来源的回包", () => wrote.includes("\r\n\r\n"));
    allowRemote = false;
    assert.match(wrote, /^HTTP\/1\.1 403 revoked/, "另一来源不被限频 (走到了撤销判定)");
    ok("同一 (来源, nodeId) 一分钟 > 10 次握手: 429 rate-limited; 别的来源不受影响");
  }

  gen.shutdown();
  svr.closeAllConnections();
  await new Promise((r) => svr.close(() => r(undefined)));
  await new Promise((r) => fakeDaemon.close(() => r(undefined)));
}

// ── 热载兼容: 新 app 进还没重启的旧 supervisor (state 没有 bag / upgraded, 只会 h(req, res)) ──
{
  const { createApp } = await import("../src/svr/app.js");
  const root = tmp();
  const oldState = { store: {}, factsBySource: new Map(), factsPath: join(root, "facts.json"), mergeMemo: new Map() };
  const args = { host: "127.0.0.1", port: 0, portSpan: 0, stateDir: root, roomsDir: join(root, "rooms"), statsDir: join(root, "stats"), daemonSock: join(root, "none.sock"), tokenFile: join(root, "t"), logLevel: "silent" };
  const h = createApp({ args, log, token: "t", state: oldState as never });
  assert.equal(typeof h, "function", "仍是请求函数 (旧 supervisor 直接调)");
  assert.equal(typeof h.upgrade, "function");
  assert.ok((oldState as { bag?: unknown }).bag instanceof Map, "缺 bag 就地补, createApp 不抛");
  const s = createServer((q, r) => void h(q, r));
  await listen(s, 0);
  const r = await fetch(`http://127.0.0.1:${(s.address() as { port: number }).port}/healthz`);
  assert.equal(r.status, 200);
  h.shutdown?.();
  await new Promise((done) => s.close(() => done(undefined)));
  ok("新 app 热载进旧 supervisor: 仍是请求函数 (/healthz 200), 缺 bag 就地补; upgrade / shutdown 挂在函数上");
}

for (const d of dirs) rmSync(d, { recursive: true, force: true });
console.log("node-link: all ok");
process.exit(0);
