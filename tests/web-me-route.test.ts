// web 输入框 `.me` 前缀路由: leadingMe 判据 + 路由级 harness (createWebChat + 真 openRoomStore/room-hub + 假 req/res)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import pino from "pino";
import { ConfigSchema, webCfgOf, type Config } from "../src/shared/config.js";
import { DAEMON, type RoomState, type Who } from "../src/shared/room.js";
import { leadingMe } from "../src/shared/web-me.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createWebChat, type WebChat } from "../src/daemon/web-chat.js";
import { ensureMeRoom, meRoomId, meTargetOf } from "../src/daemon/me-room.js";
import { WEB_CSRF_HEADER } from "../src/shared/brand-ids.js";
import { uid } from "./room-fixture.js";

// ── 1. leadingMe 边界 ──
assert.equal(leadingMe(".me 你好"), true);
assert.equal(leadingMe("  .me 你好"), true, "前导空白 trimStart 后认");
assert.equal(leadingMe("👮 me 你好"), true, "兼容记号前缀");
assert.equal(leadingMe("👮me 你好"), true);
assert.equal(leadingMe(".me"), true);
assert.equal(leadingMe(".me：hi"), true, "全角冒号也是分隔");
assert.equal(leadingMe(".metoo 你好"), false, "名字更长不算");
assert.equal(leadingMe("你好 .me"), false, "只在开头");
assert.equal(leadingMe(".ME 你好"), false, "大小写精确 me");
assert.equal(leadingMe("hello"), false);
assert.equal(leadingMe(""), false);
assert.equal(leadingMe("👮 me-1 你好"), false, "不是 me");

// ── 2. 路由级 ──
const dir = mkdtempSync(join(tmpdir(), "web-me-route-"));
const cfg: Config = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: dir } });
cfg.transports.web = { ...webCfgOf(cfg) };
const store = openRoomStore(join(dir, "rooms"));
const WID = uid(7);
const ME_UID = uid(11);
const wiz: Record<string, { target: string; name: string }> = {
  [WID]: { target: "chat:wrG#bot", name: "bot" },
  [ME_UID]: { target: meTargetOf("alice"), name: "me-alice" },
};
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
store.ensure("chat:wrG", { at: 1, kind: "wecom-group", by: DAEMON });
hub.write("chat:wrG", [{ op: "join", at: 2, room: "chat:wrG", who: { kind: "wizard", id: WID }, ord: 1, via: "founder", by: DAEMON }]);
hub.append("chat:wrG", { author: { kind: "human", id: "alice" }, kind: "say", text: "先说一句", origin: "inbound", ext: "wecom-msg-1" });

const woken: string[] = [];
let ensureMeCalls = 0;
const ensureMe = (human: string): { room: string; target: string; uid: string } => {
  ensureMeCalls++;
  const target = meTargetOf(human);
  const room = ensureMeRoom({ state: (r) => store.get(r), write: (r, ops) => hub.write(r, ops), meUid: () => ME_UID, now: () => nowMs }, human);
  return { room, target, uid: ME_UID };
};
const bytesSeq = (() => { let n = 0; return (len: number): Uint8Array => Uint8Array.from({ length: len }, (_, i) => (++n * 31 + i * 7) & 255); })();
const mkChat = (withMe: boolean): WebChat => createWebChat({
  cfg: () => cfg, log: pino({ level: "silent" }), now: () => nowMs, rand: bytesSeq,
  state: (r): RoomState | undefined => store.get(r), roomIds: store.ids,
  write: (r, ops) => { hub.write(r, ops); }, append: (r, d) => hub.append(r, d),
  wizardByUid: (u) => (wiz[u] ? { uid: u, name: wiz[u]!.name } : undefined),
  wizardByNameOrUid: (q) => {
    const k = q.replace(/^\./, "");
    const e = Object.entries(wiz).find(([u, w]) => u === k || w.name === k);
    return e ? { uid: e[0], name: e[1].name } : undefined;
  },
  nameOf: (h) => (h === "alice" ? "爱丽丝" : h),
  isContainer: async () => false,
  notify: () => undefined,
  linkOf: () => undefined,
  ...(withMe ? { ensureMe, wakeMe: (t: string) => { woken.push(t); } } : {}),
});
let chat = mkChat(true);

interface Out { status: number; headers: Record<string, string | string[]>; json: any }
const call = async (route: string, o: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Out> => {
  const payload = o.body === undefined ? "" : JSON.stringify(o.body);
  const req = Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
    headers: { host: "127.0.0.1:7788", [WEB_CSRF_HEADER]: "1", ...o.headers },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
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
const alice = { human: "alice", transport: "wecom" };
const cookieOf = (o: Out): string => String(o.headers["set-cookie"]).split(";")[0]!;
const login = async (code: string): Promise<Out> => call("POST /api/web/login", { body: { code } });
const sayAs = (cookie: string, body: object): Promise<Out> => call("POST /api/web/say", { headers: { cookie }, body });

const issued = chat.issue(alice);
assert.ok(issued.ok);
if (!issued.ok) throw new Error("issue");
const cookie = cookieOf(await login(issued.short));
const meRoom = meRoomId("alice");
const roomRows = (): number => store.get("chat:wrG")!.msgs.length;
const meRows = (): number => (store.get(meRoom)?.msgs.length ?? 0);
assert.equal(meRows(), 0, "前提: me-room 还没开");

// `.me ...`: 只在 me-room 落一行 (author=human, via web, ext=web:nonce, src=当前 room), 当前 room 零新增, 回包 {ok,me,id,room}; wakeMe 被调用
const before = roomRows();
const meSaid = await sayAs(cookie, { room: "chat:wrG", text: "  .me 你好", nonce: "me-1" });
assert.equal(meSaid.status, 200);
assert.equal(meSaid.json.ok, true);
assert.equal(meSaid.json.me, true);
assert.equal(meSaid.json.room, meRoom);
assert.equal(ensureMeCalls, 1);
assert.equal(roomRows(), before, "当前 room 零新增行");
assert.equal(meRows(), 1, "me-room 落一行");
const meRow = store.get(meRoom)!.byId.get(meSaid.json.id)!;
assert.equal(meRow.id, meSaid.json.id);
assert.deepEqual(meRow.author, { kind: "human", id: "alice" });
assert.equal(meRow.via, "web");
assert.equal(meRow.ext, "web:me-1");
assert.equal(meRow.src, "chat:wrG", "发生地落在行 src 上");
assert.equal(meRow.origin, "inbound");
assert.equal(meRow.to, undefined, "不带 to");
assert.equal(meRow.re, undefined);
assert.equal(meRow.text, ".me 你好");
assert.deepEqual(woken, [meTargetOf("alice")], "wakeMe 被调用");
assert.ok(store.get(meRoom)!.members.has("human:alice") && store.get(meRoom)!.members.has("wizard:" + ME_UID), "me-room 成员 human + me wizard");

// re 忽略 (不校验当前 room 的 re)
const withRe = await sayAs(cookie, { room: "chat:wrG", text: ".me 带个假 re", nonce: "me-re", re: "no.such" });
assert.equal(withRe.status, 200);
assert.equal(withRe.json.me, true);
assert.equal(store.get(meRoom)!.byId.get(withRe.json.id)!.re, undefined);
assert.equal(roomRows(), before);

// 同 nonce 重投: me-room duplicate, 不重复落行, 不再 wakeMe
const wokenBefore = woken.length;
const dup = await sayAs(cookie, { room: "chat:wrG", text: ".me 你好", nonce: "me-1" });
assert.equal(dup.status, 200);
assert.equal(dup.json.me, true);
assert.equal(dup.json.duplicate, true);
assert.equal(dup.json.id, meSaid.json.id);
assert.equal(dup.json.room, meRoom);
assert.equal(meRows(), 2, "重投不新增");
assert.equal(woken.length, wokenBefore, "duplicate 不再唤醒");

// 非 .me 消息照旧进当前 room
const normal = await sayAs(cookie, { room: "chat:wrG", text: "普通消息", nonce: "n-1" });
assert.equal(normal.status, 200);
assert.equal(normal.json.me, undefined);
assert.equal(normal.json.room, undefined);
assert.equal(roomRows(), before + 1);
assert.equal(store.get("chat:wrG")!.byId.get(normal.json.id)!.text, "普通消息");
assert.equal(meRows(), 2);

// `.metoo` 不算点 me
const metoo = await sayAs(cookie, { room: "chat:wrG", text: ".metoo 你好", nonce: "n-2" });
assert.equal(metoo.status, 200);
assert.equal(metoo.json.me, undefined);
assert.equal(store.get("chat:wrG")!.byId.get(metoo.json.id)!.text, ".metoo 你好");
assert.equal(meRows(), 2);

// ensureMe 缺省: 不启用分流, `.me` 按普通消息落当前 room
chat = mkChat(false);
const rowsBeforeFallback = roomRows();
const fallback = await sayAs(cookie, { room: "chat:wrG", text: ".me 回落", nonce: "fb-1" });
assert.equal(fallback.status, 200);
assert.equal(fallback.json.me, undefined);
assert.equal(roomRows(), rowsBeforeFallback + 1);
assert.equal(store.get("chat:wrG")!.byId.get(fallback.json.id)!.text, ".me 回落");
assert.equal(meRows(), 2, "me-room 不变");

console.log("web-me-route.test.ts ok");
