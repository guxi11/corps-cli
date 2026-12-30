// 开发模式免登录 (transports.web.devNoAuth): 打开后任何来源 (含经 svr 转来的非回环地址) 视同 defaultChat 的人已登录 (免 cookie / 免登录码),
// 读路由允许缺 ?id= 票据 (合成空票据, 只定位不授权); 默认关时行为不变 (401)。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import pino from "pino";
import { ConfigSchema, webCfgOf, type Config } from "../src/shared/config.js";
import { DAEMON, type RoomState, type Who } from "../src/shared/room.js";
import { WEB_CSRF_HEADER } from "../src/shared/brand-ids.js";
import { markControlRequest } from "../src/shared/web-forward.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createWebChat, type WebChat } from "../src/daemon/web-chat.js";
import { createChatRoutes, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailStore, DetailRecord, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import type { RenderNames } from "../src/shared/room.js";
import { createSvrAuthn } from "../src/svr/view-auth.js";
import { H, W, room, say, uid } from "./room-fixture.js";

// ── 1. 配置默认 ──
{
  const c = ConfigSchema.parse({ bot: { botId: "b", secret: "s" } });
  assert.equal(webCfgOf(c).devNoAuth, false, "默认关");
  assert.equal(webCfgOf(ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, transports: { web: { devNoAuth: true } } })).devNoAuth, true);
}

// ── 2. web-chat 路由级 ──
const dir = mkdtempSync(join(tmpdir(), "web-dev-noauth-"));
const cfg: Config = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, defaultChat: "user:alice", wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: dir } });
cfg.transports.web = { ...webCfgOf(cfg) };
const setWeb = (patch: Record<string, unknown>): void => { cfg.transports.web = { ...webCfgOf(cfg), ...patch }; };
const store = openRoomStore(join(dir, "rooms"));
const WID = uid(7);
const wiz: Record<string, { target: string; name: string }> = { [WID]: { target: "chat:wrG#bot", name: "bot" } };
let nowMs = 1_000_000;
const hub = createRoomHub({
  store, now: () => nowMs,
  wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r,
  mirror: async () => true,
  live: async () => true, idle: async () => true, activeAt: () => 0, inFlight: () => false, inApproval: () => false,
  interrupt: async () => undefined, paste: async () => "ok",
});
store.ensure("user:alice", { at: 1, kind: "wecom-dm", by: DAEMON });
hub.write("user:alice", [{ op: "join", at: 2, room: "user:alice", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
const mkChat = (): WebChat => createWebChat({
  cfg: () => cfg, log: pino({ level: "silent" }), now: () => nowMs, rand: (n) => Uint8Array.from({ length: n }, (_, i) => i + 1),
  state: (r): RoomState | undefined => store.get(r), roomIds: store.ids,
  write: (r, ops) => { hub.write(r, ops); }, append: (r, d) => hub.append(r, d),
  wizardByUid: (u) => (wiz[u] ? { uid: u, name: wiz[u]!.name } : undefined),
  wizardByNameOrUid: (q) => { const k = q.replace(/^\./, ""); const e = Object.entries(wiz).find(([u, w]) => u === k || w.name === k); return e ? { uid: e[0], name: e[1].name } : undefined; },
  nameOf: (h) => (h === "alice" ? "爱丽丝" : h),
  isContainer: async () => false, notify: () => undefined, linkOf: () => undefined,
});
const chat = mkChat();
interface Out { status: number; headers: Record<string, string | string[]>; json: any }
const call = async (route: string, o: { remote?: string | undefined; unix?: boolean; headers?: Record<string, string>; body?: unknown } = {}): Promise<Out> => {
  const payload = o.body === undefined ? "" : JSON.stringify(o.body);
  const req = Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
    headers: { host: "127.0.0.1:7788", [WEB_CSRF_HEADER]: "1", ...o.headers },
    socket: { remoteAddress: o.unix ? undefined : (o.remote ?? "127.0.0.1") },
  }) as unknown as IncomingMessage;
  if (o.unix) markControlRequest(req);
  const headers: Record<string, string | string[]> = {};
  let status = 0; let text = "";
  const res = {
    set statusCode(v: number) { status = v; }, get statusCode() { return status; },
    setHeader: (k: string, v: string | string[]) => { headers[k.toLowerCase()] = v; },
    end: (s?: string) => { text = s ?? ""; },
  } as unknown as ServerResponse;
  await chat.routes[route]!(req, res, new URL("http://x/"), undefined as never);
  return { status, headers, json: text ? JSON.parse(text) : undefined };
};
const viewerAt = (o: { remote?: string | undefined; unix?: boolean; headers?: Record<string, string> } = {}): unknown => {
  const req = { headers: o.headers ?? {}, socket: o.unix ? {} : { remoteAddress: o.remote ?? "127.0.0.1" } } as unknown as IncomingMessage;
  if (o.unix) markControlRequest(req);
  return chat.viewerOf(req);
};
const sayBody = { room: "user:alice", text: "dev 里说一句", nonce: "dev-n1" };

// 默认关: 无 cookie 一律照旧
assert.deepEqual((await call("GET /api/web/me")).json, { ok: false }, "默认关: me 不登录");
assert.equal((await call("POST /api/web/say", { body: sayBody })).status, 401, "默认关: 写 401");
assert.equal(viewerAt(), undefined, "默认关: 没有登录人");

// 打开 devNoAuth (热生效): 回环请求自动当 alice 已登录
setWeb({ devNoAuth: true });
assert.equal(viewerAt()?.human, "alice", "回环无 cookie = defaultChat 的人");
assert.equal((viewerAt() as { dev?: boolean })?.dev, true, "带 dev 标记 (读路由据此免票据)");
assert.equal((await call("GET /api/web/me")).json.who?.id, "alice", "me 返回登录人 (前端不再画登录态)");
{
  const r = await call("POST /api/web/say", { body: sayBody });
  assert.equal(r.status, 200, "写路由照常工作, 过全部校验: " + JSON.stringify(r.json));
  assert.equal(store.get("user:alice")!.msgs.at(-1)!.author.id, "alice", "以 defaultChat 的人身份落账");
}

// devNoAuth 打开后不限来源: 非回环 IP / 经 svr 转来的请求 (带客户端地址头) 同样自动登录; 写路由在 devNoAuth 下豁免明文门槛 (CSRF 仍要)
assert.equal((viewerAt({ remote: "10.1.2.3" }) as { human?: string; dev?: boolean })?.human, "alice", "远端 IP 也自动登录");
assert.equal((viewerAt({ unix: true, headers: { "x-corps-web-client": "10.35.24.80" } }) as { human?: string })?.human, "alice", "svr 转来的同样自动登录");
assert.equal((await call("GET /api/web/me", { remote: "10.35.24.80" })).json.who?.id, "alice", "svr 路径的 /api/web/me 也返回登录人");
setWeb({ allowPlainHttp: false });
{
  const r = await call("POST /api/web/say", { remote: "10.35.24.80", body: { ...sayBody, nonce: "dev-n2" } });
  assert.equal(r.status, 200, "devNoAuth 下开发地址的写也放行 (明文门槛豁免): " + JSON.stringify(r.json));
  const nocs = await call("POST /api/web/say", { remote: "10.35.24.80", headers: { [WEB_CSRF_HEADER]: "0" }, body: { ...sayBody, nonce: "dev-n3" } });
  assert.equal(nocs.status, 403, "CSRF 照旧要");
}
// 关掉 devNoAuth: 远端 / svr 路径回到原行为
setWeb({ devNoAuth: false });
assert.equal(viewerAt({ remote: "10.1.2.3" }), undefined);
assert.deepEqual((await call("GET /api/web/me", { remote: "10.35.24.80" })).json, { ok: false });
assert.equal((await call("POST /api/web/say", { remote: "10.35.24.80", body: { ...sayBody, nonce: "dev-n4" } })).status, 403, "默认关: 局域网明文仍被传输门槛挡");
setWeb({ allowPlainHttp: true });
assert.equal((await call("POST /api/web/say", { remote: "10.35.24.80", body: { ...sayBody, nonce: "dev-n5" } })).status, 401, "默认关: 放行明文后仍要登录");
setWeb({ allowPlainHttp: false });
setWeb({ devNoAuth: true });
setWeb({ enabled: false });
assert.equal(viewerAt(), undefined, "web 接入点关了 = 没有自动登录");
setWeb({ enabled: true });
setWeb({ devNoAuth: false });
assert.equal(viewerAt(), undefined, "关回 devNoAuth = 恢复原样");

// defaultChat 不是 user principal 时退回 allowFrom 里第一个能当签发人的人; 放行名单空 = 无自动登录
{
  const savedAllow = cfg.wrc.allowFrom;
  cfg.defaultChat = "chat:wrG";
  cfg.wrc.allowFrom = [];
  cfg.transports.feishu = { appId: "a", appSecret: "s", allowFrom: ["feishu:ou_1"] };
  setWeb({ devNoAuth: true });
  assert.deepEqual(viewerAt(), { human: "feishu:ou_1", transport: "feishu", dev: true });
  cfg.defaultChat = "user:alice";
  cfg.wrc.allowFrom = savedAllow;
  delete cfg.transports.feishu;
  setWeb({ devNoAuth: false });
}

// ── 2b. svr 路径: daemon 的 /web/who 在 devNoAuth 下对无 cookie 的 svr 转发请求回 dev:true, svr 的 authn 原样透传 ──
{
  const sock = join(dir, "who.sock");
  const srv = createServer((req, res) => {
    markControlRequest(req); // 模拟 daemon 控制 socket listener 的打标
    void chat.whoRoute(req, res, new URL("http://x/"), undefined as never);
  });
  await new Promise<void>((r) => srv.listen(sock, r));
  const req = (o: { cookie?: string; peer?: string } = {}) => ({ headers: o.cookie ? { cookie: o.cookie } : {}, socket: { remoteAddress: o.peer ?? "10.35.24.80" } }) as unknown as IncomingMessage;
  const authn = createSvrAuthn(sock);
  setWeb({ devNoAuth: false });
  assert.equal(await authn(req()), undefined, "devNoAuth 关: 无 cookie 经 svr 仍无登录人");
  setWeb({ devNoAuth: true });
  assert.deepEqual(await authn(req()), { who: { kind: "human", id: "alice" }, dev: true }, "devNoAuth 开: svr 无 cookie 自动登录 (dev:true 透传)");
  await new Promise<void>((r) => srv.close(() => r()));
  setWeb({ devNoAuth: false });
}

// ── 3. 读路由 (chat-http): dev 登录人免 ?id= 票据; 非 dev 缺票据仍 404 ──
{
  const A = W(uid(1)), H1 = H("alice");
  const G = room("chat:wrG", [A, H1]);
  say(G, { author: H1, kind: "say", text: "hi", origin: "inbound" });
  const now = Date.now();
  const recs: DetailRecord[] = [{ kind: "turn", id: "t1", createdAt: now - 1000, updatedAt: now, closed: true, target: "chat:wrG#guide", sessionId: "s1", userQuery: "hi", items: [] } as unknown as TurnDetailRecord];
  const ds = { get: (id: string) => recs.find((r) => r.id === id), list: () => recs } as unknown as DetailStore;
  const NAMES: RenderNames = { nameOf: (w) => (w.kind === "human" ? w.id : "a"), roomLabel: (r) => r };
  const facts: WorldFacts = {
    wizards: [{ target: "chat:wrG#guide", name: "a", uid: A.id, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy: false, alive: true, lastActivity: now - 100, summary: "" }],
    rooms: buildRoomFacts([G], NAMES), plans: [], schedules: [], chatNames: { "chat:wrG": "群G" }, names: { [A.id]: "a", alice: "alice" }, humanNames: {},
  };
  const rooms = { ids: () => [G.id], get: (id: string) => (id === G.id ? G : undefined) };
  const get = (h: SimpleHandler, query: string, req: IncomingMessage): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
    let status = 200;
    const res = { set statusCode(v: number) { status = v; }, get statusCode() { return status; }, setHeader() {}, end: (b: string) => { try { resolve({ status, body: JSON.parse(b) }); } catch (e) { reject(e); } } } as unknown as ServerResponse;
    h(req, res, new URL("http://x/?" + query));
  });
  const reqOf = (r: IncomingMessage = { headers: {} } as IncomingMessage): IncomingMessage => r;
  // 非 dev 登录人: 无 id → 404 NOT_FOUND (原行为不变)
  {
    const routes = createChatRoutes(ds, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "alice" } }) });
    const r = await get(routes.world, "", reqOf());
    assert.equal(r.status, 404, "非 dev 缺 ?id= 仍 404");
    const r2 = await get(routes.world, "id=t1", reqOf());
    assert.equal(r2.status, 200, "非 dev 带有效票据照旧");
  }
  // dev 登录人: 无 id / 失效 id 合成空票据, 数据照给 (可见范围仍按 alice 裁)
  {
    const routes = createChatRoutes(ds, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "alice" }, dev: true }) });
    for (const q of ["", "id=stale-does-not-exist"]) {
      const r = await get(routes.world, q, reqOf());
      assert.equal(r.status, 200, `dev 免票据 (${q || "无 id"}): ` + JSON.stringify(r.body).slice(0, 120));
      assert.ok(r.body.ok && r.body.rooms.some((x: { id: string }) => x.id === "chat:wrG"), "照样只给登录人可见的 room");
      const rr = await get(routes.room, `room=chat:wrG&${q}`, reqOf());
      assert.equal(rr.status, 200, "room 路由同样免票据");
    }
  }
}

rmSync(dir, { recursive: true, force: true });
console.log("web-dev-noauth ok");
