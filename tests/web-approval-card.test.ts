// web 接入点的审批授权卡: 账本 card op fold + web 传输 sendCard/updateCard + cardChannel 路由 + POST /api/web/card。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import pino from "pino";
import { ConfigSchema, type Config } from "../src/shared/config.js";
import { DAEMON, emptyRoom, applyOp, type RoomState, type Who } from "../src/shared/room.js";
import type { Card, CardAction } from "../src/shared/transport.js";
import { webRoomId } from "../src/shared/web-room.js";
import { WEB_COOKIE, WEB_CSRF_HEADER } from "../src/shared/brand-ids.js";
import { createWebTransport } from "../src/daemon/transport/web/index.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createWebChat, type WebChat } from "../src/daemon/web-chat.js";
import { bindCardChannel, roomOf } from "../src/daemon/approval.js";
import { uid } from "./room-fixture.js";

// ── 1. fold: card op 新增 / 同 id 覆盖 (updateCard) ──
const card1: Card = {
  id: "req-1", from: { label: "👮 .bot" }, title: "要执行命令", quote: { text: "ls -la" },
  facts: [{ label: "危险", value: "rm" }], buttons: [{ key: "req-1|allow", label: "✅ 允许", tone: "primary" }, { key: "req-1|deny", label: "❌ 拒绝" }],
};
{
  let s = emptyRoom("web:alice|w000000000001");
  s = applyOp(s, { op: "card", at: 100, room: s.id, card: card1 });
  assert.equal(s.cards.get("req-1")?.at, 100);
  assert.equal(s.cards.get("req-1")?.card.title, "要执行命令");
  const resolved: Card = { ...card1, buttons: [{ key: "noop:req-1", label: "✅ 已通过", inert: true }] };
  s = applyOp(s, { op: "card", at: 200, room: s.id, card: resolved });
  assert.equal(s.cards.size, 1, "同 id 覆盖, 不是第二张卡");
  assert.equal(s.cards.get("req-1")?.at, 100, "at 保留首发时刻");
  assert.equal(s.cards.get("req-1")?.updatedAt, 200);
  assert.equal(s.cards.get("req-1")?.card.buttons?.[0]?.label, "✅ 已通过");
  assert.equal(s.cards.get("req-1")?.card.buttons?.[0]?.inert, true);
}

// ── 2. web 传输 sendCard / updateCard: 经 onCard 落账本 ──
{
  const calls: Array<{ room: string; card: Card }> = [];
  const web = createWebTransport({ onCard: (room, card) => { calls.push({ room, card }); return true; } });
  assert.equal(web.caps.cards, "native");
  const wroom = webRoomId("alice", uid(7));
  const addr = { kind: "direct", chat: wroom } as const;
  assert.deepEqual(await web.sendCard(addr, card1), { ok: true, msgId: "req-1" });
  assert.deepEqual(calls[0], { room: wroom, card: card1 });
  const act: CardAction = {
    transport: "web", card: "req-1", key: "req-1|allow", selections: [], actor: "alice", at: 5,
    addr, handle: { transport: "web", data: { room: wroom } },
  };
  const resolved: Card = { ...card1, buttons: [{ key: "noop:req-1", label: "✅ 已通过", inert: true }] };
  assert.equal(await web.updateCard(act, resolved), true);
  assert.deepEqual(calls[1], { room: wroom, card: resolved });
  assert.equal(await web.updateCard({ transport: "web", card: "req-1", addr }, resolved), true, "CardRef 也能改卡");
  assert.equal(calls.length, 3);
  assert.equal(await web.updateCard({ ...act, addr: { kind: "direct", chat: "chat:x" } }, resolved), false, "非 web room 不改");
  // 未接 onCard: 保持旧行为 (sendCard no-op ok / updateCard false)
  const bare = createWebTransport();
  assert.deepEqual(await bare.sendCard(addr, card1), { ok: true });
  assert.equal(await bare.updateCard(act, resolved), false);
}

// ── 3. cardChannel: 本轮在 web room → 卡 (roomOf) 落到 web room, 其余原样 ──
{
  const wroom = webRoomId("alice", uid(7));
  bindCardChannel((key) => (key === "user:bot" ? wroom : key));
  assert.equal(roomOf("user:bot"), wroom);
  assert.equal(roomOf("chat:wrG"), "chat:wrG", "其它传输的 key 原样回落");
}

// ── 4. POST /api/web/card 路由级 ──
const WID = uid(7);
const wroom = webRoomId("alice", WID);
const dir = mkdtempSync(join(tmpdir(), "web-approval-card-"));
const cfg: Config = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: dir } });
const store = openRoomStore(join(dir, "rooms"));
const wiz: Record<string, { target: string; name: string }> = { [WID]: { target: "chat:wrG#bot", name: "bot" } };
let nowMs = 1_000_000;
const hub = createRoomHub({
  store, now: () => nowMs,
  wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r,
  mirror: async () => true,
  live: async () => true, idle: async () => true, activeAt: () => 0, inFlight: () => false, inApproval: () => false,
  interrupt: async () => undefined,
  paste: async () => "ok",
});
const actions: CardAction[] = [];
let actionHook: ((a: CardAction) => Promise<void>) | undefined;
const bytesSeq = (() => { let n = 0; return (len: number): Uint8Array => Uint8Array.from({ length: len }, (_, i) => (++n * 31 + i * 7) & 255); })();
const chat: WebChat = createWebChat({
  cfg: () => cfg, log: pino({ level: "silent" }), now: () => nowMs, rand: bytesSeq,
  state: (r): RoomState | undefined => store.get(r), roomIds: store.ids,
  write: (r, ops) => { hub.write(r, ops); }, append: (r, d) => hub.append(r, d),
  wizardByUid: (u) => (wiz[u] ? { uid: u, name: wiz[u]!.name } : undefined),
  wizardByNameOrUid: (q) => { const k = q.replace(/^\./, ""); const e = Object.entries(wiz).find(([u, w]) => u === k || w.name === k); return e ? { uid: e[0], name: e[1].name } : undefined; },
  nameOf: (h) => h,
  isContainer: async () => false,
  notify: () => undefined,
  linkOf: () => "http://127.0.0.1:7788/role?id=TICKET",
  onCardAction: async (a) => { actions.push(a); if (actionHook) await actionHook(a); },
});
interface Out { status: number; headers: Record<string, string | string[]>; json: any }
const call = async (route: string, o: { headers?: Record<string, string>; body?: unknown; csrf?: boolean } = {}): Promise<Out> => {
  const payload = o.body === undefined ? "" : JSON.stringify(o.body);
  const req = Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
    headers: { host: "127.0.0.1:7788", ...(o.csrf === false ? {} : { [WEB_CSRF_HEADER]: "1" }), ...o.headers },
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
const login = async (): Promise<string> => {
  const issued = chat.issue({ human: "alice", transport: "wecom" });
  assert.ok(issued.ok);
  if (!issued.ok) throw new Error("issue");
  const o = await call("POST /api/web/login", { body: { code: issued.short } });
  assert.equal(o.status, 200);
  return String(o.headers["set-cookie"]).split(";")[0]!;
};
// web 1:1 room (开房走真实路由)
const cookie = await login();
assert.match(cookie, new RegExp("^" + WEB_COOKIE + "="));
const opened = await call("POST /api/web/open", { headers: { cookie }, body: { to: "bot" } });
assert.equal(opened.status, 200);
assert.equal(opened.json.room, wroom);
// web 传输经 onCard 写账本
const web = createWebTransport({ onCard: (room, card) => { hub.write(room, [{ op: "card", at: nowMs, room, card }]); return true; } });
assert.deepEqual(await web.sendCard({ kind: "direct", chat: wroom }, card1), { ok: true, msgId: "req-1" });
const click = (body: object, headers: Record<string, string> = {}, csrf = true): Promise<Out> =>
  call("POST /api/web/card", { headers: { cookie, ...headers }, body, csrf });

// 闸: 无会话 401 / 缺 CSRF 403
assert.equal((await call("POST /api/web/card", { body: { room: wroom, card: "req-1", key: "req-1|allow" } })).status, 401);
assert.equal((await click({ room: wroom, card: "req-1", key: "req-1|allow" }, {}, false)).status, 403, "缺 x-corps-web");
// 不是自己的 web 对话 / 不存在的卡
const bobRoom = webRoomId("bob", WID);
store.ensure(bobRoom, { at: 1, kind: "wecom-dm", by: DAEMON });
hub.write(bobRoom, [{ op: "card", at: 1, room: bobRoom, card: card1 }]);
assert.equal((await click({ room: bobRoom, card: "req-1", key: "req-1|allow" })).status, 403, "别人的 web 房");
assert.equal((await click({ room: wroom, card: "nope", key: "x" })).status, 404, "卡片不存在");
// 参数校验
assert.equal((await click({ room: wroom, card: "req-1" })).status, 400);
// 有效点击: 路由成 CardAction (与企微/飞书同一处理链); 处理器 updateCard 把账本里的卡原地换成终态
actionHook = async (a) => {
  nowMs += 100;
  const ok = await web.updateCard(a, { ...card1, buttons: [{ key: "noop:req-1", label: "✅ 已通过", inert: true }] });
  assert.equal(ok, true);
};
const hit = await click({ room: wroom, card: "req-1", key: "req-1|allow" });
assert.equal(hit.status, 200);
assert.deepEqual(hit.json, { ok: true });
assert.equal(actions.length, 1);
const a0 = actions[0]!;
assert.equal(a0.transport, "web");
assert.equal(a0.card, "req-1");
assert.equal(a0.key, "req-1|allow");
assert.equal(a0.actor, "alice");
assert.deepEqual(a0.selections, []);
assert.deepEqual(a0.addr, { kind: "direct", chat: wroom });
assert.equal((a0.handle.data as { room?: string }).room, wroom);
const after = store.get(wroom)!.cards.get("req-1")!;
assert.equal(after.card.buttons?.[0]?.label, "✅ 已通过");
assert.equal(after.updatedAt, nowMs);
assert.equal(after.at, 1_000_000, "改卡不挪首发时刻");
// 选择卡 (askq / 投票) 的 selections 透传
const voteCard: Card = { id: "q-1", title: "选一个", choice: { name: "q", multi: true, options: [{ id: "0", label: "A" }, { id: "1", label: "B" }], submit: { key: "ASKQ|q-1|submit", label: "提交" } } };
await web.sendCard({ kind: "direct", chat: wroom }, voteCard);
const selHit = await click({ room: wroom, card: "q-1", key: "ASKQ|q-1|submit", selections: [{ question: "q", ids: ["0", "1"] }] });
assert.equal(selHit.status, 200);
assert.deepEqual(actions[1]?.selections, [{ question: "q", ids: ["0", "1"] }]);

console.log("web-approval-card.test.ts ok");
