// web 传输 + chat 写入口 (契约 docs/design/web-transport.md §2 §3 §4 §5 §7):
//   1. room-kind / registry / mirrors / config: `web:` 永远不落到企微; via:"web" 的人话才镜像
//   2. 路由级 (真 hub + 真 room store, 假 req/res 直调 handler): 401 / 403 / 429 / 登录 / 落行 / 去重 / 移出 allowFrom 作废会话 / 传输门槛 / 重载后会话仍在
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import pino from "pino";
import { ConfigSchema, webCfgOf, type Config } from "../src/shared/config.js";
import { instanceCfgOf } from "../src/shared/instance-policy.js";
import { classifyRoom } from "../src/shared/room-class.js";
import { isBoundId, kindOf, kindOfId, transportOfRoomId } from "../src/shared/room-kind.js";
import { DAEMON, mirrors, type MsgRow, type RoomState, type Who } from "../src/shared/room.js";
import { isWebRoom, parseWebRoom, webRoomId } from "../src/shared/web-room.js";
import { createWebTransport, WEB_CAPS } from "../src/daemon/transport/web/index.js";
import { createTransportRegistry } from "../src/daemon/transports.js";
import { capsProblems } from "../src/shared/transport.js";
import { endpointViews } from "../src/shared/transport-view.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createWebChat, webMonitorEvictOps, type StewardGroup, type WebChat } from "../src/daemon/web-chat.js";
import { renameRoomAsSystem } from "../src/daemon/room-rename.js";
import { markControlRequest } from "../src/shared/web-forward.js";
import { VIEW_ROUTES } from "../src/daemon/http.js";
import { WEB_WRITE_ROUTES } from "../src/shared/web-auth.js";
import { WEB_COOKIE, WEB_CSRF_HEADER } from "../src/shared/brand-ids.js";
import { createFakeTransport } from "./support/fake-transport.js";
import { uid } from "./room-fixture.js";

// ── 1. kind / 传输 / registry ───────────────────────────────────────────
const WID = uid(7);
const wroom = webRoomId("alice", WID);
assert.equal(wroom, `web:alice|${WID}`);
assert.equal(transportOfRoomId(wroom), "web", "web: 不能落到企微兜底");
assert.equal(kindOfId(wroom), "direct");
assert.equal(kindOf(wroom, "wecom-dm"), "direct");
assert.ok(isBoundId(wroom));
assert.deepEqual(classifyRoom(wroom, "wecom-dm"), { kind: "direct", transport: "web", kindLabel: "web 会话", kindShort: "单聊" });
for (const h of ["alice", "feishu:ou_x", "名字", "x".repeat(50)]) assert.deepEqual(parseWebRoom(webRoomId(h, WID)), { human: h, wizardUid: WID });
assert.ok(isWebRoom(wroom) && !isWebRoom("chat:wr1") && !isWebRoom("user:web"));
// 原有 id 的传输归属不被带偏
assert.equal(transportOfRoomId("chat:wr1"), "wecom");
assert.equal(transportOfRoomId("feishu:chat:oc_1"), "feishu");
assert.equal(transportOfRoomId("dm:a|b"), undefined);

assert.deepEqual(capsProblems(WEB_CAPS), []);
{
  const web = createWebTransport();
  assert.equal(web.id, "web");
  assert.ok(web.owns(wroom) && !web.owns("chat:wr1") && !web.owns("feishu:chat:oc_1"));
  assert.deepEqual(web.addrOf(wroom), { kind: "direct", chat: wroom });
  assert.equal(web.addrOf("chat:wr1"), undefined);
  assert.equal(web.roomOf(web.addrOf(wroom)!), wroom, "addrOf / roomOf 互逆");
  assert.deepEqual(await web.send({ kind: "direct", chat: wroom }, { md: "x" }), { ok: true });
  // registry: 有企微兜底的情形下, web: 也必须是 web 适配器而不是企微
  const reg = createTransportRegistry();
  const fake = createFakeTransport({ id: "feishu" });
  reg.register(fake.transport);
  reg.register(web);
  assert.equal(reg.of(wroom)?.id, "web");
  assert.equal(reg.of("feishu:chat:oc_1")?.id, "feishu", "别的传输不受影响");
  assert.deepEqual(await reg.send(wroom, { md: "hi" }), { ok: true });
  assert.equal(fake.outbox.length, 0, "web room 的出站不会漏到别的传输");
  // 没有企微实例时 web 仍认领 (无条件注册)
  const reg2 = createTransportRegistry();
  reg2.register(web);
  assert.equal(reg2.of(wroom)?.id, "web");
  assert.equal(reg2.of("chat:wr1"), undefined, "无企微 → 旧 id 无传输 (不会被 web 误收)");
}

// ── mirrors: via:"web" 的人话镜像, 普通 inbound 不 ──
const row = (over: Partial<MsgRow>): MsgRow => ({
  op: "msg", at: 1, room: "chat:wr1", id: "r.1", seq: 1, author: { kind: "human", id: "alice" }, ord: 1, speak: "free", kind: "say", text: "hi", wake: [], origin: "inbound", ...over,
} as MsgRow);
assert.equal(mirrors(row({})), false, "普通 inbound 不回发");
assert.equal(mirrors(row({ via: "web" })), true, "web 来的人话由 bot 代发");
assert.equal(mirrors(row({ via: "web", text: "  " })), false, "空正文仍不出站");
assert.equal(mirrors(row({ via: "web", room: "dm:a|b" })), false, "未绑定 room 不镜像");
assert.equal(mirrors(row({ via: "web", origin: "migrate" })), false);
assert.equal(mirrors(row({ origin: "tool", author: { kind: "wizard", id: WID } })), true, "wizard 行照旧");
assert.equal(mirrors(row({ origin: "inbound", kind: "trigger", via: "web" })), false, "trigger 不镜像");

// ── 配置 ──
const mkCfg = (dir: string, allow: string[] = ["user:alice"]): Config =>
  ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: allow }, daemon: { stateDir: dir } });
{
  const c = mkCfg("/tmp/x");
  assert.equal(c.transports.web, undefined, "没写这一节: 配置形状与老版本一字不变");
  assert.deepEqual(webCfgOf(c), { enabled: true, sessionDays: 7, allowPlainHttp: true, linkCode: true, autoLoginLink: true, perMinute: 20, devNoAuth: false });
  assert.equal(instanceCfgOf(c, "web"), undefined, "web 没有自己的 allowFrom / approvers");
  assert.equal(webCfgOf(ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, transports: { web: { perMinute: 5 } } })).perMinute, 5);
  assert.equal(webCfgOf(ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, transports: { web: { perMinute: 5 } } })).enabled, true, "部分节: 其余取默认");
  assert.throws(() => ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, transports: { web: { sessionDays: 0 } } }));
}

// ── 2. 路由级 ───────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "web-transport-"));
const cfg = mkCfg(dir);
const store = openRoomStore(join(dir, "rooms"));
const wiz: Record<string, { target: string; name: string }> = { [WID]: { target: "chat:wrG#bot", name: "bot" } };
let nowMs = 1_000_000;
const mirrored: MsgRow[] = [];
const pasted: string[] = [];
const hub = createRoomHub({
  store, now: () => nowMs,
  wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r,
  mirror: async (r) => { mirrored.push(r); return true; },
  live: async () => true, idle: async () => true, activeAt: () => 0, inFlight: () => false, inApproval: () => false,
  interrupt: async () => undefined,
  paste: async (_t, text) => { pasted.push(text); return "ok"; },
});
// 一个 alice 说过话的企微群, 与她的单聊
store.ensure("chat:wrG", { at: 1, kind: "wecom-group", by: DAEMON });
hub.write("chat:wrG", [{ op: "join", at: 2, room: "chat:wrG", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
hub.append("chat:wrG", { author: { kind: "human", id: "alice" }, kind: "say", text: "先说一句", origin: "inbound", ext: "wecom-msg-1" });
store.ensure("chat:wrOther", { at: 1, kind: "wecom-group", by: DAEMON }); // alice 没说过话的群
hub.write("chat:wrOther", [{ op: "join", at: 2, room: "chat:wrOther", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
store.ensure("user:alice", { at: 1, kind: "wecom-dm", by: DAEMON });
hub.write("user:alice", [{ op: "join", at: 2, room: "user:alice", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
store.ensure("dm:a|b", { at: 1, kind: "dm", by: DAEMON });
const notified: string[] = [];
let stewardGroups: StewardGroup[] | undefined;
let createStewardDep: ((human: string, steward: string) => { ok: true; uid: string; name: string; target: string } | { ok: false; status: number; reason: string }) | undefined;
let pushFactsDep: (() => Promise<unknown>) | undefined;
const bytesSeq = (() => { let n = 0; return (len: number): Uint8Array => Uint8Array.from({ length: len }, (_, i) => (++n * 31 + i * 7) & 255); })();
const mkChat = (): WebChat => createWebChat({
  cfg: () => cfg, log: pino({ level: "silent" }), now: () => nowMs, rand: bytesSeq,
  state: (r): RoomState | undefined => store.get(r), roomIds: store.ids,
  write: (r, ops) => { hub.write(r, ops); }, append: (r, d) => hub.append(r, d),
  renameRoom: (room, rawName, by) => renameRoomAsSystem({
    state: (r) => store.get(r), label: (r) => store.get(r)?.title || r, now: () => nowMs,
    write: (r, ops) => { hub.write(r, ops); }, systemSay: (r, o) => hub.systemSay(r, o),
  }, room, rawName, by),
  wizardByUid: (u) => (wiz[u] ? { uid: u, name: wiz[u]!.name } : undefined),
  wizardByNameOrUid: (q) => { const k = q.replace(/^\./, ""); const e = Object.entries(wiz).find(([u, w]) => u === k || w.name === k); return e ? { uid: e[0], name: e[1].name } : undefined; },
  nameOf: (h) => (h === "alice" ? "爱丽丝" : h),
  isContainer: async (r) => r === "chat:wrContainer",
  notify: (i, md) => { notified.push(i.human + ": " + md); },
  linkOf: () => "http://127.0.0.1:7788/role?id=TICKET",
  ...(stewardGroups ? { stewards: () => stewardGroups! } : {}),
  ...(createStewardDep ? { createSteward: createStewardDep } : {}),
  ...(pushFactsDep ? { pushFacts: pushFactsDep } : {}),
});
/** transports.web 是可选节: 测试里整节替换 (webCfgOf 每次现读, 与热配置同路径)。 */
const setWeb = (patch: Record<string, unknown>): void => { cfg.transports.web = { ...webCfgOf(cfg), ...patch }; };
let chat = mkChat();

interface Out { status: number; headers: Record<string, string | string[]>; json: any }
const call = async (route: string, o: { remote?: string | undefined; unix?: boolean; headers?: Record<string, string>; body?: unknown; csrf?: boolean } = {}): Promise<Out> => {
  const payload = o.body === undefined ? "" : JSON.stringify(o.body);
  const req = Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
    url: route,
    headers: { host: "127.0.0.1:7788", ...(o.csrf === false ? {} : { [WEB_CSRF_HEADER]: "1" }), ...o.headers },
    socket: { remoteAddress: o.unix ? undefined : (o.remote ?? "127.0.0.1") },
  }) as unknown as IncomingMessage;
  if (o.unix) markControlRequest(req); // 控制 socket = 按 listener 打标 (daemon/http.ts)
  const headers: Record<string, string | string[]> = {};
  let status = 0; let text = "";
  const res = {
    set statusCode(v: number) { status = v; }, get statusCode() { return status; },
    setHeader: (k: string, v: string | string[]) => { headers[k.toLowerCase()] = v; },
    end: (s?: string) => { text = s ?? ""; },
  } as unknown as ServerResponse;
  await chat.routes[route.split("?")[0]!]!(req, res, new URL(route, "http://x/"), undefined as never);
  return { status, headers, json: text ? JSON.parse(text) : undefined };
};
const alice = { human: "alice", transport: "wecom" };
const cookieOf = (o: Out): string => String(o.headers["set-cookie"]).split(";")[0]!;
const login = async (code: string, more: Parameters<typeof call>[1] = {}): Promise<Out> => call("POST /api/web/login", { body: { code }, ...more });
const sayAs = (cookie: string, body: object, more: Parameters<typeof call>[1] = {}): Promise<Out> =>
  call("POST /api/web/say", { headers: { cookie }, body, ...more });

// 路由面: 五条都在白名单里, 且 svr 不会注册 (这里只验视图白名单)
for (const k of WEB_WRITE_ROUTES) assert.ok(VIEW_ROUTES.has(k), k + " 在视图白名单");
assert.ok(!VIEW_ROUTES.has("POST /web/code"), "签发只在控制面");
assert.deepEqual(Object.keys(chat.routes).sort(), [...WEB_WRITE_ROUTES].sort());

// 无会话: me 200 {ok:false}; 写路由 401
assert.deepEqual((await call("GET /api/web/me")).json, { ok: false });
assert.equal((await sayAs("", { room: "user:alice", text: "x", nonce: "n0" })).status, 401, "只读票据持有者无 cookie → 401");
assert.equal((await call("POST /api/web/open", { body: { to: "bot" } })).status, 401);
// CSRF / 来源
assert.equal((await sayAs("", { room: "user:alice", text: "x", nonce: "n0" }, { csrf: false })).status, 403, "缺 x-corps-web");
assert.equal((await sayAs("", { room: "user:alice", text: "x", nonce: "n0" }, { headers: { origin: "https://evil.example" } })).status, 403, "错 Origin");
assert.equal((await login("ZZZZZ-ZZZZZ", { csrf: false })).status, 403, "login 也要 CSRF 头");
assert.equal(WEB_CSRF_HEADER, "x-corps-web");
assert.equal(WEB_COOKIE, "corps_chat");

// 签发前提 ⚑1: 不在 allowFrom 的人拿不到码
const nobody = chat.issue({ human: "mallory", transport: "wecom" });
assert.ok(!nobody.ok && nobody.status === 403);
// 只靠群放行的人也拿不到
cfg.wrc.allowFrom.push("chat:wrG");
assert.ok(!chat.issue({ human: "bob", transport: "wecom" }).ok);
cfg.wrc.allowFrom.pop();

// 登录: 错码 401 (统一文案); 对码 200 + cookie 属性
const bad = await login("AAAAA-AAAAA");
assert.equal(bad.status, 401);
const issued = chat.issue(alice);
assert.ok(issued.ok);
if (!issued.ok) throw new Error("unreachable");
assert.equal(issued.host, "127.0.0.1:7788");
assert.equal(issued.expiresAt, nowMs + 5 * 60_000);
const bad2 = await login(issued.short.slice(0, 9) + (issued.short.endsWith("A") ? "B" : "A"));
assert.equal(bad2.status, 401);
assert.deepEqual(bad2.json, bad.json, "错码 / 过期 / 已用: 同一个文案");
const ok = await login(issued.short.toLowerCase());
assert.equal(ok.status, 200);
assert.deepEqual(ok.json.who, { id: "alice", name: "爱丽丝", transport: "wecom" });
const setCookie = String(ok.headers["set-cookie"]);
assert.ok(setCookie.startsWith(WEB_COOKIE + "="));
assert.match(setCookie, /^[a-z]+_chat=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800$/);
assert.ok(!/Secure/.test(setCookie), "明文 loopback 不带 Secure");
const cookie = cookieOf(ok);
assert.equal((await login(issued.short)).status, 401, "一次性: 再兑失败");
assert.equal((await login(issued.long)).status, 401, "同批长码也已作废");
// 经 https 反代时带 Secure
{
  const i2 = chat.issue(alice);
  if (!i2.ok) throw new Error("issue");
  const viaProxy = await login(i2.long, { headers: { "x-forwarded-proto": "https" } });
  assert.equal(viaProxy.status, 200, "长码同样可兑");
  assert.match(String(viaProxy.headers["set-cookie"]), /; Secure$/);
  await call("POST /api/web/logout", { headers: { cookie: cookieOf(viaProxy) } });
}

// sessions.json: 0600 / 目录 0700 / 只存 hash
{
  const f = join(dir, "web", "sessions.json");
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "web")).mode & 0o777, 0o700);
  const raw = readFileSync(f, "utf8");
  assert.ok(!raw.includes(cookie.split("=")[1]!), "盘上不存 cookie 原文");
  assert.match(raw, /"hash":"[0-9a-f]{64}"/);
}

// me: 本人单聊 + 说过话的群 (没说过的群 / dm 不在)
const me = await call("GET /api/web/me", { headers: { cookie } });
assert.equal(me.json.ok, true);
assert.deepEqual(me.json.who, { id: "alice", name: "爱丽丝", transport: "wecom" });
assert.deepEqual([...me.json.rooms].sort(), ["chat:wrG", "user:alice"]);
assert.equal(me.json.anyAgent, true);
assert.equal(me.json.perMinute, 20);

// 读路由的登录人 (rolepage / svr 的 GET /web/who): 同一张会话表; 无会话 / 无效 cookie / 总开关关了 = 没有登录人
{
  const viewer = (c: string) => chat.viewerOf({ headers: c ? { cookie: c } : {} } as IncomingMessage);
  assert.deepEqual(viewer(cookie), { human: "alice", transport: "wecom" });
  assert.equal(viewer(""), undefined);
  assert.equal(viewer(`${WEB_COOKIE}=bogus`), undefined);
  const whoCall = (c: string): { status: number; json: any } => {
    let text = ""; let status = 0;
    const res = { set statusCode(v: number) { status = v; }, get statusCode() { return status; }, setHeader() {}, end: (b?: string) => { text = b ?? ""; } } as unknown as ServerResponse;
    void chat.whoRoute({ headers: c ? { cookie: c } : {} } as IncomingMessage, res, new URL("http://x/"), undefined as never);
    return { status, json: JSON.parse(text) };
  };
  assert.deepEqual(whoCall(cookie).json, { ok: true, who: { human: "alice", transport: "wecom" } });
  assert.deepEqual(whoCall("").json, { ok: false });
  setWeb({ enabled: false });
  assert.equal(viewer(cookie), undefined, "web 接入点关了 = 读路由也没有登录人");
  setWeb({ enabled: true });
  assert.deepEqual(viewer(cookie), { human: "alice", transport: "wecom" });
}

// open: 任一 wizard 的 1:1 (名字带点也认); 幂等; 不存在 404
const o1 = await call("POST /api/web/open", { headers: { cookie }, body: { to: ".bot" } });
assert.equal(o1.status, 200);
assert.equal(o1.json.room, wroom);
assert.equal(store.get(wroom)!.title, undefined, "新 web 1:1 room 的 open 不再写占位 title");
assert.deepEqual([...store.get(wroom)!.members.keys()].sort(), ["human:alice", "wizard:" + WID]);
const o2 = await call("POST /api/web/open", { headers: { cookie }, body: { to: WID } });
assert.equal(o2.json.room, wroom, "按 uid 也行, 幂等");
assert.equal(store.get(wroom)!.seq, 0, "再 open 不多写行");
assert.equal((await call("POST /api/web/open", { headers: { cookie }, body: { to: "ghost" } })).status, 404);

// room 改名 (人侧): 不要求是成员 / 不建 dm; 以系统身份在目标 room 写「旧名 → 新名」; 不可见 room 403
{
  assert.equal((await call("POST /api/web/room/rename", { body: { room: "chat:wrG", name: "x" } })).status, 401, "无会话 401");
  // 子 room: alice 不是成员, 只在 duty 链里可见 (for 指向她在 chat:wrG 的那句话)
  const humanRow = store.get("chat:wrG")!.msgs.find((m) => m.author.kind === "human" && m.author.id === "alice")!;
  store.ensure("adhoc:sub12345", { at: 1, kind: "adhoc", by: DAEMON });
  hub.write("adhoc:sub12345", [{ op: "join", at: 2, room: "adhoc:sub12345", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
  hub.append("adhoc:sub12345", { author: { kind: "wizard", id: WID }, kind: "say", text: "子对话", origin: "tool", for: humanRow.id });
  assert.ok(!store.get("adhoc:sub12345")!.members.has("human:alice"), "alice 不是子 room 成员");
  const beforeIds = store.ids().length;
  const rn = await call("POST /api/web/room/rename", { headers: { cookie }, body: { room: "adhoc:sub12345", name: "  账单   迁移  " } });
  assert.equal(rn.status, 200);
  assert.equal(rn.json.ok, true);
  assert.equal(rn.json.name, "账单 迁移");
  assert.equal(store.get("adhoc:sub12345")!.title, "账单 迁移");
  const sys = store.get("adhoc:sub12345")!.msgs.at(-1)!;
  assert.equal(sys.kind, "system");
  assert.equal(sys.author.kind, "daemon");
  assert.equal(sys.sys, "rename");
  assert.match(sys.text, /adhoc:sub12345.*→.*账单 迁移/);
  assert.equal(store.ids().length, beforeIds, "改名不建任何 dm / web 对话");
  // 清除名字: 空串 → 系统消息「→ (清空)」
  const cl = await call("POST /api/web/room/rename", { headers: { cookie }, body: { room: "adhoc:sub12345", name: "" } });
  assert.equal(cl.status, 200);
  assert.equal(cl.json.cleared, true);
  assert.equal(store.get("adhoc:sub12345")!.title, undefined);
  assert.match(store.get("adhoc:sub12345")!.msgs.at(-1)!.text, /账单 迁移.*→.*清空/);
  // 无变化: 不写行
  const seq0 = store.get("adhoc:sub12345")!.seq;
  const same = await call("POST /api/web/room/rename", { headers: { cookie }, body: { room: "adhoc:sub12345", name: "" } });
  assert.equal(same.json.changed, false);
  assert.equal(store.get("adhoc:sub12345")!.seq, seq0);
  // 不可见 room 403
  const fin = await call("POST /api/web/room/rename", { headers: { cookie }, body: { room: "chat:wrOther", name: "不该改" } });
  assert.equal(fin.status, 403);
  assert.equal(store.get("chat:wrOther")!.title, undefined);
  // 名字太长 400
  const long = await call("POST /api/web/room/rename", { headers: { cookie }, body: { room: "chat:wrG", name: "x".repeat(61) } });
  assert.equal(long.status, 400);
}

// stewards: 无会话 401 / web 关 403 / 缺省 dep 空数组 / 成功返回领主列表; 按 steward 建新副本 open 并建本地 web room 且不外发
{
  assert.equal((await call("GET /api/web/stewards")).status, 401, "无会话 401");
  assert.deepEqual((await call("GET /api/web/stewards", { headers: { cookie } })).json, { ok: true, stewards: [] }, "不传 dep → 空数组");
  setWeb({ enabled: false });
  assert.equal((await call("GET /api/web/stewards", { headers: { cookie } })).status, 403, "web 关 403");
  assert.equal((await call("GET /api/web/stewards")).status, 403, "web 关先于会话判定");
  setWeb({ enabled: true });

  const IID = uid(12), IID2 = uid(13), IID3 = uid(14);
  wiz[IID] = { target: "chat:wrInst#lead-1", name: "lead-1" };
  wiz[IID2] = { target: "chat:wrInst#lead-2", name: "lead-2" };
  stewardGroups = [
    { id: "cls-lead", name: "lead", workspace: "/w/lead", description: "lead desc" },
    { id: "cls-empty", name: "empty", workspace: "/w/empty", description: "" },
  ];
  const made: string[] = [];
  createStewardDep = (human, ref) => {
    made.push(human + ":" + ref);
    if (ref !== "cls-lead" && ref !== "lead") return { ok: false, status: 404, reason: "名册里没有这个领主" };
    wiz[IID3] = { target: "user:alice#lead-3", name: "lead-3" };
    return { ok: true, uid: IID3, name: "lead-3", target: "user:alice#lead-3" };
  };
  // 名册现推 (给 svr): 只在新建副本时调, 并且回包前等它落定 (推送挂着也只等有限时长, 见 FACTS_PUSH_WAIT_MS)
  const pushes: string[] = [];
  pushFactsDep = () => new Promise((r) => setTimeout(() => { pushes.push("done"); r(true); }, 30));
  chat = mkChat();
  const sres = await call("GET /api/web/stewards", { headers: { cookie } });
  assert.equal(sres.status, 200);
  assert.deepEqual(sres.json, { ok: true, stewards: stewardGroups });
  // 按分身 uid open: 建 web:<human>|<uid> 1:1 room, 幂等, 不镜像 / 不同步到其他接入点 / 不多写行
  const idsBefore = new Set(store.ids());
  const mirroredBefore = mirrored.length;
  const instRoom = webRoomId("alice", IID);
  const oi = await call("POST /api/web/open", { headers: { cookie }, body: { to: IID } });
  assert.equal(oi.status, 200);
  assert.equal(oi.json.room, instRoom);
  assert.deepEqual(store.ids().filter((id) => !idsBefore.has(id)), [instRoom], "只新建这一间 web room");
  assert.deepEqual([...store.get(instRoom)!.members.keys()].sort(), ["human:alice", "wizard:" + IID]);
  assert.equal(store.get(instRoom)!.seq, 0, "open 不写额外行");
  assert.equal(mirrored.length, mirroredBefore, "没有镜像到其他传输");
  assert.equal((await call("POST /api/web/open", { headers: { cookie }, body: { to: "lead-2" } })).json.room, webRoomId("alice", IID2), "分身名也认");
  // 按领主建新副本: 走 createSteward 拿新 uid, 建它自己的 web room, 回包带新副本信息; 不镜像
  const copyRoom = webRoomId("alice", IID3);
  const oc = await call("POST /api/web/open", { headers: { cookie }, body: { steward: "cls-lead" } });
  assert.equal(oc.status, 200);
  assert.equal(oc.json.room, copyRoom);
  assert.deepEqual(oc.json.wizard, { uid: IID3, name: "lead-3", target: "user:alice#lead-3" });
  assert.deepEqual(made, ["alice:cls-lead"]);
  assert.deepEqual(pushes, ["done"], "新建副本: 回包前名册已推完 (按 to open 已有成员不推)");
  assert.deepEqual([...store.get(copyRoom)!.members.keys()].sort(), ["human:alice", "wizard:" + IID3]);
  assert.equal(store.get(copyRoom)!.seq, 0, "open 不写额外行");
  assert.equal(mirrored.length, mirroredBefore, "没有镜像到其他传输");
  // 领主名也认; 不认识的领主 → 404; 缺 dep → 404; 缺 to 与 steward → 400
  const oc2 = await call("POST /api/web/open", { headers: { cookie }, body: { steward: "lead" } });
  assert.equal(oc2.status, 200);
  assert.equal(oc2.json.room, copyRoom);
  assert.deepEqual(made, ["alice:cls-lead", "alice:lead"]);
  assert.equal((await call("POST /api/web/open", { headers: { cookie }, body: { steward: "ghost" } })).status, 404);
  assert.equal((await call("POST /api/web/open", { headers: { cookie }, body: {} })).status, 400);
  assert.equal(pushes.length, 2, "认不出的领主 / 缺参数不推");
  // 推送失败不影响 open
  pushFactsDep = () => Promise.reject(new Error("svr down"));
  chat = mkChat();
  assert.equal((await call("POST /api/web/open", { headers: { cookie }, body: { steward: "lead" } })).status, 200, "推送失败照常回包");
  pushFactsDep = undefined;
  createStewardDep = undefined;
  stewardGroups = undefined;
  chat = mkChat();
  assert.equal((await call("POST /api/web/open", { headers: { cookie }, body: { steward: "lead" } })).status, 404, "缺 createSteward dep → 404");
}

// seen (查看者未读游标): 401 / 403 / GET 空 / POST 存并 clamp 到 room.seq / 只增不减 / 落盘跨实例
{
  const g0 = await call("GET /api/web/seen", { headers: { cookie } });
  assert.equal(g0.status, 200);
  assert.deepEqual(g0.json, { ok: true, seen: {} }, "初始没有游标");
  assert.equal((await call("GET /api/web/seen")).status, 401, "无会话 401");
  setWeb({ enabled: false });
  assert.equal((await call("GET /api/web/seen", { headers: { cookie } })).status, 403, "web 关 403");
  setWeb({ enabled: true });
  const roomSeq = store.get("chat:wrG")!.seq;
  assert.ok(roomSeq >= 1, "chat:wrG 有消息");
  const p1 = await call("POST /api/web/seen", { headers: { cookie }, body: { room: "chat:wrG", seq: roomSeq + 99 } });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.seen["chat:wrG"], roomSeq, "clamp 到 room 当前 seq");
  const p2 = await call("POST /api/web/seen", { headers: { cookie }, body: { room: "chat:wrG", seq: 0 } });
  assert.equal(p2.json.seen["chat:wrG"], roomSeq, "游标只增不减");
  assert.equal((await call("POST /api/web/seen", { headers: { cookie }, body: { room: "chat:ghost", seq: 1 } })).status, 404, "room 不存在 404");
  assert.equal((await call("POST /api/web/seen", { headers: { cookie }, body: { room: "chat:wrG", seq: -1 } })).status, 400, "非法 seq 400");
  assert.equal((await call("POST /api/web/seen", { body: { room: "chat:wrG", seq: 1 } })).status, 401);
  assert.equal((await call("POST /api/web/seen", { headers: { cookie }, body: { room: "chat:wrG", seq: 1 }, csrf: false })).status, 403, "缺 x-corps-web");
  chat = mkChat();   // 重建实例 (模拟 daemon 重启): seen.json 落盘仍在
  const g1 = await call("GET /api/web/seen", { headers: { cookie } });
  assert.deepEqual(g1.json, { ok: true, seen: { "chat:wrG": roomSeq } }, "游标落盘跨实例");
}

// list-prefs (对话列表 per-viewer 偏好: 已完成 / pin): 登录人 human key / 未登录 role 受限 key / 高水位合并 / 落盘跨实例
{
  const e0 = await call("GET /api/web/list-prefs", { headers: { cookie } });
  assert.equal(e0.status, 200);
  assert.deepEqual(e0.json, { ok: true, prefs: { done: {}, pin: {} } }, "初始没有偏好");
  assert.equal((await call("GET /api/web/list-prefs")).status, 401, "无会话且无 viewer 401");
  assert.equal((await call("GET /api/web/list-prefs?viewer=human%3Aalice")).status, 401, "未登录不能读 human key");
  // 未登录 role 视角: 只允许 role:<target> 自己的 key
  const rg0 = await call("GET /api/web/list-prefs?viewer=" + encodeURIComponent("role:chat:wrG#guide"));
  assert.equal(rg0.status, 200);
  assert.deepEqual(rg0.json.prefs, { done: {}, pin: {} });
  const rp = await call("POST /api/web/list-prefs", { body: { viewer: "role:chat:wrG#guide", op: "pin", room: "chat:wrG", value: { at: 500 } } });
  assert.equal(rp.status, 200);
  assert.deepEqual(rp.json.prefs.pin, { "chat:wrG": { at: 500 } }, "role 视角可写自己的 key");
  assert.equal((await call("POST /api/web/list-prefs", { body: { viewer: "human:alice", op: "pin", room: "chat:wrG", value: { at: 1 } } })).status, 401, "未登录不能写 human key");
  assert.equal((await call("POST /api/web/list-prefs", { body: { op: "pin", room: "chat:wrG", value: { at: 1 } } })).status, 401, "未登录缺 viewer 401");
  assert.equal((await call("POST /api/web/list-prefs", { body: { viewer: "role:chat:wrG#guide", op: "pin", room: "chat:wrG", value: { at: 1 } }, csrf: false })).status, 403, "缺 x-corps-web");
  // 登录人: 写自己的 done/pin; 带 viewer 一律拒绝
  const d1 = await call("POST /api/web/list-prefs", { headers: { cookie }, body: { op: "done", room: "chat:wrG", value: { at: 1000, seq: 5 } } });
  assert.equal(d1.status, 200);
  assert.deepEqual(d1.json.prefs.done, { "chat:wrG": { at: 1000, seq: 5 } });
  assert.equal((await call("POST /api/web/list-prefs", { headers: { cookie }, body: { viewer: "role:chat:wrG#guide", op: "pin", room: "chat:wrG", value: { at: 1 } } })).status, 400, "登录态只能写本人");
  assert.equal((await call("POST /api/web/list-prefs", { headers: { cookie }, body: { op: "pin", room: "chat:wrG", value: { at: -1 } } })).status, 400, "pin value 须合法");
  const p1 = await call("POST /api/web/list-prefs", { headers: { cookie }, body: { op: "pin", room: "chat:wrG", value: { at: 2000 } } });
  assert.deepEqual(p1.json.prefs.pin, { "chat:wrG": { at: 2000 } });
  // merge 高水位: done 取 seq 大者, pin 取更早置顶; 旧值不覆盖新值
  const m1 = await call("POST /api/web/list-prefs", { headers: { cookie }, body: { op: "merge", prefs: { done: { "chat:wrG": { at: 900, seq: 2 }, "chat:wrOther": { at: 50, seq: 1 } }, pin: { "chat:wrG": { at: 2500 }, "chat:wrOther": { at: 100 } } } } });
  assert.equal(m1.status, 200);
  assert.deepEqual(m1.json.prefs.done, { "chat:wrG": { at: 1000, seq: 5 }, "chat:wrOther": { at: 50, seq: 1 } }, "done 取更大 seq, 新 room 补入");
  assert.deepEqual(m1.json.prefs.pin, { "chat:wrG": { at: 2000 }, "chat:wrOther": { at: 100 } }, "pin 取更早的置顶时刻");
  // 取消 done / pin
  const c1 = await call("POST /api/web/list-prefs", { headers: { cookie }, body: { op: "done", room: "chat:wrOther", value: null } });
  assert.ok(!("chat:wrOther" in c1.json.prefs.done));
  const c2 = await call("POST /api/web/list-prefs", { headers: { cookie }, body: { op: "pin", room: "chat:wrG", value: null } });
  assert.ok(!("chat:wrG" in c2.json.prefs.pin));
  // 重建实例 (模拟 daemon 重启): list-prefs.json 落盘仍在; role 与 human 各存各的
  chat = mkChat();
  const g1 = await call("GET /api/web/list-prefs", { headers: { cookie } });
  assert.deepEqual(g1.json.prefs, { done: { "chat:wrG": { at: 1000, seq: 5 } }, pin: { "chat:wrOther": { at: 100 } } }, "登录人偏好落盘跨实例");
  const g2 = await call("GET /api/web/list-prefs?viewer=" + encodeURIComponent("role:chat:wrG#guide"));
  assert.deepEqual(g2.json.prefs.pin, { "chat:wrG": { at: 500 } }, "role 视角偏好落盘且与 human 分开");
  const raw = JSON.parse(readFileSync(join(dir, "web", "list-prefs.json"), "utf8")) as { viewers: Record<string, unknown> };
  assert.ok(raw.viewers["human:alice"] && raw.viewers["role:chat:wrG#guide"], "文件形状 {viewers:{human:*, role:*}}");
}

// say → 落行 (via web / origin inbound / ext = nonce), 唤醒 wizard host, web room 不镜像出去 (没有传输要推)
{
  const s1 = await sayAs(cookie, { room: wroom, text: "你好 bot", nonce: "n-1" });
  assert.equal(s1.status, 200);
  const r = store.get(wroom)!.byId.get(s1.json.id)!;
  assert.equal(r.via, "web");
  assert.equal(r.origin, "inbound");
  assert.equal(r.ext, "web:n-1");
  assert.deepEqual(r.author, { kind: "human", id: "alice" });
  assert.deepEqual(r.wake, [WID], "未点名的人话交 host (唯一 wizard 成员)");
  await hub.pump();
  assert.ok(pasted.some((t) => t.includes("你好 bot")), "wizard 收到了");
  assert.equal(store.get(wroom)!.title, undefined, "首条消息不自动写 title (留给起名提示 / 成员设置)");
  // 同 nonce 重投 → duplicate, 同一行
  const dup = await sayAs(cookie, { room: wroom, text: "你好 bot", nonce: "n-1" });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.id, s1.json.id);
  assert.equal(store.get(wroom)!.msgs.length, 1);
  // 引用: re 必须是本 room 的行
  assert.equal((await sayAs(cookie, { room: wroom, text: "引用", nonce: "n-2", re: "no.such" })).status, 400);
  assert.equal((await sayAs(cookie, { room: wroom, text: "引用", nonce: "n-3", re: s1.json.id })).status, 200);
}
// say 到绑定 IM room: 说过话的群 / 自己的单聊 OK; 落行带 via 且 mirrors() 为真
{
  const g = await sayAs(cookie, { room: "chat:wrG", text: "从网页说一句", nonce: "g-1" });
  assert.equal(g.status, 200);
  const r = store.get("chat:wrG")!.byId.get(g.json.id)!;
  assert.equal(r.via, "web");
  assert.equal(mirrors(r), true, "web 发进群的话由 bot 代发");
  assert.ok(mirrored.some((m) => m.id === r.id), "hub 把它交给了 mirror");
  assert.equal((await sayAs(cookie, { room: "user:alice", text: "我的单聊", nonce: "d-1" })).status, 200);
  // 成员视图往非默认 room 说话: 可选 to 点名该成员 (名或 uid), 落进行的 to 里; 不在册 404, 不是本 room 成员 409 (judge ⑤), 都不落行
  const named = await sayAs(cookie, { room: "chat:wrG", text: "点名说一句", nonce: "g-to-1", to: "bot" });
  assert.equal(named.status, 200);
  assert.deepEqual(store.get("chat:wrG")!.byId.get(named.json.id)!.to, [{ kind: "wizard", id: WID }], "to 落成收话人");
  assert.equal((await sayAs(cookie, { room: "chat:wrG", text: "没 to", nonce: "g-to-2" })).status, 200);
  assert.equal(store.get("chat:wrG")!.byId.get((await sayAs(cookie, { room: "chat:wrG", text: "没 to", nonce: "g-to-2" })).json.id)!.to, undefined, "不给 to = 老行为");
  assert.equal((await sayAs(cookie, { room: "chat:wrG", text: "找不到", nonce: "g-to-3", to: "nobody" })).status, 404);
}
// 403 面: 没说过话的群 / dm / adhoc / me / 别人的 web 1:1 / 容器 / 不存在的 wizard; 正文 400
const code403 = async (body: object): Promise<number> => (await sayAs(cookie, body)).status;
assert.equal(await code403({ room: "chat:wrOther", text: "x", nonce: "z1" }), 403, "代发进他没说过话的群");
// I2: 被 room_invite 拉进来 (成员) 但从没在 IM 里说过话 → 仍然 403, 也不在 /me 的 rooms 里
hub.write("chat:wrOther", [{ op: "join", at: 3, room: "chat:wrOther", who: { kind: "human", id: "alice" }, ord: 2, via: "invite", by: DAEMON }]);
assert.ok(store.get("chat:wrOther")!.members.has("human:alice"), "alice 已是成员");
assert.equal(await code403({ room: "chat:wrOther", text: "x", nonce: "z1b" }), 403, "成员资格不算「在 IM 里说过话」");
assert.ok(!(await call("GET /api/web/me", { headers: { cookie } })).json.rooms.includes("chat:wrOther"), "me 快照里也没有");
assert.equal(store.get("chat:wrOther")!.msgs.length, 0);
assert.equal(await code403({ room: "dm:a|b", text: "x", nonce: "z2" }), 403);
assert.equal(await code403({ room: "adhoc:abc", text: "x", nonce: "z3" }), 403);
assert.equal(await code403({ room: "me:alice", text: "x", nonce: "z4" }), 403);
assert.equal(await code403({ room: webRoomId("bob", WID), text: "x", nonce: "z5" }), 403, "别人的 web 1:1");
assert.equal(await code403({ room: webRoomId("alice", uid(99)), text: "x", nonce: "z6" }), 403, "名册无此 wizard");
assert.equal(await code403({ room: "chat:wrContainer", text: "x", nonce: "z7" }), 403, "容器");
assert.equal(await code403({ room: wroom, text: "", nonce: "z8" }), 400);
assert.equal(await code403({ room: wroom, text: "x".repeat(8001), nonce: "z9" }), 400);
assert.equal(await code403({ room: wroom, text: "x" }), 400, "缺 nonce");
assert.equal(store.get("chat:wrOther")!.msgs.length, 0, "被拒的话没有落行");

// 每会话限速
{
  nowMs += 61_000; // 前面的发话滑出窗口
  setWeb({ perMinute: 2 });
  const sent = store.get(wroom)!.msgs.length;
  assert.equal((await sayAs(cookie, { room: wroom, text: "r1", nonce: "rate-1" })).status, 200);
  assert.equal((await sayAs(cookie, { room: wroom, text: "r2", nonce: "rate-2" })).status, 200);
  const lim = await sayAs(cookie, { room: wroom, text: "r3", nonce: "rate-3" });
  assert.equal(lim.status, 429);
  assert.ok(lim.headers["retry-after"]);
  assert.equal(store.get(wroom)!.msgs.length, sent + 2, "429 的话不落行");
  setWeb({ perMinute: 20 });
  nowMs += 61_000;
}

// 传输安全门槛: 默认允许明文 HTTP 写入; 显式 allowPlainHttp:false 时 LAN 明文 403, tailscale / unix socket 放行
{
  const i0 = chat.issue(alice);
  if (!i0.ok) throw new Error("issue");
  assert.equal((await login(i0.short, { remote: "192.168.1.20" })).status, 200, "默认 (未配 allowPlainHttp) 放行 LAN 明文写入");
  setWeb({ allowPlainHttp: false });
  const i3 = chat.issue(alice);
  if (!i3.ok) throw new Error("issue");
  const lan = await login(i3.short, { remote: "192.168.1.20" });
  assert.equal(lan.status, 403);
  assert.match(lan.json.reason, /allowPlainHttp/);
  assert.equal((await sayAs(cookie, { room: wroom, text: "x", nonce: "lan-1" }, { remote: "192.168.1.20" })).status, 403);
  assert.equal((await call("GET /api/web/me", { headers: { cookie }, remote: "192.168.1.20" })).json.ok, true, "只读 me 不受门槛");
  assert.equal((await login(i3.short, { remote: "100.101.5.5" })).status, 200, "tailscale 放行 (码仍有效: LAN 那次没兑)");
  setWeb({ allowPlainHttp: true });
  const i4 = chat.issue(alice);
  if (!i4.ok) throw new Error("issue");
  assert.equal((await login(i4.short, { remote: "192.168.1.20" })).status, 200, "allowPlainHttp 显式放开");
  setWeb({ allowPlainHttp: false });
  const i5 = chat.issue(alice);
  if (!i5.ok) throw new Error("issue");
  assert.equal((await login(i5.short, { unix: true })).status, 200, "控制面 unix socket 视同本机");
}

// 总开关: enabled=false → 写路由 403 / 不签发; 只读 me 照常
{
  setWeb({ enabled: false });
  assert.equal((await sayAs(cookie, { room: wroom, text: "x", nonce: "off-1" })).status, 403);
  assert.equal((await login("ZZZZZ-ZZZZZ")).status, 403);
  assert.ok(!chat.issue(alice).ok);
  setWeb({ enabled: true });
}

// 重载 (新实例读同一个 sessions.json): 会话仍在; 过期会话作废
{
  chat = mkChat();
  assert.equal((await call("GET /api/web/me", { headers: { cookie } })).json.ok, true, "重载后会话仍有效");
  nowMs += 8 * 86_400_000;
  assert.equal((await call("GET /api/web/me", { headers: { cookie } })).json.ok, false, "过期 → 无会话");
  assert.equal((await sayAs(cookie, { room: wroom, text: "x", nonce: "exp-1" })).status, 401);
  chat = mkChat();
}

// 登出 / /chat logout
{
  const i = chat.issue(alice);
  if (!i.ok) throw new Error("issue");
  const c1 = cookieOf(await login(i.short));
  const i2 = chat.issue(alice);
  if (!i2.ok) throw new Error("issue");
  const c2 = cookieOf(await login(i2.short));
  const out = await call("POST /api/web/logout", { headers: { cookie: c1 } });
  assert.equal(out.status, 200);
  assert.match(String(out.headers["set-cookie"]), /Max-Age=0/);
  assert.equal((await sayAs(c1, { room: wroom, text: "x", nonce: "lo-1" })).status, 401, "登出后 401");
  assert.equal((await sayAs(c2, { room: wroom, text: "x", nonce: "lo-2" })).status, 200, "另一会话不受影响");
  assert.equal(chat.revokeAll(alice), 1, "/chat logout 作废他的全部会话");
  assert.equal((await sayAs(c2, { room: wroom, text: "x", nonce: "lo-3" })).status, 401);
}

// 移出 allowFrom: 下一次写 403 且全部会话作废
{
  const i = chat.issue(alice);
  if (!i.ok) throw new Error("issue");
  const c = cookieOf(await login(i.short));
  const j = chat.issue(alice);
  if (!j.ok) throw new Error("issue");
  const c2 = cookieOf(await login(j.short));
  assert.equal((await sayAs(c, { room: wroom, text: "还在", nonce: "af-1" })).status, 200);
  cfg.wrc.allowFrom = [];
  const gone = await sayAs(c, { room: wroom, text: "已被移出", nonce: "af-2" });
  assert.equal(gone.status, 403);
  assert.match(gone.json.reason, /放行名单/);
  assert.equal(chat.sessionCount(), 0, "他的全部会话作废");
  assert.equal((await sayAs(c2, { room: wroom, text: "x", nonce: "af-3" })).status, 401, "另一个会话也死了");
  assert.equal(store.get(wroom)!.msgs.some((m) => m.text === "已被移出"), false);
  cfg.wrc.allowFrom = ["user:alice"];
}

// 防爆破: 同 IP 一分钟 5 次失败后 429 (连对码也不理); 别的 IP 不受影响
{
  nowMs += 120_000;
  for (let i = 0; i < 6; i++) assert.equal((await login("AAAAA-AAAAA", { remote: "10.9.9.9" })).status, 403, "非 loopback 明文: 门槛先拒, 不计入失败 (不会被拿来烧别人的额度)");
  const noisy = { headers: { "x-forwarded-for": "6.6.6.6" } };
  for (let i = 0; i < 5; i++) assert.equal((await login("AAAAA-AAAAA", noisy)).status, 401);
  const i = chat.issue(alice);
  if (!i.ok) throw new Error("issue");
  const blocked = await login(i.short, noisy);
  assert.equal(blocked.status, 429, "6.6.6.6 已失败 5 次");
  assert.ok(blocked.headers["retry-after"]);
  assert.equal((await login(i.short, { headers: { "x-forwarded-for": "7.7.7.7" } })).status, 200, "别的来源 IP 照常 (码没被 429 烧掉)");
}
// 全局熔断: 一分钟内失败 > 20 → 暂停兑换并作废全部未兑换的码, 通知签发人
{
  nowMs += 120_000;
  const i = chat.issue(alice);
  if (!i.ok) throw new Error("issue");
  for (let n = 0; n < 21; n++) await login("AAAAA-AAAAA", { headers: { "x-forwarded-for": `9.9.${n}.1` } });
  assert.ok(notified.some((m) => m.startsWith("alice:") && m.includes("已作废")), "给受影响的签发人单聊发告警");
  nowMs += 61_000;
  assert.equal((await login(i.short, { headers: { "x-forwarded-for": "8.8.8.8" } })).status, 401, "熔断时作废的码, 恢复后也兑不了");
}
// 熔断告警对同一签发人 10 分钟一条: 再熔断一次 (间隔 > 熔断暂停 60s, < 10min) 不再发
{
  const before = notified.filter((m) => m.startsWith("alice:") && m.includes("已作废")).length;
  nowMs += 61_000;
  const i = chat.issue(alice);
  if (!i.ok) throw new Error("issue");
  for (let n = 0; n < 21; n++) await login("AAAAA-AAAAA", { headers: { "x-forwarded-for": `9.8.${n}.1` } });
  assert.equal(notified.filter((m) => m.startsWith("alice:") && m.includes("已作废")).length, before, "10 分钟内第二次熔断不再告警");
  nowMs += 10 * 60_000;
  const j = chat.issue(alice);
  if (!j.ok) throw new Error("issue");
  for (let n = 0; n < 21; n++) await login("AAAAA-AAAAA", { headers: { "x-forwarded-for": `9.7.${n}.1` } });
  assert.equal(notified.filter((m) => m.startsWith("alice:") && m.includes("已作废")).length, before + 1, "过了窗口再熔断才再告警");
  nowMs += 61_000;
}
// 每签发人每小时 ≤ 10 批
{
  nowMs += 3_700_000;
  const results = Array.from({ length: 11 }, () => chat.issue({ human: "alice", transport: "wecom" }));
  assert.equal(results.filter((r) => r.ok).length, 10, "一小时内 10 批");
  assert.ok(!results.at(-1)!.ok, "第 11 批被拒");
}

// N5: 过期会话落盘时就丢 (不等 boot / 再次使用)
{
  nowMs += 3_700_000;
  const i = chat.issue(alice);
  if (!i.ok) throw new Error("issue");
  const stale = cookieOf(await login(i.short));
  nowMs += 8 * 86_400_000; // 过了 sessionDays
  const j = chat.issue(alice);
  if (!j.ok) throw new Error("issue");
  const fresh = cookieOf(await login(j.short)); // 登录 → persist
  void stale;
  const onDisk = JSON.parse(readFileSync(join(dir, "web", "sessions.json"), "utf8")) as { sessions: { expires: number }[] };
  assert.ok(onDisk.sessions.every((x) => x.expires > nowMs), "盘上没有过期会话");
  assert.ok(fresh);
}

// 控制面签发: 缺省签发人 / --as / 非人 principal
{
  nowMs += 3_700_000;
  const codeRoute = (b: object): Promise<Out> => new Promise((resolve) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(b))]), { headers: {}, socket: { remoteAddress: undefined } }) as unknown as IncomingMessage;
    let status = 0; let text = "";
    const res = { set statusCode(v: number) { status = v; }, setHeader: () => undefined, end: (s?: string) => { text = s ?? ""; resolve({ status, headers: {}, json: JSON.parse(text) }); } } as unknown as ServerResponse;
    void chat.codeRoute(req, res, new URL("http://x/"), undefined as never);
  });
  const r1 = await codeRoute({ as: "user:alice" });
  assert.equal(r1.status, 200);
  assert.match(r1.json.short, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  assert.match(r1.json.link, /^http:\/\/127\.0\.0\.1:7788\/role\?id=TICKET#c=[A-Za-z0-9_-]{43}$/);
  assert.match(r1.json.text, /页面地址应为 127\.0\.0\.1:7788/);
  assert.equal((await codeRoute({})).status, 400, "没有缺省签发人 (defaultChat 空) → 要求 --as");
  assert.equal((await codeRoute({ as: "chat:wrG" })).status, 400, "群 principal 不是人");
  assert.equal((await codeRoute({ as: "user:stranger" })).status, 403, "不在 allowFrom");
  cfg.defaultChat = "user:alice";
  assert.equal((await codeRoute({})).status, 200, "缺省 = defaultChat 的人");
  setWeb({ linkCode: false });
  assert.ok(!(await codeRoute({ as: "user:alice" })).json.link, "linkCode:false 不给带码链接");
}

// ── web 1:1 room 不招 monitor: 无点名人话直接交 host (人 → AliceNash0 真机实测被 perceptron 接走) ──
{
  const MON = uid(8);
  const dir2 = mkdtempSync(join(tmpdir(), "web-monitor-"));
  const store2 = openRoomStore(dir2);
  const wiz2: Record<string, { target: string; name: string }> = { [WID]: { target: "chat:wrG#bot", name: "bot" }, [MON]: { target: "chat:wrG#monitor", name: "monitor-1" } };
  const asked: string[] = [];
  let hub2: ReturnType<typeof createRoomHub>;
  const seatMonitor = (room: string): void => {
    asked.push(room);
    const st = store2.get(room)!;
    hub2.write(room, [{ op: "join", at: 5, room, who: { kind: "wizard", id: MON }, ord: st.nextOrd, via: "invite", by: DAEMON, role: "monitor" }]);
  };
  hub2 = createRoomHub({
    store: store2, now: () => nowMs, wizardOf: (u) => wiz2[u], nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz2[w.id]?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, live: async () => true, idle: async () => true, activeAt: () => 0, inFlight: () => false, inApproval: () => false,
    interrupt: async () => undefined, paste: async () => "ok",
    ensurePerceptron: seatMonitor, // 与 index.ts 同款: 需要感知的人话来了就懒建 monitor
  });
  const chat2 = createWebChat({
    cfg: () => cfg, log: pino({ level: "silent" }), now: () => nowMs, rand: bytesSeq,
    state: (r): RoomState | undefined => store2.get(r), roomIds: store2.ids, write: (r, ops) => { hub2.write(r, ops); }, append: (r, d) => hub2.append(r, d),
    wizardByUid: (u) => (u === WID ? { uid: u, name: "bot" } : undefined), wizardByNameOrUid: (q) => (q.replace(/^\./, "") === "bot" ? { uid: WID, name: "bot" } : undefined),
    nameOf: (h) => h, isContainer: async () => false, notify: () => undefined, linkOf: () => undefined,
  });
  const H: Who = { kind: "human", id: "alice" };
  // (1) 新 web room: 无点名人话 → wake 只有 host, 不懒建 monitor
  chat = chat2;
  const i = chat2.issue(alice);
  if (!i.ok) throw new Error("issue");
  const ck = cookieOf(await login(i.short));
  const op = await call("POST /api/web/open", { headers: { cookie: ck }, body: { to: "bot" } });
  const r1 = await sayAs(ck, { room: op.json.room, text: "直接对你说", nonce: "m-1" });
  assert.equal(r1.status, 200);
  const row1 = store2.get(op.json.room)!.byId.get(r1.json.id)!;
  assert.deepEqual(row1.wake, [WID], "wake 只有 host wizard");
  assert.equal(row1.monitor, undefined, "没交给 monitor");
  assert.deepEqual(asked, [], "web room 不触发 ensurePerceptron (不懒建 monitor)");
  assert.ok(![...store2.get(op.json.room)!.members.values()].some((m) => m.role === "monitor"), "没有 monitor 入座");
  assert.ok(store2.get(op.json.room)!.duties.size === 1 && [...store2.get(op.json.room)!.duties.values()][0]!.slot === "host", "duty 开在 host 槽位");
  // 对照: 同样的人话进普通绑定群, 仍会懒建 monitor (别的 room 行为不变)
  store2.ensure("chat:wrG", { at: 1, kind: "wecom-group", by: DAEMON });
  hub2.write("chat:wrG", [{ op: "join", at: 2, room: "chat:wrG", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
  hub2.append("chat:wrG", { author: H, kind: "say", text: "群里说", origin: "inbound", ext: "g-m1" });
  assert.deepEqual(asked, ["chat:wrG"], "普通群照旧懒建 monitor");

  // (1b) 绑定 room 里的 web 发话 (via:"web") 也不懒建 monitor / 不上报感知, 直达 host
  store2.ensure("chat:wrWeb2", { at: 1, kind: "wecom-group", by: DAEMON });
  hub2.write("chat:wrWeb2", [{ op: "join", at: 2, room: "chat:wrWeb2", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
  const askedBefore = asked.length;
  const rw = hub2.append("chat:wrWeb2", { author: H, kind: "say", text: "web 发的", origin: "inbound", via: "web", ext: "web:w-1" });
  assert.ok(rw.ok); if (!rw.ok) throw new Error("append");
  assert.deepEqual(rw.row.wake, [WID], "web 发话直达 host, 不经 monitor");
  assert.equal(rw.row.monitor, undefined);
  assert.equal(asked.length, askedBefore, "web 发话不触发 ensurePerceptron (不懒建 monitor)");

  // (2) 历史遗留: 已有 monitor 入座的 web room (线上 web:admin|… 的情形): 人话仍直接交 host, 清扫把 monitor 请出, 它名下人提的账转给 host
  const legacy = webRoomId("alice", WID).replace("alice", "legacy");
  store2.ensure(legacy, { at: 1, kind: "wecom-dm", by: DAEMON });
  hub2.write(legacy, [
    { op: "join", at: 2, room: legacy, who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 3, room: legacy, who: H, ord: 2, via: "invite", by: DAEMON },
    { op: "join", at: 4, room: legacy, who: { kind: "wizard", id: MON }, ord: 3, via: "invite", by: DAEMON, role: "monitor" },
  ]);
  const stale = hub2.append(legacy, { author: H, kind: "say", text: "还有 monitor 时的话", origin: "inbound", via: "web", ext: "web:l-1" });
  assert.ok(stale.ok);
  if (!stale.ok) throw new Error("append");
  assert.deepEqual(stale.row.wake, [WID], "已有 monitor 入座也不再接走: wake 只有 host");
  assert.equal(stale.row.monitor, undefined);
  // 模拟老行为留下的账 (线上 e99ac03d.1): 人话被 monitor 接走, 判决 (perceive op) 把这条人话的 duty 开在 monitor 名下
  const seq0 = store2.get(legacy)!.seq;
  store2.append(legacy, [
    { op: "msg", at: 9, room: legacy, id: "legacy.9", seq: seq0 + 1, author: H, ord: 2, speak: "free", kind: "say", text: "老的一条", wake: [MON], origin: "inbound", monitor: true } as MsgRow,
    { op: "perceive", at: 10, room: legacy, duty: "legacy.9", to: [{ kind: "wizard", id: MON }], asker: H, by: { kind: "wizard", id: MON } },
  ]);
  const heldByMon = (): number => [...store2.get(legacy)!.duties.values()].filter((d) => d.slot === "wizard:" + MON && !d.closed).length;
  assert.equal(heldByMon(), 1, "前提: monitor 名下挂着一条未关的人话账");
  assert.equal(chat2.sweepMonitors(), 1, "清扫: 一个 web room 里有 monitor");
  assert.ok(![...store2.get(legacy)!.members.values()].some((m) => m.role === "monitor"), "monitor 已退场");
  assert.equal(chat2.sweepMonitors(), 0, "幂等");
  assert.equal(heldByMon(), 0, "monitor 名下没有未关的账");
  assert.ok([...store2.get(legacy)!.duties.values()].some((d) => d.msg === "legacy.9" && !d.closed && d.slot === "wizard:" + WID), "那条人话的账转给了 host (人提的账不丢)");
  assert.ok(store2.get(legacy)!.msgs.some((m) => m.sys === "left-handoff" && m.wake.includes(WID)), "并有一行 trigger 唤醒 host");
  assert.equal(webMonitorEvictOps(store2.get("chat:wrG"), 1).length, 0, "非 web room 不动");
  assert.equal(webMonitorEvictOps(undefined, 1).length, 0);
}

// ── 链接登录码 (§4.9): 发给本人单聊的链接带的一次性码, 兑成 cookie 后能访问 /api ──
{
  const lc1 = chat.mintLinkCode(alice);
  assert.ok(lc1 && /^[A-Za-z0-9_-]{43}$/.test(lc1));
  assert.equal(chat.mintLinkCode({ human: "mallory", transport: "wecom" }), undefined, "不在 allowFrom 的人签不出");
  const lc2 = chat.mintLinkCode(alice)!;
  const via = await login(lc1!);
  assert.equal(via.status, 200, "链接码换 cookie");
  assert.equal(via.json.who.id, "alice", "身份 = 签发时绑定的那个人");
  assert.equal(via.json.who.transport, "wecom");
  assert.equal((await login(lc1!)).status, 401, "一次性: 再兑失败");
  assert.equal((await call("GET /api/web/me", { headers: { cookie: cookieOf(via) } })).json.ok, true, "cookie 带着能过 me (rolepage 的 /api 读口认同一张会话表)");
  assert.equal(chat.viewerOf({ headers: { cookie: cookieOf(via) }, socket: {} } as unknown as IncomingMessage)?.human, "alice", "viewerOf 认出登录人: /api/world 等读路由据此放行");
  assert.equal((await login(lc2)).status, 200, "同一个人的另一张链接码互不影响");
  // 过期 (10 分钟)
  const lc3 = chat.mintLinkCode(alice)!;
  nowMs += 10 * 60_000;
  assert.equal((await login(lc3)).status, 401, "过期 → 回到登录提示");
  // 不占 /chat 的签发限额, 也不顶掉手里的 /chat 码
  const mine = chat.issue(alice);
  assert.ok(mine.ok);
  const lc4 = chat.mintLinkCode(alice)!;
  if (mine.ok) assert.equal((await login(mine.short)).status, 200, "链接码不顶掉 /chat 的批");
  assert.equal((await login(lc4)).status, 200);
  // 开关: autoLoginLink=false / 总开关关 → 不签
  setWeb({ autoLoginLink: false });
  assert.equal(chat.mintLinkCode(alice), undefined);
  setWeb({ autoLoginLink: true, enabled: false });
  assert.equal(chat.mintLinkCode(alice), undefined);
  setWeb({ enabled: true });
  // 错码计入失败计数 (与 /chat 码同口径)
  const lc5 = chat.mintLinkCode(alice)!;
  assert.equal((await login(lc5.slice(0, 42) + (lc5.endsWith("A") ? "B" : "A"))).status, 401);
  assert.equal((await login(lc5)).status, 200, "错一个字符的不会烧掉正确的码");
}

// web 不是 IM 端点: /status.transports 里不列 (否则 corps init 在没有任何 IM 连上时也判就绪)
{
  const views = endpointViews({ wecom: { up: false }, web: { up: true }, feishu: { up: true } }, { wecom: true, weixin: false });
  assert.deepEqual(Object.keys(views).sort(), ["feishu", "wecom"]);
}

console.log("web-transport.test.ts ok");
