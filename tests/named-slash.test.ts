// `.name /cmd` (含 `.me /kill`) = 对被点名成员执行斜杠命令: 解析 (leadingNamedSlash) + web 路由 + 权限判据 + IM 解析。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import pino from "pino";
import { ConfigSchema, webCfgOf, type Config } from "../src/shared/config.js";
import { DAEMON, type RoomState, type Who } from "../src/shared/room.js";
import { webRoomId } from "../src/shared/web-room.js";
import { leadingNamedSlash } from "../src/shared/web-me.js";
import { WEB_CSRF_HEADER } from "../src/shared/brand-ids.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createWebChat } from "../src/daemon/web-chat.js";
import { mayControlNamed } from "../src/daemon/web-slash.js";
import { composeInbound } from "../src/daemon/inbound.js";

// ── 1. 解析 ──
const P = leadingNamedSlash;
assert.deepEqual(P(".me /kill"), { name: "me", cmd: "/kill" });
assert.deepEqual(P("  .me   /kill  "), { name: "me", cmd: "/kill" }, "前导/中间/尾部空白");
assert.deepEqual(P(".me: /new 你好"), { name: "me", cmd: "/new 你好" }, "冒号 + 带参数");
assert.deepEqual(P(".me：/stop"), { name: "me", cmd: "/stop" }, "全角冒号");
assert.deepEqual(P("👮 fix /clear"), { name: "fix", cmd: "/clear" }, "记号写法");
assert.deepEqual(P(".me\n/kill"), { name: "me", cmd: "/kill" }, "换行也是分隔");
assert.equal(P(".me 你好 /kill"), undefined, "句中的 /cmd 不算");
assert.equal(P(".me 你好"), undefined, "普通 .name 文本不变");
assert.equal(P(".me /tmp/x 看看"), undefined, "路径不算命令");
assert.equal(P("你好 .me /kill"), undefined, "只认行首");
assert.equal(P("/kill"), undefined, "裸斜杠走原路径");
assert.equal(P(".me"), undefined);
assert.equal(P(".me /"), undefined);

// ── 2. 权限判据 ──
const OWN_DM = "user:alice";
const room = webRoomId("alice", "uidW7");
assert.equal(mayControlNamed({ own: true, room: "chat:wrG", human: "alice", ownDm: OWN_DM, targetUid: "x" }), true, "本人的 me 在任何 room 都可管");
assert.equal(mayControlNamed({ own: false, room: "chat:wrG", human: "alice", ownDm: OWN_DM, targetUid: "uidW7" }), false, "群里点名别人的成员: 不放");
assert.equal(mayControlNamed({ own: false, room, human: "alice", ownDm: OWN_DM, targetUid: "uidW7" }), true, "自己 web 1:1 的对方: 沿用原判据");
assert.equal(mayControlNamed({ own: false, room, human: "alice", ownDm: OWN_DM, targetUid: "uidOther" }), false, "web 1:1 里点名第三者: 不放");
assert.equal(mayControlNamed({ own: false, room: webRoomId("bob", "uidW7"), human: "alice", ownDm: OWN_DM, targetUid: "uidW7" }), false, "别人的 web 1:1: 不放");

// ── 3. web 路由: .me /kill 落到 me 成员, 不进 me-room / 人话行 ──
const dir = mkdtempSync(join(tmpdir(), "named-slash-"));
const cfg: Config = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, defaultChat: "user:alice", wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: dir } });
cfg.transports.web = { ...webCfgOf(cfg), devNoAuth: true };
const store = openRoomStore(join(dir, "rooms"));
const WID = "uidW7"; const ME_UID = "uidME1";
const wiz: Record<string, { target: string; name: string }> = { [WID]: { target: "chat:wrG#bot", name: "bot" }, [ME_UID]: { target: "user:alice#me", name: "me-alice" } };
let nowMs = 1_000_000;
const pasted: string[] = [];
const hub = createRoomHub({
  store, now: () => nowMs, wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r) => r,
  mirror: async () => true, live: async () => true, idle: async () => true, activeAt: () => 0, inFlight: () => false, inApproval: () => false,
  interrupt: async () => undefined, paste: async (_t, text) => { pasted.push(text); return "ok"; },
});
store.ensure("dm:me-room", { at: 1, kind: "dm", by: DAEMON });
hub.write("dm:me-room", [{ op: "join", at: 2, room: "dm:me-room", who: { kind: "human", id: "alice" }, ord: 0, via: "founder", by: DAEMON }]);
const slashCalls: Array<Record<string, unknown>> = [];
const woken: string[] = [];
let meRoomRows = 0;
const chat = createWebChat({
  cfg: () => cfg, log: pino({ level: "silent" }), now: () => nowMs,
  state: (r): RoomState | undefined => store.get(r), roomIds: store.ids,
  write: (r, ops) => { hub.write(r, ops); }, append: (r, d) => { if (r === "dm:me-room") meRoomRows++; return hub.append(r, d); },
  wizardByUid: (u) => (wiz[u] ? { uid: u, name: wiz[u]!.name } : undefined),
  wizardByNameOrUid: (q) => { const k = q.replace(/^\./, ""); const e = Object.entries(wiz).find(([u, w]) => u === k || w.name === k); return e ? { uid: e[0], name: e[1].name } : undefined; },
  nameOf: (h) => h, isContainer: async () => false, notify: () => undefined, linkOf: () => undefined,
  ensureMe: () => ({ room: "dm:me-room", target: wiz[ME_UID]!.target, uid: ME_UID }),
  wakeMe: (t) => { woken.push(t); },
  slash: async (req) => { slashCalls.push(req); hub.systemSay(req.room, { text: `ran ${req.text} on ${req.toUid}` }); return true; },
});
const call = async (route: string, body: unknown): Promise<{ status: number; json: any }> => {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers: { host: "127.0.0.1:7788", [WEB_CSRF_HEADER]: "1" }, socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
  let status = 0; let text = "";
  const res = { set statusCode(v: number) { status = v; }, get statusCode() { return status; }, setHeader: () => undefined, end: (s?: string) => { text = s ?? ""; } } as unknown as ServerResponse;
  await chat.routes[route]!(req, res, new URL("http://x/"), undefined as never);
  return { status, json: text ? JSON.parse(text) : undefined };
};
const k = await call("POST /api/web/say", { room, text: ".me /kill", nonce: "n1" });
assert.equal(k.status, 200, JSON.stringify(k.json));
assert.deepEqual(k.json, { ok: true, command: true });
assert.deepEqual(slashCalls, [{ room, text: "/kill", human: "alice", toUid: ME_UID, named: { own: true } }], "命令作用于 me (不是 web 1:1 的对方 bot), 参数去掉了 .me");
assert.equal(store.get(room)!.msgs.some((m) => m.author.kind === "human"), false, "不落人话行");
assert.equal(meRoomRows, 0, "不进 me-room");
assert.deepEqual(woken, [], "不唤醒 me");
assert.equal(pasted.length, 0, "不贴给模型");

const n = await call("POST /api/web/say", { room, text: ".bot /stop", nonce: "n2" });
assert.deepEqual(n.json, { ok: true, command: true });
assert.deepEqual(slashCalls[1], { room, text: "/stop", human: "alice", toUid: WID, named: { own: false } });

const miss = await call("POST /api/web/say", { room, text: ".nobody /kill", nonce: "n3" });
assert.equal(miss.status, 404, "未知成员不执行也不落成人话");
assert.equal(slashCalls.length, 2);

// 普通 `.me 你好` 仍走 me-room (行为不变)
const plain = await call("POST /api/web/say", { room, text: ".me 你好", nonce: "n4" });
assert.equal(plain.json.me, true, JSON.stringify(plain.json));
assert.equal(meRoomRows, 1, "普通 .me 文本落 me-room (计数器有效)");
assert.equal(slashCalls.length, 2, "普通 .me 文本不进 slash");

// ── 4. IM: `.me /kill` 解析为 tag=me + 正文 /kill (后续 isKillCommand 命中), 点名按发话人解析 ──
const msg = { msgid: "m", chatid: "wrX", chattype: "single", from: { userid: "alice" } } as never;
const out = composeInbound(msg, ".me /kill", () => false, (_m, t) => t, (_b, name, speaker) => `resolved:${name}:${speaker}`);
assert.equal(out.tag, "me");
assert.equal(out.text, "/kill");
console.log("named-slash ok");
