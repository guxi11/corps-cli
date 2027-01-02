// 多人接入 §8 边界检查表 (docs/design/multi-deploy-cochannel.md §8.10 第 3 点「落地: 边界检查表」):
// 两个主人 (alice / bob) 各用自己的 /attach 码接一个节点 (A / B) 到同一个中枢; 中枢侧真 frameRoute + 真 hubSeat / feed / write / cards / busy,
// 逐帧验「A 碰不到 B」与「撤销后迟到的帧一律拒」。svr 层的一条 (A 撤销, B 的 hello 触发在线快照把 A 踢下线、B 不受影响;
// 帧按连接的握手 nodeId 转, 帧里自报的 nodeId 不作数) 在末段, 用假 daemon + 真 svr 升级口。
// 运行: npx tsx tests/node-multi-owner.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pino from "pino";
import WebSocket from "ws";
import { ConfigSchema } from "../src/shared/config.js";
import { CLOSE, generateNodeKey, handshakeHeaders, linkUrlOf } from "../src/shared/node-link.js";
import { nodeIdOf } from "../src/shared/node-registry.js";
import { parseRelayCardId } from "../src/shared/node-card.js";
import { DAEMON, whoKey, type Who } from "../src/shared/room.js";
import type { Card, CardAction, OutMsg, SendResult } from "../src/shared/transport.js";
import type { CardPort } from "../src/daemon/card-port.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createLeaveRooms } from "../src/daemon/room-leave.js";
import { createHubFeed } from "../src/daemon/node-feed.js";
import { createHubWrite } from "../src/daemon/node-write.js";
import { createHubCards } from "../src/daemon/node-card.js";
import { createNodeAttach } from "../src/daemon/node-attach.js";
import { createHubSeat, createKnownUid } from "../src/daemon/node-seat.js";
import { nodeTargetOf } from "../src/shared/node-seat.js";
import { loadWizardStore } from "../src/daemon/wizard.js";
import { busyEntryOf, type BusyEntry } from "../src/shared/node-busy.js";
import { createNodeLink } from "../src/svr/node-link.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const W = (id: string): Who => ({ kind: "wizard", id });
const H = (id: string): Who => ({ kind: "human", id });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, f: () => boolean, ms = 8_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error(`等不到: ${what}`); await sleep(20); }
};

type Res = { status: number; body: Record<string, unknown> };
const call = async (h: (...a: never[]) => unknown, body?: unknown, query = "", remoteAddress?: string): Promise<Res> => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {}, socket: remoteAddress ? { remoteAddress } : {} }) as unknown as IncomingMessage;
  let status = 0;
  let text = "";
  const res = { statusCode: 0, setHeader: () => undefined, end: (s: string) => { status = res.statusCode; text = s; } } as unknown as ServerResponse & { statusCode: number };
  await (h as unknown as (rq: IncomingMessage, rs: ServerResponse, u: URL) => Promise<void>)(req, res, new URL(`http://corps/x${query}`));
  return { status, body: JSON.parse(text) as Record<string, unknown> };
};

const dir = mkdtempSync(join(tmpdir(), "corps-multi-owner-"));
process.env.CORPS_HOME = dir;
delete process.env.CORPS_DAEMON_SOCK;
delete process.env.CORPS_STATE_DIR;
try {
  const hubDir = join(dir, "hub");
  mkdirSync(hubDir, { recursive: true });
  const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:alice", "user:bob"] }, approval: { approvers: ["user:op"] }, daemon: { stateDir: hubDir } });

  // ── 中枢: 名册 · room 账本 · hub · 与 index.ts 同形的 node 模块接线 ───────────────
  const hubW = loadWizardStore(join(hubDir, "wizards.json"));
  const lead = hubW.upsert("chat:wrG#lead", { name: "lead" });
  let feed: ReturnType<typeof createHubFeed> | undefined;
  const store = openRoomStore(join(hubDir, "rooms"), { onAppend: (id, ops) => feed?.notify(id, ops), archiveDir: join(hubDir, "rooms-archive") });
  const clock = () => Date.now();
  const hub = createRoomHub({
    store, log, now: clock,
    wizardOf: (u) => { const w = hubW.byUid(u); return w ? { target: w.target, name: w.name, ...(w.node ? { remote: { node: w.node, linkUp: true } } : {}) } : undefined; },
    nameOf: (w) => (w.kind === "wizard" ? "." + (hubW.byUid(w.id)?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, interrupt: async () => undefined, paste: async () => "ok",
  });
  const leaveRooms = createLeaveRooms({ uidOf: (t) => hubW.get(t)?.uid, roomIds: store.ids, roomState: (r) => store.get(r), write: (r, ops) => { hub.write(r, ops); }, log });
  const tombs = new Map<string, string>();
  const busyBoard = new Map<string, BusyEntry>();
  // nodeAttach 先建 (index.ts 同序); hubSeat / cards 经取值函数接上。
  // eslint-disable-next-line prefer-const
  let hs: ReturnType<typeof createHubSeat>;
  const sent: Array<{ room: string; card?: Card; m?: OutMsg; replyOn?: string }> = [];
  const im: CardPort = {
    sendCard: async (room, card) => { sent.push({ room, card }); return { ok: true, msgId: "m" } as SendResult; },
    send: async (room, m) => { sent.push({ room, m }); return { ok: true, msgId: "m" } as SendResult; },
    updateCard: async () => true,
    replyAt: async (on, m) => { sent.push({ room: `reply:${on.card}`, m, replyOn: on.actor }); return { ok: true, msgId: "m" } as SendResult; },
    reachable: () => true,
  };
  // eslint-disable-next-line prefer-const
  let na: ReturnType<typeof createNodeAttach>;
  const activeNode = (id: string) => na.nodes().find((n) => n.nodeId === id && n.revokedAt === undefined);
  const cards = createHubCards({ cards: im, cfg, log, waitMs: 150, redeliverMs: 100, nodeOf: (id) => { const n = activeNode(id); return n ? { owner: n.owner, label: n.label } : undefined; }, linked: () => true });
  let skew = 0; // nodeAttach 的钟 (兑换熔断的暂停窗口要拨过去)
  const notified: Array<{ who: string; md: string }> = [];
  na = createNodeAttach({
    cfg: () => cfg, log, now: () => Date.now() + skew,
    notify: (i, md) => { notified.push({ who: i.human, md }); },
    seat: (req, node) => hs.seat(req, node),
    seatsOf: (n) => feed!.seatTable(n),
    decline: (d, node) => hs.decline(d, node),
    preregister: (e, avoid, node) => hs.preregister(e, avoid, node),
    feed: () => feed,
    write: () => hubWrite.write,
    cards: () => cards,
    busy: (nodeId, f) => { const e = busyEntryOf(f, nodeId, (u) => hubW.byUid(u)?.node, Date.now()); busyBoard.set(nodeId, e); return { type: "ack", n: Object.keys(e.uids).length }; },
    revoked: (nodeId) => { busyBoard.delete(nodeId); hs.revoke(nodeId); cards.forget(nodeId); },
  });
  hs = createHubSeat({
    wizards: hubW, roomState: (r) => store.get(r), log, write: (r, ops) => { hub.write(r, ops); }, systemSay: (r, o) => { hub.systemSay(r, o); },
    operatorsOf: () => [], leaveRooms, isReplica: () => false,
    nodeOf: (id) => activeNode(id),
    tombs: { add: (u, n) => { tombs.set(u, n); }, nodeOf: (u) => tombs.get(u) },
    knownUid: createKnownUid({ ids: store.ids, roomState: (r) => store.get(r), archived: store.archived, log }), // 与 index.ts 同一个
    forgetBusy: (nodeId, uid) => { const e = busyBoard.get(nodeId); if (e) { const { [uid]: _drop, ...uids } = e.uids; busyBoard.set(nodeId, { ...e, uids }); } },
  });
  feed = createHubFeed({ ids: store.ids, opsAfter: store.opsAfter, roomState: (r) => store.get(r), remotes: () => hubW.all(), nameOf: (u) => hubW.byUid(u)?.name, write: (r, ops) => { hub.write(r, ops); }, log });
  const hubWrite = createHubWrite({ stateDir: hubDir, nodeOf: (u) => hubW.byUid(u)?.node, roomState: (r) => store.get(r), append: (room, d) => hub.append(room, d), log });

  let seq = 1;
  const frame = async (nodeId: string, f: Record<string, unknown>): Promise<Res & { f: Record<string, unknown> }> => {
    const r = await call(na.routes["POST /node/frame"]!, { nodeId, connId: `c-${nodeId}`, frame: { v: 1, ...f, seq: seq++ } });
    return { ...r, f: ((r.body.frames as Array<Record<string, unknown>> | undefined) ?? [])[0] ?? {} };
  };

  // ── 1. 主人 = 发码人: 各自的 /attach 码兑换, redeem 体里自报的 owner 不作数; 同一把钥匙拿别人的码 = owner-mismatch ──
  const keyA = generateNodeKey(), keyB = generateNodeKey();
  const [A, B] = [nodeIdOf(keyA.pubkey), nodeIdOf(keyB.pubkey)];
  const codeOf = async (as: string): Promise<string> => {
    const r = await call(na.routes["POST /node/code"]!, { as });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return String(r.body.short);
  };
  const redeemA = await call(na.routes["POST /node/redeem"]!, { code: await codeOf("user:alice"), pubkey: keyA.pubkey, label: "alice-mac", owner: "wecom:bob" });
  const redeemB = await call(na.routes["POST /node/redeem"]!, { code: await codeOf("user:bob"), pubkey: keyB.pubkey, label: "bob-pc", owner: "wecom:alice" });
  assert.deepEqual([redeemA.status, redeemA.body.nodeId, redeemA.body.owner], [200, A, "wecom:alice"], "A 的主人 = alice (发码人), 体里的 owner 不收");
  assert.deepEqual([redeemB.status, redeemB.body.nodeId, redeemB.body.owner], [200, B, "wecom:bob"]);
  const steal = await call(na.routes["POST /node/redeem"]!, { code: await codeOf("user:bob"), pubkey: keyA.pubkey, label: "x" });
  assert.deepEqual([steal.status, steal.body.code], [409, "owner-mismatch"], "bob 的码不能把 A 改到 bob 名下");
  assert.equal(activeNode(A)?.owner, "wecom:alice");
  ok("主人 = 发码人: redeem 自报 owner 不作数; 同一把钥匙拿别人的码 = 409 owner-mismatch, 主人不变");

  // ── 1b. 限频: 兑换每来源 5 次失败 = 429; 全局失败超限 = 熔断 (暂停兑换 + 作废全部未用的码, 各发码人知会一次); 签发按人限额 ──
  const codeAlice = await codeOf("user:alice"), codeBob = await codeOf("user:bob");
  const guess = (ip: string) => call(na.routes["POST /node/redeem"]!, { code: "AAAAAAAAAA", pubkey: generateNodeKey().pubkey, label: "x" }, "", ip);
  const perIp: number[] = [];
  for (let i = 0; i < 6; i++) perIp.push((await guess("203.0.113.7")).status);
  assert.deepEqual(perIp, [401, 401, 401, 401, 401, 429], "同一来源第 6 次 = 429 rate-limited");
  assert.equal((await guess("203.0.113.8")).status, 401, "别的来源不受那一个来源的限");
  for (let i = 0; i < 15; i++) await guess(`198.51.100.${i}`);
  const paused = await call(na.routes["POST /node/redeem"]!, { code: codeAlice, pubkey: generateNodeKey().pubkey, label: "x" }, "", "192.0.2.1");
  assert.deepEqual([paused.status, paused.body.code], [429, "rate-limited"], "全局熔断: 真码也暂停兑换");
  const alerts = notified.filter((n) => /兑换失败过多/.test(n.md)).map((n) => n.who).sort();
  assert.deepEqual(alerts, ["alice", "bob"], "两个发码人各知会一次");
  skew += 61_000;
  for (const c of [codeAlice, codeBob]) {
    const r = await call(na.routes["POST /node/redeem"]!, { code: c, pubkey: generateNodeKey().pubkey, label: "x" }, "", "192.0.2.2");
    assert.equal(r.status, 401, "熔断作废了未用的码");
  }
  assert.equal(na.nodes().length, 2, "没有多登记节点");
  const issued: number[] = [];
  for (let i = 0; i < 10; i++) issued.push((await call(na.routes["POST /node/code"]!, { as: "user:alice" })).status);
  assert.equal(issued.filter((s) => s === 429).length, 2, "alice 一小时签发上限 10 (之前已签 2 张)");
  assert.equal((await call(na.routes["POST /node/code"]!, { as: "user:bob" })).status, 200, "bob 的签发额度不受 alice 影响");
  assert.equal((await call(na.routes["POST /node/code"]!, { as: "user:mallory" })).status, 403, "不在 allowFrom 的人不能签发");
  ok("限频: 兑换每来源 5 次失败后 429 (别的来源不受影响); 全局失败超限熔断 = 暂停 + 作废双方未用的码并各知会一次; 签发按人 10/小时, 不在 allowFrom 不签");

  // rooms: G (alice + bob 都在) · GA (只有 alice) · GB (只有 bob)
  const [G, GA, GB] = ["chat:wrG", "chat:wrGA", "chat:wrGB"];
  for (const [r, humans] of [[G, ["alice", "bob"]], [GA, ["alice"]], [GB, ["bob"]]] as const) {
    store.ensure(r, { at: 1, kind: "wecom-group", by: DAEMON });
    hub.write(r, [{ op: "join", at: 2, room: r, who: W(lead.uid!), ord: 1, via: "founder", by: DAEMON }]);
    for (const h of humans) assert.ok(hub.append(r, { author: H(h), kind: "say", text: `${h} 在这`, origin: "inbound" }).ok);
  }

  // ── 2. hello: owner 取登记表 (帧里自报的不收); 预登记别人节点的 uid = 跳过 (uid-taken), 记录仍属原节点 ─────────
  const [uA, uB, uA2] = ["w0000000a0001", "w0000000b0001", "w0000000a0002"];
  const helloB = await frame(B, { type: "hello", node: { nodeId: B, label: "bob-pc", corps: "t" }, owner: "wecom:alice", seatable: [{ uid: uB, name: "bee" }] });
  assert.equal(helloB.f.owner, "wecom:bob", "ack 的 owner 是登记表的");
  const helloA = await frame(A, { type: "hello", node: { nodeId: A, label: "alice-mac", corps: "t" }, owner: "wecom:bob", seatable: [{ uid: uA, name: "ant" }, { uid: uB, name: "bee-stolen" }, { uid: uA2, name: "ant2" }] });
  assert.equal(helloA.f.owner, "wecom:alice");
  assert.deepEqual((helloA.f.seatable as Array<{ uid: string }>).map((x) => x.uid).sort(), [uA, uA2].sort(), "B 的 uid 不进 A 的 ack");
  assert.deepEqual([hubW.byUid(uB)?.node, hubW.byUid(uB)?.owner, hubW.byUid(uB)?.name], [B, "wecom:bob", "bee"], "B 的记录不被 A 的预登记改");
  assert.deepEqual([hubW.byUid(uA)?.node, hubW.byUid(uA)?.owner], [A, "wecom:alice"], "A 的远端记录 owner = 登记表");
  ok("hello: ack / 远端记录的 owner 取 nodes.json, 帧里自报的不收; A 预登记 B 的 uid = 跳过, B 的记录 (node / owner / 名字) 不动");

  // ── 3. seat.req: A 认领 B 的 uid = uid-taken; A 的主人不在的 room = room-refused; 帧里自报 owner 不作数 ───────
  const seatReq = (nodeId: string, uid: string, room: string, extra: Record<string, unknown> = {}) =>
    frame(nodeId, { type: "seat.req", idem: randomBytes(4).toString("hex"), uid, name: hubW.byUid(uid)?.name ?? "x", room, ...extra });
  assert.equal((await seatReq(A, uB, G)).f.code, "uid-taken", "A 拿 B 的 uid 入座");
  assert.equal((await seatReq(A, uA, GB)).f.code, "room-refused", "alice 不在 GB");
  const sA = await seatReq(A, uA, G, { owner: "wecom:bob" });
  assert.equal(sA.f.ok, true, JSON.stringify(sA.f));
  assert.equal(hubW.byUid(uA)?.owner, "wecom:alice", "seat.req 自报 owner 不收");
  assert.equal((await seatReq(B, uB, GB)).f.ok, true);
  ok("seat.req: A 认领 B 的 uid = uid-taken; 进 alice 不在的 room = room-refused; owner 一律取登记表");

  // ── 4. 主人点名自动入座只认本人节点的成员 (§8.9-2) ────────────────────────────────
  assert.equal(hs.mentionSeat({ room: G, uid: uB, author: H("alice") }), false, "alice 点名 B 的成员 = 不入座");
  assert.ok(!store.get(G)!.members.has(whoKey(W(uB))));
  assert.equal(hs.mentionSeat({ room: GA, uid: uB, author: H("alice") }), false, "alice 在只有她的 room 点名 B 的成员 = 不入座");
  assert.equal(hs.mentionSeat({ room: G, uid: uB, author: H("bob") }), true, "bob 点名自己节点的成员 = 入座");
  assert.equal(hs.mentionSeat({ room: G, uid: uA2, author: H("bob") }), false, "bob 点名 A 的成员 = 不入座");
  ok("主人点名自动入座: 只认本人节点的 seatable 成员; A 的主人点名 B 的成员 (及反之) 不入座");
  // 现在: uA 在 G; uB 在 G、GB; uA2 没入座。

  // ── 5. pull: seats 只列本节点的; 只在 B 在座的 room 给 A 的是 gone 空段; 同 room 的账本行照给 (那本来就是 A 在座的 room) ──
  const bobOnly = hub.append(GB, { author: H("bob"), kind: "say", text: "GB 里的私事", origin: "inbound" });
  assert.ok(bobOnly.ok);
  const pA = await frame(A, { type: "pull", cursors: { [GB]: 0, [G]: 0 }, waitMs: 50 });
  const roomsA = pA.f.rooms as Array<{ room: string; ops: unknown[]; gone?: boolean; rev: number }>;
  const gbA = roomsA.find((r) => r.room === GB);
  assert.deepEqual([gbA?.ops.length, gbA?.gone, gbA?.rev], [0, true, 0], "GB (只有 B 在座) 对 A = gone 空段, 一个 op 都不给");
  assert.ok(!JSON.stringify(pA.f).includes("GB 里的私事"));
  assert.ok((roomsA.find((r) => r.room === G)?.ops.length ?? 0) > 0, "G 是 A 在座的 room, 账本照给");
  assert.deepEqual((pA.f.seats as Array<{ uid: string }>).map((s) => s.uid).sort(), [uA, uA2].sort(), "rows.seats 只有 A 的 uid");
  ok("pull: rows.seats 只列本节点 uid; 只有 B 在座的 room 对 A = gone 空段; 同在 G 的账本行照给");

  // ── 6. seen / write (as) / seat.decline / busy: A 冒 B 的 uid 一律拒, B 的状态不动 ───────────────────────
  const maxG = store.get(G)!.seq;
  const seenB = await frame(A, { type: "seen", idem: "seen-x1-idemxx", uid: uB, room: G, upTo: maxG });
  assert.equal(seenB.f.code, "not-seated", "A 替 B 的成员报 seen");
  const before = store.get(G)!.msgs.length;
  const w1 = await frame(A, { type: "write", idem: "wr-1-idemxx", room: G, as: uB, kind: "say", draft: { text: "冒充 bee" } });
  assert.equal(w1.f.code, "not-seated", "A 以 B 的 uid 写");
  const w2 = await frame(A, { type: "write", idem: "wr-2-idemxx", room: GB, as: uA, kind: "say", draft: { text: "闯 GB" } });
  assert.equal(w2.f.code, "not-seated", "A 的成员写它没入座的 GB");
  assert.equal(store.get(G)!.msgs.length, before, "没落行");
  // 幂等键按 nodeId 隔开: B 用同一个 idem 写, 不会拿到 A 那条的 replay
  const wA = await frame(A, { type: "write", idem: "same-01-idemxx", room: G, as: uA, kind: "say", draft: { text: "ant 说" } });
  const wB = await frame(B, { type: "write", idem: "same-01-idemxx", room: G, as: uB, kind: "say", draft: { text: "bee 说" } });
  assert.equal(wA.f.ok, true, JSON.stringify(wA.f));
  assert.equal(wB.f.ok, true, JSON.stringify(wB.f));
  assert.notEqual(wA.f.id, wB.f.id);
  assert.ok(!wB.f.replay, "B 同键不是 A 的重放");
  const rowA = store.get(G)!.msgs.find((m) => m.id === wA.f.id)!;
  assert.deepEqual(rowA.author, W(uA), "作者按 as 重写");
  const dec = await frame(A, { type: "seat.decline", idem: "dec-1-idemxx", uid: uB, why: "retired" });
  assert.equal(dec.f.code, "not-yours");
  const decRoom = await frame(A, { type: "seat.decline", idem: "dec-2-idemxx", uid: uB, room: G, why: "local-room" });
  assert.equal(decRoom.f.code, "not-yours");
  assert.ok(store.get(G)!.members.has(whoKey(W(uB))) && hubW.byUid(uB), "B 的成员还在座、记录还在");
  assert.equal((await frame(B, { type: "busy", uids: { [uB]: { busy: true, parked: "card" } } })).f.n, 1);
  const bA = await frame(A, { type: "busy", uids: { [uA]: { busy: false, parked: false }, [uB]: { busy: false, parked: false } } });
  assert.equal(bA.f.n, 1, "A 的 busy 帧里 B 的 uid 丢掉");
  assert.deepEqual(Object.keys(busyBoard.get(A)!.uids), [uA]);
  assert.deepEqual(busyBoard.get(B)!.uids[uB], { busy: true, parked: "card" }, "B 的忙闲快照不被 A 改");
  ok("seen / write(as) / seat.decline / busy: A 冒 B 的 uid 一律拒 (not-seated / not-yours / 丢条目), 不落行不改 B; 幂等键按 nodeId 隔开");

  // ── 7. card.*: 卡发登记主人的单聊; 点击只认本节点主人、只送发卡那个节点; 别的节点 update / 就地回话碰不到 ──────
  const cardOf = (id: string): Card => ({ id, title: "Bash", buttons: [{ key: `${id}|allow`, label: "允许" }, { key: `${id}|deny`, label: "拒绝" }] });
  const csA = await frame(A, { type: "card.send", card: cardOf("ra1"), owner: "wecom:bob" });
  const csB = await frame(B, { type: "card.send", card: cardOf("rb1"), owner: "wecom:alice" });
  assert.deepEqual([csA.f.ok, csB.f.ok], [true, true]);
  const hubCardA = sent.find((s) => s.card?.id === csA.f.card)!, hubCardB = sent.find((s) => s.card?.id === csB.f.card)!;
  assert.equal(hubCardA.room, "user:alice", "A 的卡发 alice 单聊 (自报 owner 不作数)");
  assert.equal(hubCardB.room, "user:bob");
  assert.equal(parseRelayCardId(hubCardA.card!.id)?.nodeId, A);
  // A 发一张 id 伪装成 B 转发卡的卡: 中枢按发卡节点包一层, 点击仍归 A
  const csFake = await frame(A, { type: "card.send", card: cardOf(`nr-${B}-rb1`) });
  assert.equal(parseRelayCardId(String(csFake.f.card))?.nodeId, A, "卡 id 前缀由中枢按发卡节点加, 伪装不了别的节点");
  const clickOf = (card: string, key: string, actor: string): CardAction =>
    ({ transport: "wecom", card, key, selections: [], actor, at: Date.now(), addr: { kind: "direct", chat: actor }, handle: { transport: "wecom", data: {} } });
  // bob 点 A 的卡 = 拒 (不进队列); alice 点 A 的卡 = 只进 A 的队列
  await cards.click(clickOf(hubCardA.card!.id, "ra1|allow", "bob"));
  assert.equal(cards.status().clicks, 0, "bob 点 A 的卡不转");
  assert.ok(sent.some((s) => s.replyOn === "bob" && /不是这张卡所属成员的主人/.test(String(s.m?.md))), "bob 收到拒绝");
  await cards.click(clickOf(String(csFake.f.card), `nr-${B}-rb1|allow`, "bob"));
  assert.equal(cards.status().clicks, 0, "伪装卡的点击按 A 的主人判, bob 点不动");
  const clicking = cards.click(clickOf(hubCardA.card!.id, "ra1|allow", "alice"));
  const pullB = await frame(B, { type: "card.pull", waitMs: 60 });
  assert.deepEqual(pullB.f.clicks, [], "B 的 card.pull 拿不到 A 的点击");
  const pullA = await frame(A, { type: "card.pull", waitMs: 60 });
  const clicksA = pullA.f.clicks as Array<{ clickId: string; ref: string; actor: string }>;
  assert.deepEqual(clicksA.map((c) => [c.ref, c.actor]), [["ra1", "alice"]]);
  const clickId = clicksA[0]!.clickId;
  assert.deepEqual((await frame(B, { type: "card.update", clickId, card: cardOf("evil") })).f.unknown, true, "B 改不了 A 那次点击的卡");
  const n0 = sent.length;
  await frame(B, { type: "card.send", msg: { md: "B 想回在 A 的点击处" }, clickId });
  assert.equal(sent[n0]?.room, "user:bob", "B 带 A 的 clickId 就地回话 → 只落 B 主人的单聊, 不回到 A 的点击处");
  assert.equal((await frame(A, { type: "card.update", clickId })).f.applied !== undefined, true);
  await clicking;
  ok("card.*: 卡按登记主人发 (自报 owner / 伪装 id 不作数); 点击只认本节点主人、只送发卡节点; 别的节点 update / 就地回话碰不到");

  // ── 8. 撤销 A: 在途的 pull 只回空段; 之后 A 的每种帧 403 不落行; B 照常; links 回包点名 A; A 的旧 uid 不能被 B 认领 ──
  const parked = frame(A, { type: "pull", cursors: { [G]: store.get(G)!.rev }, waitMs: 2_000 });
  await sleep(30);
  const rv = await call(na.routes["POST /node/revoke"]!, { node: A });
  assert.equal(rv.status, 200);
  assert.ok(!store.get(G)!.members.has(whoKey(W(uA))) && !hubW.byUid(uA), "A 的成员离座、记录删了");
  assert.ok(hub.append(G, { author: H("bob"), kind: "say", text: "撤销之后的话", origin: "inbound" }).ok);
  const late = await parked;
  assert.ok(!JSON.stringify(late.f).includes("撤销之后的话"), "撤销前挂着的 pull 醒来也拿不到撤销后的行");
  const rowsNow = (): number => [G, GA, GB].reduce((n, r) => n + store.get(r)!.rev, 0);
  const n1 = rowsNow();
  const lateFrames: Array<Record<string, unknown>> = [
    { type: "hello", node: { nodeId: A, label: "alice-mac", corps: "t" }, seatable: [{ uid: uA, name: "ant" }] },
    { type: "seat.req", idem: "late-1-idemxx", uid: uA, name: "ant", room: G },
    { type: "seat.decline", idem: "late-2-idemxx", uid: uA, why: "retired" },
    { type: "pull", cursors: { [G]: 0 }, waitMs: 10 },
    { type: "seen", idem: "late-3-idemxx", uid: uA, room: G, upTo: 1 },
    { type: "write", idem: "late-4-idemxx", room: G, as: uA, kind: "say", draft: { text: "迟到的写" } },
    { type: "busy", uids: { [uA]: { busy: false, parked: false } } },
    { type: "card.send", card: cardOf("ra2") },
    { type: "card.pull", waitMs: 10 },
    { type: "card.update", clickId },
    { type: "detach" },
  ];
  for (const f of lateFrames) {
    const r = await frame(A, f);
    assert.deepEqual([r.status, r.body.code], [403, "revoked"], `撤销后的 ${String(f.type)}`);
  }
  assert.equal(rowsNow(), n1, "迟到的帧一行都没落");
  assert.equal(busyBoard.has(A), false);
  assert.equal(hubW.byUid(uA), undefined, "迟到的 hello / seat.req 没把记录建回来");
  assert.equal((await call(na.routes["GET /node/key"]!, undefined, `?id=${A}`)).status, 403, "握手查钥 = revoked");
  const links = await call(na.routes["POST /node/links"]!, { links: [{ nodeId: A, connId: "ca" }, { nodeId: B, connId: "cb" }] });
  assert.deepEqual(links.body.revoked, [A], "在线快照回包点名 A, svr 就地 4001");
  // B 不受影响, 且不能认领 A 的旧 uid (墓碑)
  assert.equal((await frame(B, { type: "pull", cursors: {}, waitMs: 10 })).f.type, "rows");
  const reB = await frame(B, { type: "hello", node: { nodeId: B, label: "bob-pc", corps: "t" }, seatable: [{ uid: uB, name: "bee" }, { uid: uA, name: "ant" }] });
  assert.deepEqual((reB.f.seatable as Array<{ uid: string }>).map((x) => x.uid), [uB], "A 的旧 uid 不给 B 预登记");
  assert.equal((await seatReq(B, uA, G)).f.code, "uid-taken", "A 的旧 uid 不给 B 入座");
  // A 撤销前发出的卡: alice 再点也不转 (节点已撤销)
  await cards.click(clickOf(hubCardA.card!.id, "ra1|deny", "alice"));
  assert.equal(cards.status().clicks, 0);
  assert.equal(hs.mentionSeat({ room: G, uid: uA2, author: H("alice") }), false, "撤销后主人点名不入座");
  ok("撤销 A: 在途 pull 拿不到撤销后的行; hello / seat / decline / pull / seen / write / busy / card.* / detach 一律 403 不落行; 查钥 403、links 点名; B 照常且不能认领 A 的旧 uid");

  // ── 8b. 一跳 (§8.8): 本部署作为节点拿到的副本 room R (上游成员 ux 在座)。B 预登记 ux (本部署名册里没有它, 收得下) 再在 pull 游标里报 R ——
  //        不能被当成「在座」拿到上游账本; seen 也拒。(修复前 classify 对游标 room 不看 isReplica, 回 R 的全部 op。)
  {
    const R = "chat:wrUpstream";
    const ux = "w00000000c0de";
    store.ensure(R, { at: 1, kind: "wecom-group", by: DAEMON });
    hub.write(R, [{ op: "join", at: 2, room: R, who: W(ux), ord: 1, via: "founder", by: DAEMON }]);
    assert.ok(hub.append(R, { author: H("carol"), kind: "say", text: "上游中枢的私事", origin: "inbound" }).ok);
    hub.write(R, [{ op: "leave", at: 3, room: R, who: W(ux), by: DAEMON }]); // 上游那边 ux 后来离座: 修复前下游按「本节点 uid 的 leave 为止」拿到前面全部
    // 另一间副本 RA 已归档、归档快照里 ux 在座: 修复前 classify 直接当在座, 给全量
    const RA = "chat:wrUpArc";
    store.ensure(RA, { at: 1, kind: "wecom-group", by: DAEMON });
    hub.write(RA, [{ op: "join", at: 2, room: RA, who: W(ux), ord: 1, via: "founder", by: DAEMON }]);
    assert.ok(hub.append(RA, { author: H("carol"), kind: "say", text: "上游归档 room 的私事", origin: "inbound" }).ok);
    const isReplica = (r: string): boolean => r === R || r === RA;
    const feedR = createHubFeed({
      ids: () => store.ids().filter((r) => !isReplica(r)), isReplica, opsAfter: store.opsAfter, roomState: (r) => store.get(r), remotes: () => hubW.all(), nameOf: (u) => hubW.byUid(u)?.name,
      archived: (r) => (r === RA ? { state: store.get(RA)!, rev: store.get(RA)!.rev } : undefined),
      write: (r, ops) => { hub.write(r, ops); }, log,
    });
    const hello = await frame(B, { type: "hello", node: { nodeId: B, label: "bob-pc", corps: "t" }, seatable: [{ uid: uB, name: "bee" }, { uid: ux, name: "upstream" }] });
    // 第一道: ux 在本部署账本里出现过 (副本 R / RA 的 everMembers) → 预登记 uid-taken, 不建记录
    assert.ok(!(hello.f.seatable as Array<{ uid: string }>).some((x) => x.uid === ux), "ux 出现在本部署账本里: 预登记不收");
    assert.equal(hubW.byUid(ux), undefined);
    // 第二道 (老中枢已建过记录 / 第一道漏了): 直接给 B 建一条 ux 的远端记录, 下行也不能把副本给它
    hubW.upsert(nodeTargetOf(B, ux), { uid: ux, name: "upstream", node: B, kind: "worker" });
    const got = await feedR.pull(B, { cursors: { [R]: 0, [RA]: 0 }, waitMs: 10 });
    for (const room of [R, RA]) {
      const seg = (got.rooms as Array<{ room: string; ops: unknown[]; gone?: boolean }>).find((r) => r.room === room);
      assert.deepEqual([seg?.ops.length, seg?.gone], [0, true], `副本 room ${room} 对下游 = gone 空段`);
    }
    assert.ok(!JSON.stringify(got).includes("上游"), "上游账本一行都不给");
    const again = await feedR.pull(B, { cursors: {}, waitMs: 10 });
    assert.ok(!(again.seats as Array<{ rooms: string[] }>).some((x) => x.rooms.includes(R) || x.rooms.includes(RA)), "副本 room 也没被记进入座缓存");
    assert.equal(feedR.seen(B, { idem: "seen-up-idemxx", uid: ux, room: R, upTo: 1 }).code, "room-refused");
    ok("一跳: 下游预登记副本 room 里的 uid = uid-taken; 就算有记录, 游标里报副本 room (上游已离座 / 已归档) = gone 空段、不给 op、不进入座缓存; seen 拒");
    hubW.drop(nodeTargetOf(B, ux));
  }

  // ── 8c. 被 forget 的 uid 不许别的节点认领 (A.4「入座 uid 只查名册」): 中枢本地成员 loc 在 G / 归档 room GX 待过, 后来被 forget
  //        (名册删了、没墓碑)。B 从下行账本里看得到它的 uid —— 拿它预登记 / seat.req 一律 uid-taken; 活 room 与归档 room 各一例。
  {
    const loc = hubW.upsert("chat:wrG#loc", { name: "loc" });
    const L = loc.uid!;
    hub.write(G, [{ op: "join", at: clock(), room: G, who: W(L), ord: store.get(G)!.nextOrd, via: "invite", by: DAEMON }]);
    assert.ok(hub.append(G, { author: W(L), kind: "say", text: "loc 的工作记录", origin: "tool" }).ok);
    hub.write(G, [{ op: "leave", at: clock(), room: G, who: W(L), by: DAEMON }]);
    const arcLoc = hubW.upsert("chat:wrGX#arcloc", { name: "arcloc" });
    const X = arcLoc.uid!;
    const GX = "adhoc:gx";
    store.ensure(GX, { at: 1, kind: "adhoc", by: DAEMON });
    hub.write(GX, [{ op: "join", at: 2, room: GX, who: W(X), ord: 1, via: "founder", by: DAEMON }]);
    assert.ok(hub.append(GX, { author: W(X), kind: "say", text: "归档前的话", origin: "tool" }).ok);
    hub.write(GX, [{ op: "leave", at: 3, room: GX, who: W(X), by: DAEMON }]);
    const arc = await store.archive(GX, { idleMs: 1, now: Date.now() + 60_000 });
    assert.ok(arc.ok, JSON.stringify(arc));
    assert.ok(store.archived().get(GX)?.everWizards?.includes(X), "归档索引记下 everWizards (它已离座, members 里没有)");
    assert.ok(!store.archived().get(GX)!.members.some((m) => m.who.id === X));
    hubW.drop(loc.target); hubW.drop(arcLoc.target); // forget: 名册没了, 没有墓碑
    assert.ok(!hubW.byUid(L) && !tombs.has(L) && !hubW.byUid(X));
    const hello = await frame(B, { type: "hello", node: { nodeId: B, label: "bob-pc", corps: "t" }, seatable: [{ uid: uB, name: "bee" }, { uid: L, name: "loc" }, { uid: X, name: "arcloc" }] });
    assert.deepEqual((hello.f.seatable as Array<{ uid: string }>).map((x) => x.uid), [uB], "forget 过的 uid 不收");
    assert.ok(!hubW.byUid(L) && !hubW.byUid(X), "不建记录");
    assert.equal((await seatReq(B, L, G)).f.code, "uid-taken", "seat.req 同样拒");
    assert.equal((await seatReq(B, X, G)).f.code, "uid-taken");
    assert.ok(store.archived().has(GX), "判定不解档");
    // B 认回自己的 uid 照常 (已有记录不走扫描); 新的、账本里没出现过的 uid 照常收
    const fresh = "w0000000b0002";
    const again = await frame(B, { type: "hello", node: { nodeId: B, label: "bob-pc", corps: "t" }, seatable: [{ uid: uB, name: "bee" }, { uid: fresh, name: "bee2" }] });
    assert.deepEqual((again.f.seatable as Array<{ uid: string }>).map((x) => x.uid).sort(), [uB, fresh].sort());
    ok("forget 过的 uid (活 room 的 everMembers / 归档索引的 everWizards, 都不解档) → 别的节点预登记 / seat.req 一律 uid-taken; 本节点已有的与全新 uid 照常");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ── 9. svr: 帧按连接的握手 nodeId 转 (帧体里写别的 nodeId 不作数); A 撤销后, B 的 hello 触发在线快照把 A 以 4001 踢下线, B 不受影响 ──
{
  const root = mkdtempSync(join(tmpdir(), "corps-multi-owner-svr-"));
  const sock = join(root, "d.sock");
  const HUB = "hubhost:0123abcd";
  const kA = generateNodeKey(), kB = generateNodeKey();
  const [A, B] = [nodeIdOf(kA.pubkey), nodeIdOf(kB.pubkey)];
  const reg = new Map([[A, { pubkey: kA.pubkey, revoked: false }], [B, { pubkey: kB.pubkey, revoked: false }]]);
  const forwarded: Array<{ nodeId: string; type: string; claimed?: unknown }> = [];
  const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return c.length ? JSON.parse(Buffer.concat(c).toString()) : {};
  };
  const fakeDaemon = createServer(async (req, res) => {
    const send = (s: number, b: unknown): void => { res.statusCode = s; res.end(JSON.stringify(b)); };
    const u = new URL(req.url!, "http://x");
    if (u.pathname === "/node/key") {
      const r = reg.get(u.searchParams.get("id") ?? "");
      if (!r) return send(404, { ok: false, code: "unknown-node", reason: "未登记" });
      if (r.revoked) return send(403, { ok: false, code: "revoked", reason: "已撤销" });
      return send(200, { ok: true, pubkey: r.pubkey, hubId: HUB, owner: "wecom:x", label: "l" });
    }
    if (u.pathname === "/node/frame") {
      const b = await body(req);
      const f = b.frame as { type: string; seq: number; nodeId?: unknown };
      forwarded.push({ nodeId: String(b.nodeId), type: f.type, claimed: f.nodeId });
      if (reg.get(String(b.nodeId))?.revoked) return send(403, { ok: false, code: "revoked", reason: "已撤销" });
      if (f.type === "hello") return send(200, { frames: [{ type: "ack", re: f.seq, hubId: HUB, seats: [], hubTime: Date.now() }] });
      return send(200, { frames: [{ type: "rows", re: f.seq, rooms: [] }] });
    }
    if (u.pathname === "/node/links") {
      const b = await body(req);
      return send(200, { ok: true, revoked: (b.links as Array<{ nodeId: string }>).filter((l) => reg.get(l.nodeId)?.revoked).map((l) => l.nodeId) });
    }
    send(404, {});
  });
  await new Promise<void>((r) => fakeDaemon.listen(sock, () => r()));
  const bag = new Map<string, unknown>();
  const gen = createNodeLink({ log, bag, daemonSock: sock, isPublic: () => false, allowFrom: () => [], daemonToken: () => "tok" });
  const svr: Server = createServer((_q, res) => { res.statusCode = 404; res.end(); });
  svr.on("upgrade", (req, s, head) => gen.upgrade(req, s, head));
  await new Promise<void>((r) => svr.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(svr.address() as { port: number }).port}`;
  const connect = async (key: typeof kA, nodeId: string): Promise<{ ws: WebSocket; closed: () => number | undefined; got: Array<Record<string, unknown>> }> => {
    const ws = new WebSocket(linkUrlOf(base), { headers: handshakeHeaders(key.privatePem, { nodeId, hubId: HUB, ts: Date.now(), nonce: randomBytes(16).toString("base64url") }) });
    let code: number | undefined;
    const got: Array<Record<string, unknown>> = [];
    ws.on("message", (d) => got.push(JSON.parse(d.toString()) as Record<string, unknown>));
    ws.on("close", (c) => { code = c; });
    ws.on("error", () => undefined);
    await new Promise<void>((r, j) => { ws.on("open", () => r()); ws.on("unexpected-response", () => j(new Error("拒连"))); ws.on("close", (c) => j(new Error(`升级前断开 (${c})`))); });
    return { ws, closed: () => code, got };
  };
  try {
    const a = await connect(kA, A);
    a.ws.send(JSON.stringify({ v: 1, type: "hello", seq: 1, node: { nodeId: A, label: "a", corps: "t" } }));
    await until("A hello ack", () => a.got.some((f) => f.type === "ack"));
    a.ws.send(JSON.stringify({ v: 1, type: "pull", seq: 2, nodeId: B, cursors: {} }));
    await until("A 的 pull 转到 daemon", () => forwarded.some((f) => f.type === "pull"));
    assert.deepEqual(forwarded.filter((f) => f.type === "pull").map((f) => [f.nodeId, f.claimed]), [[A, B]], "帧体自报 nodeId = B, svr 仍按握手 nodeId = A 转");
    reg.get(A)!.revoked = true;
    const b = await connect(kB, B);
    b.ws.send(JSON.stringify({ v: 1, type: "hello", seq: 1, node: { nodeId: B, label: "b", corps: "t" } }));
    await until("A 被在线快照踢下线", () => a.closed() !== undefined, 5_000);
    assert.equal(a.closed(), CLOSE.revoked, "A 以 4001 断开");
    await sleep(50);
    assert.equal(b.closed(), undefined, "B 不受影响");
    assert.equal(b.ws.readyState, WebSocket.OPEN);
    ok("svr: 帧按握手 nodeId 转, 帧体自报的不作数; A 撤销后下一次快照 (B 的 hello 触发) 把 A 以 4001 踢下线, B 不受影响");
    b.ws.close();
  } finally {
    gen.shutdown();
    svr.closeAllConnections();
    await new Promise((r) => svr.close(() => r(undefined)));
    await new Promise((r) => fakeDaemon.close(() => r(undefined)));
    rmSync(root, { recursive: true, force: true });
  }
}
console.log("node-multi-owner: all passed");
process.exit(0);
