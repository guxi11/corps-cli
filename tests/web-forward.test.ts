// svr → daemon 的 web 写入口转发 (契约 docs/design/web-transport.md §4.5 / §4.7):
//   1. 纯规则: 转发头白名单 / 防伪造 / 对端地址何时可信
//   2. 信任边界: 控制 socket 来的才信 WEB_CLIENT 头, 视图口 TCP 来的一律忽略
//   3. 端到端: 假浏览器 → svr forwardWeb → (unix socket) → 真 web-chat 路由; 公网地址 + allowPlainHttp 关 → 403, 开 → 通过; daemon 不在 → me 404 / 写 502
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import pino from "pino";
import { WEB_CLIENT_SUFFIX, WEB_CSRF_HEADER, header } from "../src/shared/brand-ids.js";
import { ConfigSchema, webCfgOf, type Config } from "../src/shared/config.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { WEB_WRITE_ROUTES } from "../src/shared/web-auth.js";
import { forwardHeadersOf, isControlRequest, markControlRequest, responseHeadersOf, trustedPeerOf } from "../src/shared/web-forward.js";
import { forwardWeb, isWebRoute } from "../src/svr/web-forward.js";
import { createWebChat } from "../src/daemon/web-chat.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { uid } from "./room-fixture.js";

const CLIENT = header(WEB_CLIENT_SUFFIX);
assert.equal(CLIENT, "x-corps-web-client");

// ── 1. 纯规则 ──
{
  const h = forwardHeadersOf({
    cookie: "corps_chat=abc", host: "svr.example:17891", origin: "http://svr.example:17891", "content-type": "application/json",
    [WEB_CSRF_HEADER]: "1", "x-forwarded-for": "6.6.6.6", "x-forwarded-proto": "https",
    authorization: "Bearer secret", "x-corps-token": "tok", "x-other": "x",
    [CLIENT]: "127.0.0.1", // 浏览器自己发的同名头: 必须被盖掉
  }, "8.8.8.8", 17);
  assert.equal(h.cookie, "corps_chat=abc");
  assert.equal(h.host, "svr.example:17891");
  assert.equal(h.origin, "http://svr.example:17891");
  assert.equal(h[WEB_CSRF_HEADER], "1");
  assert.equal(h["x-forwarded-for"], "6.6.6.6");
  assert.equal(h["x-forwarded-proto"], "https");
  assert.equal(h["content-length"], "17");
  assert.equal(h[CLIENT], "8.8.8.8", "真实对端地址盖过浏览器伪造的头");
  for (const k of ["authorization", "x-corps-token", "x-other"]) assert.equal(h[k], undefined, k + " 不转发 (svr 的口令等不外漏, 也不让浏览器夹带控制面凭据)");
  assert.equal(forwardHeadersOf({}, undefined, 0)[CLIENT], "unknown", "取不到对端 = unknown (daemon 当公网)");
  assert.deepEqual(responseHeadersOf({ "set-cookie": ["a=1; HttpOnly", "b=2"], "content-type": "application/json", "content-length": "5", connection: "close", "transfer-encoding": "chunked" }),
    { "set-cookie": ["a=1; HttpOnly", "b=2"], "content-type": "application/json" });
  assert.ok(isWebRoute("POST", "/api/web/say") && isWebRoute("GET", "/api/web/me") && !isWebRoute("GET", "/api/world") && !isWebRoute("GET", "/api/web/say"));
  assert.equal(WEB_WRITE_ROUTES.filter((k) => isWebRoute(k.split(" ")[0], k.split(" ")[1]!)).length, 12);
}
// 对端地址何时可信
{
  const get = (v?: string) => (n: string): string | undefined => (n === CLIENT ? v : undefined);
  assert.equal(trustedPeerOf(false, "203.0.113.9", get("127.0.0.1")), "203.0.113.9", "TCP 来的: 头被忽略");
  assert.equal(trustedPeerOf(false, "127.0.0.1", get("8.8.8.8")), "127.0.0.1", "loopback TCP 也忽略");
  assert.equal(trustedPeerOf(false, undefined, get()), "unknown", "视图口来的、socket 对端已取不到 (RST): 当公网, 不是本机");
  assert.equal(trustedPeerOf(false, undefined, get("127.0.0.1")), "unknown", "视图口来的永远不读头, 即使对端地址取不到");
  assert.equal(trustedPeerOf(true, undefined, get("8.8.8.8")), "8.8.8.8", "控制 socket 来的: 信");
  assert.equal(trustedPeerOf(true, undefined, get(" 100.64.0.9 ")), "100.64.0.9");
  assert.equal(trustedPeerOf(true, undefined, get()), undefined, "没带头 = 本机进程");
  assert.equal(trustedPeerOf(true, undefined, get("")), undefined);
  assert.equal(trustedPeerOf(true, undefined, (n) => (n === "x-wezard-web-client" ? "8.8.4.4" : undefined)), "8.8.4.4", "读侧认旧代头名");
  // 打标按 listener (WeakSet), 不看 socket 属性
  const tcpReq = {}, ctlReq = {};
  markControlRequest(ctlReq);
  assert.equal(isControlRequest(ctlReq), true);
  assert.equal(isControlRequest(tcpReq), false, "没打过标的 (视图口) 不是控制请求");
}

// ── 2/3. 假 daemon (真 web-chat 路由挂在 unix socket 与 TCP 视图口) + svr 转发 ──
const dir = mkdtempSync(join(tmpdir(), "web-forward-"));
const cfg: Config = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: dir } });
const setWeb = (patch: Record<string, unknown>): void => { cfg.transports.web = { ...webCfgOf(cfg), ...patch }; };
const WID = uid(3);
const store = openRoomStore(join(dir, "rooms"));
const hub = createRoomHub({
  store, wizardOf: () => ({ target: "chat:wrG#bot", name: "bot" }), nameOf: (w: Who) => w.id, roomLabel: (r) => r, mirror: async () => true,
  live: async () => true, idle: async () => true, activeAt: () => 0, inFlight: () => false, inApproval: () => false, interrupt: async () => undefined, paste: async () => "ok",
});
store.ensure("user:alice", { at: 1, kind: "wecom-dm", by: DAEMON });
hub.write("user:alice", [{ op: "join", at: 2, room: "user:alice", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
let n = 0;
let nowMs = 1_000_000;
const chat = createWebChat({
  cfg: () => cfg, log: pino({ level: "silent" }), now: () => nowMs, rand: (len) => Uint8Array.from({ length: len }, (_, i) => (++n * 29 + i * 11) & 255),
  state: (r) => store.get(r), roomIds: store.ids, write: (r, ops) => { hub.write(r, ops); }, append: (r, d) => hub.append(r, d),
  wizardByUid: (u) => (u === WID ? { uid: u, name: "bot" } : undefined), wizardByNameOrUid: () => ({ uid: WID, name: "bot" }),
  nameOf: (h) => h, isContainer: async () => false, notify: () => undefined, linkOf: () => "http://svr.example:17891/role?id=T",
});
const serve = (control: boolean): Server => createServer((req, res) => {
  if (control) markControlRequest(req); // 与 daemon/http.ts 一样: 按 listener 打标
  const h = chat.routes[`${req.method} ${(req.url ?? "").split("?")[0]}`];
  if (!h) { res.statusCode = 404; res.end("{}"); return; }
  void h(req, res, new URL(req.url ?? "/", "http://x"), undefined as never);
});
const sock = join(dir, "d.sock");
const unixSrv = serve(true);
await new Promise<void>((r) => unixSrv.listen(sock, r));
const tcpSrv = serve(false);
await new Promise<void>((r) => tcpSrv.listen(0, "127.0.0.1", r));
const tcpPort = (tcpSrv.address() as { port: number }).port;

interface Out { status: number; headers: Record<string, string | string[] | undefined>; json: any }
/** 直接打 daemon 的 unix socket (= 控制面) 或 TCP 视图口。 */
const raw = (where: "unix" | "tcp", method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Out> => new Promise((resolve, reject) => {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const req = request({ ...(where === "unix" ? { socketPath: sock } : { host: "127.0.0.1", port: tcpPort }), method, path,
    headers: { host: "svr.example:17891", ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}), ...headers } }, (r) => {
    const cs: Buffer[] = [];
    r.on("data", (c: Buffer) => cs.push(c));
    r.on("end", () => { const t = Buffer.concat(cs).toString(); resolve({ status: r.statusCode ?? 0, headers: r.headers, json: t ? JSON.parse(t) : undefined }); });
  });
  req.on("error", reject);
  if (payload) req.write(payload);
  req.end();
});
const W = { [WEB_CSRF_HEADER]: "1" };
const issueCode = (): string => { nowMs += 7 * 60_000; /* 每签一批隔 7 分钟: 不碰每人每小时 10 批的上限 */ const r = chat.issue({ human: "alice", transport: "wecom" }); if (!r.ok) throw new Error("issue"); return r.short; };
const loginRaw = (where: "unix" | "tcp", headers: Record<string, string> = {}): Promise<Out> => raw(where, "POST", "/api/web/login", { ...W, ...headers }, { code: issueCode() });

// 控制 socket: 转发头里的公网地址被信 → allowPlainHttp 关 403, 开则通过; tailscale / loopback / 没带头都通过
{
  setWeb({ allowPlainHttp: false }); // 新默认是 true, 测 403 门槛要显式收紧
  const pub = await loginRaw("unix", { [CLIENT]: "8.8.8.8" });
  assert.equal(pub.status, 403);
  assert.match(pub.json.reason, /allowPlainHttp/);
  assert.equal((await loginRaw("unix", { [CLIENT]: "100.101.5.5" })).status, 200, "tailscale 通过");
  assert.equal((await loginRaw("unix", { [CLIENT]: "127.0.0.1" })).status, 200, "loopback (svr 前面有同机反代) 通过");
  assert.equal((await loginRaw("unix")).status, 200, "没带头 = 本机进程");
  setWeb({ allowPlainHttp: true });
  assert.equal((await loginRaw("unix", { [CLIENT]: "8.8.8.8" })).status, 200, "allowPlainHttp 开 → 公网明文放行");
  setWeb({ allowPlainHttp: false });
}
// 视图口 TCP: 头一律忽略 —— 浏览器直连时自称 loopback / 公网都不改变判定 (真实对端是 127.0.0.1)
{
  assert.equal((await loginRaw("tcp", { [CLIENT]: "8.8.8.8" })).status, 200, "TCP 来的伪造公网头被忽略 (真实对端 loopback → 通过, 而不是 403)");
  setWeb({ allowPlainHttp: false });
  assert.equal((await loginRaw("tcp", { [CLIENT]: "127.0.0.1" })).status, 200);
}

// svr 转发: 假浏览器请求 (对端地址可控) → forwardWeb → unix socket
const fakeBrowser = async (route: string, o: { peer?: string | undefined; headers?: Record<string, string>; body?: unknown; sockPath?: string } = {}): Promise<Out> => {
  const [method, path] = route.split(" ") as [string, string];
  const payload = o.body === undefined ? "" : JSON.stringify(o.body);
  const req = Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
    method, url: path, headers: { host: "svr.example:17891", ...(payload ? { "content-type": "application/json" } : {}), ...W, ...o.headers },
    socket: { remoteAddress: "peer" in o ? o.peer : "8.8.8.8" },
  }) as unknown as IncomingMessage;
  const chunks: Buffer[] = [];
  let status = 0; let headers: Record<string, string | string[] | undefined> = {};
  const res = Object.assign(new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } }), {
    statusCode: 0, headersSent: false,
    setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
    writeHead(s: number, h?: Record<string, string | string[]>) { status = s; this.statusCode = s; this.headersSent = true; headers = { ...headers, ...(h ?? {}) }; return this; },
  });
  const done = new Promise<void>((r) => res.on("finish", () => r()));
  await forwardWeb(req, res as unknown as ServerResponse, o.sockPath ?? sock);
  if (!res.writableEnded) res.end();
  await done;
  if (!status) status = res.statusCode;
  const t = Buffer.concat(chunks).toString();
  return { status, headers, json: t ? JSON.parse(t) : undefined };
};
{
  // 公网浏览器 + allowPlainHttp 关: 登录 403 (真实地址是转发头带过去的, 不是 svr 的 socket)
  setWeb({ allowPlainHttp: false });
  const code = issueCode();
  const denied = await fakeBrowser("POST /api/web/login", { body: { code } });
  assert.equal(denied.status, 403);
  assert.match(denied.json.reason, /allowPlainHttp/);
  // 浏览器伪造 loopback 头 → 被 svr 盖掉, 仍 403
  assert.equal((await fakeBrowser("POST /api/web/login", { body: { code }, headers: { [CLIENT]: "127.0.0.1" } })).status, 403, "伪造的 WEB_CLIENT 头不起作用");
  // 开 allowPlainHttp: 公网明文登录通过, Set-Cookie 原样带回 (HttpOnly / SameSite / Max-Age 都在)
  setWeb({ allowPlainHttp: true });
  const ok = await fakeBrowser("POST /api/web/login", { body: { code } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.who, { id: "alice", name: "alice", transport: "wecom" });
  const sc = String(ok.headers["set-cookie"]);
  assert.match(sc, /^corps_chat=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800$/);
  const cookie = sc.split(";")[0]!;
  // 带 cookie 的 me / say / open / logout 都转得通
  const me = await fakeBrowser("GET /api/web/me", { headers: { cookie } });
  assert.equal(me.json.ok, true);
  assert.ok(me.json.rooms.includes("user:alice"));
  const say = await fakeBrowser("POST /api/web/say", { headers: { cookie }, body: { room: "user:alice", text: "公网明文也能发", nonce: "f-1" } });
  assert.equal(say.status, 200);
  const row = store.get("user:alice")!.byId.get(say.json.id)!;
  assert.equal(row.via, "web");
  assert.equal(row.text, "公网明文也能发");
  assert.equal((await fakeBrowser("POST /api/web/say", { body: { room: "user:alice", text: "x", nonce: "f-2" } })).status, 401, "没带 cookie → 401 原样回");
  assert.equal((await fakeBrowser("POST /api/web/say", { headers: { cookie, ...{ [WEB_CSRF_HEADER]: "0" } }, body: { room: "user:alice", text: "x", nonce: "f-3" } })).status, 403, "x-corps-web 原样带过去, 被 daemon 拒");
  assert.equal((await fakeBrowser("POST /api/web/say", { headers: { cookie, origin: "https://evil.example" }, body: { room: "user:alice", text: "x", nonce: "f-4" } })).status, 403, "Origin 原样带过去, 与 Host 不符被 daemon 拒");
  assert.equal((await fakeBrowser("POST /api/web/say", { headers: { cookie, origin: "http://svr.example:17891" }, body: { room: "user:alice", text: "同源", nonce: "f-5" } })).status, 200, "同源 Origin 放行 (Host 也是原样带的)");
  assert.equal((await fakeBrowser("POST /api/web/open", { headers: { cookie }, body: { to: "bot" } })).status, 200);
  const out = await fakeBrowser("POST /api/web/logout", { headers: { cookie } });
  assert.equal(out.status, 200);
  assert.match(String(out.headers["set-cookie"]), /Max-Age=0/);
  assert.equal((await fakeBrowser("POST /api/web/say", { headers: { cookie }, body: { room: "user:alice", text: "x", nonce: "f-6" } })).status, 401);
  // svr 前面有同机反代: 对端 loopback + xff 公网 → 门槛按 loopback 放行 (沿用 clientIpOf: 反代自己负责 https)
  setWeb({ allowPlainHttp: false });
  assert.equal((await fakeBrowser("POST /api/web/login", { peer: "127.0.0.1", headers: { "x-forwarded-for": "6.6.6.6", "x-forwarded-proto": "https" }, body: { code: issueCode() } })).status, 200);
  // 门槛 403 面: 非 loopback 的 LAN 地址
  assert.equal((await fakeBrowser("POST /api/web/login", { peer: "192.168.1.20", body: { code: issueCode() } })).status, 403);
  assert.equal((await fakeBrowser("POST /api/web/login", { peer: undefined, body: { code: issueCode() } })).status, 403, "svr 取不到对端 → unknown → 当公网");
  // Secure: 同机 https 反代 (对端 loopback + x-forwarded-proto) 经转发后 daemon 仍能认
  const sec = await fakeBrowser("POST /api/web/login", { peer: "127.0.0.1", headers: { "x-forwarded-proto": "https" }, body: { code: issueCode() } });
  assert.match(String(sec.headers["set-cookie"]), /; Secure$/);
}
// daemon 不在 / socket 不通: me 404 (前端退回只读), 写路由 502
{
  const dead = join(dir, "nope.sock");
  const me = await fakeBrowser("GET /api/web/me", { sockPath: dead });
  assert.equal(me.status, 404);
  assert.equal(me.json.ok, false);
  for (const r of ["POST /api/web/login", "POST /api/web/logout", "POST /api/web/say", "POST /api/web/open", "POST /api/web/upload", "GET /api/web/media"]) {
    assert.equal((await fakeBrowser(r, { sockPath: dead, body: {} })).status, 502, r);
  }
}
// 请求体过大 (> 64KB) → 413, 不转发
assert.equal((await fakeBrowser("POST /api/web/say", { body: { text: "x".repeat(70_000) } })).status, 413);

// ── rolepage 图片 (GET /api/web/media): 账本行 files 引用过的收件箱外真实路径也放行 ──
{
  const rawBuf = (path: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> => new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, method: "GET", path, headers: { host: "svr.example:17891", ...headers } }, (r) => {
      const cs: Buffer[] = [];
      r.on("data", (c: Buffer) => cs.push(c));
      r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(cs) }));
    });
    req.on("error", reject);
    req.end();
  });
  const shots = join(dir, "shots");
  mkdirSync(shots, { recursive: true });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("panel")]);
  const img = join(shots, "panel.png"), other = join(shots, "unreferenced.png");
  writeFileSync(img, png); writeFileSync(other, png);
  symlinkSync(other, join(shots, "link.png"));
  // alice 在 user:alice 是成员; 该 room 一条账本行 files 引用收件箱外的原路径 (与 send_file 落账一致)
  hub.write("user:alice", [{ op: "join", at: 2, room: "user:alice", who: { kind: "human", id: "alice" }, ord: 0, via: "founder", by: DAEMON }]);
  store.ensure("user:bob", { at: 1, kind: "wecom-dm", by: DAEMON });
  hub.write("user:bob", [{ op: "join", at: 2, room: "user:bob", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
  hub.append("user:alice", { author: { kind: "wizard", id: WID }, kind: "file", text: "", origin: "tool", files: [{ path: img, kind: "image", name: "panel.png" }] });
  hub.append("user:bob", { author: { kind: "wizard", id: WID }, kind: "file", text: "", origin: "tool", files: [{ path: other, kind: "image", name: "unreferenced.png" }] });
  const login = await loginRaw("unix");
  assert.equal(login.status, 200);
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const get = (p: string, h: Record<string, string> = { cookie }) => rawBuf("/api/web/media?path=" + encodeURIComponent(p), h);
  assert.equal((await get(img, {})).status, 401, "没登录");
  const ok = await get(img);
  assert.equal(ok.status, 200, "引用过的收件箱外图片: 200");
  assert.equal(ok.headers["content-type"], "image/png");
  assert.deepEqual(ok.body, png, "原样返回文件字节");
  assert.equal((await get(other)).status, 404, "别人 room 引用、alice 看不到的路径: 404");
  assert.equal((await get(join(shots, "link.png"))).status, 404, "指向未引用文件的符号链接: realpath 不在引用里 → 404");
  assert.equal((await get(shots)).status, 404, "目录: 404 (只读单个普通文件)");
  assert.equal((await get(join(shots, "nope.png"))).status, 404, "不存在的路径: 404");
  // 同一条 room 里由人自己发的图片 (作者 = 登录人): 他写的行是 viewScope 的种子, 该 room 整间可见
  store.ensure("user:own", { at: 1, kind: "wecom-dm", by: DAEMON });
  hub.write("user:own", [{ op: "join", at: 2, room: "user:own", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
  const own = join(shots, "own.png"); writeFileSync(own, png);
  hub.append("user:own", { author: { kind: "human", id: "alice" }, kind: "say", text: "", origin: "inbound", files: [{ path: own, kind: "image", name: "own.png" }] });
  assert.equal((await get(own)).status, 200, "人自己发的行引用的文件 (duty 链可见的 room): 200");
}
await Promise.all([new Promise((r) => unixSrv.close(r)), new Promise((r) => tcpSrv.close(r))]);
console.log("web-forward.test.ts ok");
