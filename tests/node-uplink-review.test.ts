// 阶段 2 步骤 5 评审修复 (486ab542 的评审, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 / A.6):
// ① 超大帧 submit 当场拒 (FrameTooLarge → 413); 队头重试上限 + 排队时长 → 出队放弃; svr 对 daemon 500 不再标 retry
// ② 202 queued 之后中枢拒收 / 放弃 / 换中枢 / detach → 叫醒作者 (带原因与原文摘要), 调用方还在等的不重复提醒
// ③ 中枢成员名只在写目标是有它在座的副本 room 时认
// nit: 幂等先于入座校验 · 账本行带 idem (幂等表缺行时按它认) · 常驻定期整理 · seen / write 两条 lane · del fsync · 条目带 hubId · detach 清队列
// 运行: npx tsx tests/node-uplink-review.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { IDEM_TTL_MS, hubToRefusal, uplinkFailureNotice } from "../src/shared/node-write.js";
import { DAEMON, whoKey, type Who } from "../src/shared/room.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { PRUNE_EVERY_MS, createHubWrite, idemFileOf } from "../src/daemon/node-write.js";
import {
  FrameTooLarge, GIVE_UP_AGE_MS, GIVE_UP_HARD_MS, GIVE_UP_TRIES, GIVE_UP_WALL_MS, UPLINK_FRAME_MAX, createUplink, frameBytes, openOutbox, shouldGiveUp, triggerRoomOf, watchUplinkFailures,
} from "../src/daemon/node-outbox.js";
import { MAX_FRAME } from "../src/shared/node-link.js";
import { OP_MAX_BYTES, fitOp, judgeRows, planRows } from "../src/shared/node-replica.js";
import { applyOp, emptyRoom, type RoomOp } from "../src/shared/room.js";
import { hubErrorRetry } from "../src/svr/node-link.js";
import { createHubFeed } from "../src/daemon/node-feed.js";
import { uid } from "./room-fixture.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const W = (id: string): Who => ({ kind: "wizard", id });
const tmp = (p: string): string => mkdtempSync(join(tmpdir(), p));
const tick = (ms = 2): Promise<void> => new Promise((r) => setTimeout(r, ms));
type Req = { ok: true; frame: Record<string, unknown> } | { ok: false; reason: string };

// ── 纯规则 ────────────────────────────────────────────────────────────
{
  assert.equal(shouldGiveUp(GIVE_UP_TRIES, GIVE_UP_AGE_MS), true);
  assert.equal(shouldGiveUp(GIVE_UP_TRIES - 1, GIVE_UP_AGE_MS * 10), false, "次数不够不放弃");
  assert.equal(shouldGiveUp(GIVE_UP_TRIES * 10, GIVE_UP_AGE_MS - 1), false, "排队不够久不放弃 (中枢短暂不可达)");
  assert.equal(shouldGiveUp(0, GIVE_UP_HARD_MS), true, "不分原因: up 累计满 24h 放弃 (retry:true 的 error 不计次数)");
  assert.equal(shouldGiveUp(0, GIVE_UP_HARD_MS - 1), false);
  assert.equal(hubErrorRetry(500, {}), false, "daemon 处理函数抛了 = 重发也没用");
  assert.equal(hubErrorRetry(503, {}), true); assert.equal(hubErrorRetry(400, { retry: true }), true); assert.equal(hubErrorRetry(404, {}), false);
  assert.ok(frameBytes({ type: "write", draft: { text: "x".repeat(UPLINK_FRAME_MAX) } }) > UPLINK_FRAME_MAX);
  ok("放弃门槛要次数 + 排队时长都到 (或 up 累计满 24h 兜底); svr 只对 502/503/504 或明说 retry 的标可重试; 帧大小按最长 idem / seq 估");
  // 失败提醒正文
  const f = { type: "write", room: "chat:r", as: "wR", kind: "reply", draft: { text: "做完了 ".repeat(50), re: ["ab.3"], status: "done" } };
  assert.equal(uplinkFailureNotice(f, { type: "write.res", ok: true, id: "x" }), undefined);
  const n1 = uplinkFailureNotice(f, { type: "write.res", ok: false, status: 409, reason: "子件未关" })!;
  assert.match(n1, /chat_reply \(chat:r re=ab\.3\) 没写进中枢 —— 中枢拒收 \(409\): 子件未关/);
  assert.ok(n1.includes("做完了") && n1.includes("…"), "带原文摘要 (截断)");
  assert.match(uplinkFailureNotice(f, { type: "error", code: "gave-up", reason: "试了 10 次", local: true })!, /节点放弃 \(gave-up\)/);
  assert.match(uplinkFailureNotice({ ...f, kind: "say" }, { type: "error", code: "idem-conflict", reason: "x" })!, /chat_say .*中枢拒收 \(idem-conflict\)/);
  assert.equal(uplinkFailureNotice({ type: "seen", uid: "wR", room: "r", upTo: 1 }, { type: "error", code: "seen-ahead" }), undefined, "seen 不提醒");
  ok("失败提醒: 原因 (中枢拒收 / 节点放弃 + 码) + 工具 + room / re + 原文摘要; 成功与 seen 不提醒");
  // 中枢成员名的准入
  const hubA = W("wHUB");
  const members: Record<string, string[]> = { "chat:rep": ["wHUB"], "chat:rep2": [] };
  const isRep = (r: string): boolean => r.startsWith("chat:rep");
  const isMember = (r: string, w: Who): boolean => (members[r] ?? []).includes(w.id);
  const name = (u: string): string | undefined => (u === "wHUB" ? "lead" : undefined);
  assert.equal(hubToRefusal([], "adhoc:x", isRep, isMember, name), undefined);
  assert.equal(hubToRefusal([hubA], "chat:rep", isRep, isMember, name), undefined, "副本 room 里有它 = 放行");
  assert.match(hubToRefusal([hubA], "chat:rep2", isRep, isMember, name)!, /lead 是中枢成员/, "副本里没它");
  assert.match(hubToRefusal([hubA], "dm:local", isRep, isMember, name)!, /只能在有它在座的远端入座 room 里点名/, "本地 room = 拒 (不开 dm 不 join 中枢 uid)");
  assert.ok(hubToRefusal([hubA], undefined, isRep, isMember, name), "没有 room (本轮无缺省) = 拒");
  ok("中枢成员名: 只在写目标是有它在座的副本 room 时认, 其余一律拒 (不落进本地 dm / adhoc)");
  // 提醒落哪个 room: base 是副本就退到在座的本地 room。
  const rep = (r: string): boolean => r.startsWith("chat:");
  assert.equal(triggerRoomOf("dm:home", rep, () => []), "dm:home");
  assert.equal(triggerRoomOf("chat:replica", rep, () => ["chat:other", "adhoc:x"]), "adhoc:x");
  assert.equal(triggerRoomOf("chat:replica", rep, () => []), undefined, "都没有 = 不放 (调用方记 noticeDropped + warn)");
  ok("失败提醒的 room: base 是副本 (只读) 就退到它在座的本地 room, 都没有 = 记一笔不吞");
}

// ── 超大 op: 下发同序号的占位, 一帧发得出去 ───────────────────────────
{
  const room = "chat:wrBIGOP";
  const s0 = emptyRoom(room);
  const ops: RoomOp[] = [
    { op: "open", at: 1, room, kind: "wecom-group", by: DAEMON },
    { op: "join", at: 2, room, who: W("wA"), ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 3, room, who: W("wR"), ord: 2, via: "invite", by: DAEMON, role: "remote" },
  ];
  ops.forEach((o) => applyOp(s0, o));
  const huge = "长".repeat(600_000); // 1.8 MB UTF-8 (字符数只有 0.6M: 以前按 .length 量还以为放得下)
  const msg = { op: "msg", at: 4, room, id: `${room}#4`, seq: 1, author: W("wA"), ord: 1, speak: "member", kind: "ask", text: huge, to: [W("wR")], wake: ["wR"], origin: "tool" } as unknown as RoomOp;
  const fitted = fitOp(msg);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= OP_MAX_BYTES);
  assert.deepEqual([(fitted as { truncated?: boolean }).truncated, (fitted as { textBytes?: number }).textBytes], [true, Buffer.byteLength(huge)]);
  assert.match((fitted as { text: string }).text, /下行截断: 原文 1800000 字节/);
  assert.equal(fitOp(ops[1]!), ops[1], "小 op 原样");
  const all = [...ops, msg];
  const plan = planRows([{ room, rev: all.length, opsAfter: (n) => all.slice(n) }], [], { [room]: 3 });
  const frame = JSON.stringify({ v: 1, type: "rows", rooms: plan.rooms.map((r) => ({ ...r, names: { wA: "lead", wR: "r" } })), seq: 1, re: 1 });
  assert.ok(Buffer.byteLength(frame) < MAX_FRAME, `rows 帧 ${Buffer.byteLength(frame)} 字节 < 链路上限`);
  // 节点副本存占位: fold 出的 seq / id / duty 与中枢一致。
  const a = judgeRows(3, plan.rooms[0]!);
  assert.equal(a.act, "append");
  const replica = emptyRoom(room);
  [...ops, ...(a.act === "append" ? a.ops : [])].forEach((o) => applyOp(replica, o));
  const hubState = emptyRoom(room);
  all.forEach((o) => applyOp(hubState, o));
  assert.deepEqual([replica.seq, replica.rev, replica.msgs[0]!.id, [...replica.duties.keys()]], [hubState.seq, hubState.rev, hubState.msgs[0]!.id, [...hubState.duties.keys()]]);
  assert.equal(replica.msgs[0]!.truncated, true);
  // 多个各自不超、合起来按字节超 512 KiB 的: 按 UTF-8 字节截 (以前按字符数, 中文会超 3 倍)。
  const mid = (i: number): RoomOp => ({ op: "notice", at: 10 + i, room, text: "中".repeat(100_000), by: DAEMON } as RoomOp);
  const mids = [mid(0), mid(1), mid(2)];
  const p2 = planRows([{ room, rev: 3, opsAfter: (n) => mids.slice(n) }], [], {});
  assert.equal(p2.rooms[0]!.ops.length, 1); assert.equal(p2.more, true);
  // 没有 text 可截的超大 op (card / 判决之类): 照发, 但 plan 列进 oversize; 中枢 feed 记一次 error + /status 计数 (同一个 op 不重复记)。
  const fat = { op: "join", at: 20, room, who: W("wX"), ord: 9, via: "invite", by: { kind: "daemon", id: "x".repeat(OP_MAX_BYTES) } } as unknown as RoomOp;
  assert.equal(fitOp(fat), fat, "没有 text = 原样");
  const withFat = [...ops, msg, fat];
  const p3 = planRows([{ room, rev: withFat.length, opsAfter: (n) => withFat.slice(n) }], [], { [room]: 4 });
  assert.deepEqual(p3.oversize?.map((x) => [x.room, x.n]), [[room, 5]]);
  assert.equal(plan.oversize, undefined, "占位后放得下的不算");
  const errors: unknown[] = [];
  const spy = { ...log, error: (o: unknown) => { errors.push(o); }, warn: () => undefined, info: () => undefined, debug: () => undefined } as unknown as typeof log;
  const hubS = emptyRoom(room);
  withFat.slice(0, 3).forEach((o) => applyOp(hubS, o));
  const feed = createHubFeed({ ids: () => [room], opsAfter: (_r, n) => withFat.slice(n), roomState: () => ({ ...hubS, rev: withFat.length }) as typeof hubS,
    remotes: () => [{ uid: "wR", node: "N1" }], write: () => undefined, log: spy });
  await feed.pull("N1", { cursors: { [room]: 4 }, waitMs: 0 });
  await feed.pull("N1", { cursors: { [room]: 4 }, waitMs: 0 });
  assert.equal(errors.length, 1, "同一个超大 op 只记一次 error"); assert.equal(feed.oversize(), 1);
  // 一跳: 本部署作为节点拿到的副本 room, 下游的 seen = room-refused (不走到 hub.write 被副本闸抛错)。
  let wrote = 0;
  const feedR = createHubFeed({ ids: () => [room], opsAfter: (_r, n) => withFat.slice(n), roomState: () => hubS, isReplica: (r) => r === room,
    remotes: () => [{ uid: "wR", node: "N1" }], write: () => { wrote++; }, log });
  const sr = feedR.seen("N1", { uid: "wR", room, upTo: 1, idem: "idemseen1" });
  assert.deepEqual([sr.type, sr.code, sr.retry, wrote], ["error", "room-refused", false, 0]);
  ok("单个 op 超过 MAX_FRAME−64K: 下发同序号占位 (截 text + truncated + textBytes), fold 的 seq / id / duty 不变, 一帧发得出去; rows 按 UTF-8 字节截");
}

// ── 节点上行队列 ─────────────────────────────────────────────────────
const mkLink = (hubId = "hub1") => {
  const st = { state: "up", hubId };
  const handlers: { on: (f: Record<string, unknown>) => Promise<Req> } = { on: async () => ({ ok: true, frame: { type: "ack" } }) };
  const sent: Array<Record<string, unknown>> = [];
  return { st, handlers, sent, link: { status: () => st, request: async (f: Record<string, unknown>): Promise<Req> => { sent.push(f); return handlers.on(f); } } };
};
{
  // ① 超大帧: 当场抛, 不进队列。
  const dir = tmp("ob-big-");
  const { link } = mkLink();
  const outbox = openOutbox(dir, log);
  const up = createUplink({ link, outbox, log });
  assert.throws(() => up.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "长".repeat(400_000) } }),
    (e) => e instanceof FrameTooLarge && e.code === "frame-too-large" && /超过链路上限/.test(e.message));
  assert.equal(outbox.all().length, 0);
  ok("超过一帧上限的 submit 当场 FrameTooLarge (节点路由回 413), 不进队列 (以前 svr 1009 断连 → 重连 → 再发同一队头, 上下行全停)");
}
{
  // ① 队头一直没回答: 次数 + 链路 up 的累计时长都到了才出队放弃, 以本地 error 交给监听方 / 等的人; 后面的照常发。
  const dir = tmp("ob-giveup-");
  let clock = 1_000_000;
  const L = mkLink();
  const outbox = openOutbox(dir, log);
  const up = createUplink({ link: L.link, outbox, log, now: () => clock });
  const answers: Array<[string, Record<string, unknown>]> = [];
  up.onAnswer((e, a) => answers.push([e.idem, a]));
  let mode: "timeout" | "hub-down" = "hub-down";
  L.handlers.on = async (f) => (f.draft as { text: string }).text !== "卡住" ? { ok: true, frame: { type: "write.res", ok: true, id: "x.1" } }
    : mode === "hub-down" ? { ok: true, frame: { type: "error", code: "hub-down", reason: "中枢不可达", retry: true } } : { ok: false, reason: "中枢 15s 内没回答" };
  const stuck = up.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "卡住" } });
  const next = up.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "后面的" } });
  // 中枢回 hub-down (可重试 error): 试多久都不算次数。
  for (let i = 0; i < 40; i++) { clock += 5_000; up.kick(); await tick(); }
  assert.equal(outbox.all().length, 2, "hub-down 不计次数, 不放弃");
  // 合盖几小时回来: 两次尝试的间隔封顶, 不算进 up 时长。
  mode = "timeout";
  // 12 × 5h = 60h: 还在 72h 墙钟上限之内。
  for (let i = 0; i < GIVE_UP_TRIES + 2; i++) { clock += 5 * 60 * 60_000; up.kick(); await tick(); }
  assert.equal(outbox.all().length, 2, "次数够了但链路 up 的时长不够 (合盖的几小时不算)");
  // 链路通着一直超时, 累计 ≥ 30 分钟: 放弃。
  for (let i = 0; i < 400 && outbox.all().length === 2; i++) { clock += 5_000; up.kick(); await tick(); }
  await tick(); await tick();
  assert.equal(outbox.all().length, 0, "放弃队头后, 后面的照常发完");
  const a = answers.find(([i]) => i === stuck.idem)![1];
  assert.deepEqual([a.type, a.code, a.local, a.retry], ["error", "gave-up", true, false]);
  assert.match(String(a.reason), /可能已落账也可能没有/);
  assert.equal((await stuck.answer).code, "gave-up", "等的人也拿到");
  assert.equal((await next.answer).ok, true);
  assert.equal(up.status().gaveUp, 1);
  ok("队头放弃: 只数没回答 (hub-down 不计), 时长只累计链路 up 着在试的时间 (合盖间隔封顶), 都够了才放弃; 后面的照常发");
}
{
  // 中枢一直回 retry:true 的 error (不计次数): up 累计满 24h 兜底放弃, 不永远堵着队头。
  const dir = tmp("ob-hard-");
  let clock = 1_000_000;
  const L = mkLink();
  const outbox = openOutbox(dir, log);
  const up = createUplink({ link: L.link, outbox, log, now: () => clock });
  // 每次等回答都耗 1h (链路 up 着): 24 次满 24h。
  L.handlers.on = async () => { clock += 60 * 60_000; return { ok: true, frame: { type: "error", code: "hub-busy", reason: "稍后再试", retry: true } }; };
  const stuck = up.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "一直可重试" } });
  for (let i = 0; i < 23; i++) { up.kick(); await tick(); }
  assert.equal(outbox.all().length, 1, "不满 24h 不放弃");
  for (let i = 0; i < 3 && outbox.all().length; i++) { up.kick(); await tick(); }
  assert.equal(outbox.all().length, 0);
  assert.equal((await stuck.answer).code, "gave-up");
  assert.equal(up.status().gaveUp, 1);
  ok("队头总兜底: 中枢一直回可重试 error (不计次数), 链路 up 累计满 24h 也出队放弃");
}
{
  // 24h 兜底不依赖进程连续在跑: upMs 随条目写回 outbox, reload (重开 outbox + uplink) 后接着累计。
  const dir = tmp("ob-persist-");
  let clock = 1_000_000;
  const L = mkLink();
  L.handlers.on = async () => { clock += 60 * 60_000; return { ok: true, frame: { type: "error", code: "hub-busy", reason: "稍后再试", retry: true } }; };
  const up1 = createUplink({ link: L.link, outbox: openOutbox(dir, log), log, now: () => clock });
  up1.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "跨 reload" } });
  for (let i = 0; i < 12; i++) { up1.kick(); await tick(); }
  const ob2 = openOutbox(dir, log);
  assert.equal(ob2.all()[0]!.upMs, 12 * 60 * 60_000, "upMs 落盘");
  const up2 = createUplink({ link: L.link, outbox: ob2, log, now: () => clock });
  const answers: Array<Record<string, unknown>> = [];
  up2.onAnswer((_e, a) => answers.push(a));
  for (let i = 0; i < 11; i++) { up2.kick(); await tick(); }
  assert.equal(ob2.all().length, 1, "reload 后累计 23h: 还不放弃");
  up2.kick(); await tick(); await tick();
  assert.equal(ob2.all().length, 0, "reload 前后合计满 24h 放弃");
  assert.equal(answers[0]?.code, "gave-up");
  // 墙钟上限: 排队 ≥ 72h (entry.at 起算) 的, 一次没结掉就放弃 —— 哪怕 up 时长几乎为 0 (每次 reload 都清了内存)。
  const dir2 = tmp("ob-wall-");
  let c2 = 5_000_000;
  const L2 = mkLink();
  L2.handlers.on = async () => ({ ok: true, frame: { type: "error", code: "hub-busy", reason: "稍后再试", retry: true } });
  const upA = createUplink({ link: L2.link, outbox: openOutbox(dir2, log), log, now: () => c2 });
  upA.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "老条目" } });
  await tick();
  c2 += GIVE_UP_WALL_MS - 1;
  const obB = openOutbox(dir2, log);
  const upB = createUplink({ link: L2.link, outbox: obB, log, now: () => c2 });
  upB.kick(); await tick();
  assert.equal(obB.all().length, 1, "不满 72h 不放弃");
  c2 += 2;
  upB.kick(); await tick(); await tick();
  assert.equal(obB.all().length, 0, "排队满 72h: 没结掉就放弃");
  assert.equal(shouldGiveUp(0, 0, GIVE_UP_WALL_MS), true); assert.equal(shouldGiveUp(0, 0, GIVE_UP_WALL_MS - 1), false);
  ok("24h 兜底跨 reload: upMs 随条目落盘接着累计; 另有 entry.at 起 72h 墙钟上限, 任一满足即放弃");
}
{
  // nit: 条目带 hubId, 换中枢后旧条目不发给新中枢。
  const dir = tmp("ob-hub-");
  const L = mkLink("hub1");
  L.st.state = "backoff";
  const outbox = openOutbox(dir, log);
  const up = createUplink({ link: L.link, outbox, log, hubIdOf: () => "hub1" });
  (L.st as { hubId?: string }).hubId = undefined; // 链路不通时 status 里没有 hubId: 退回 node-link.json 的
  const answers: Array<Record<string, unknown>> = [];
  up.onAnswer((_e, a) => answers.push(a));
  up.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "给 hub1 的" } });
  assert.equal(outbox.all()[0]!.hubId, "hub1");
  assert.equal(JSON.parse(readFileSync(outbox.file, "utf8").trim()).hubId, "hub1", "hubId 落盘");
  (L.st as { hubId?: string }).hubId = "hub2"; L.st.state = "up";
  up.kick(); await tick(); await tick();
  assert.equal(L.sent.length, 0, "没发给新中枢");
  assert.deepEqual([answers[0]!.code, answers[0]!.local], ["hub-changed", true]);
  assert.equal(outbox.all().length, 0);
  ok("条目记排队时的中枢 (链路不通时退回 node-link.json 的 hubId), 换中枢 attach 后不发, 以本地 error hub-changed 结掉");
}
{
  // nit: 两条 lane —— seen 卡着 (在飞不回) 时 write 照发。
  const dir = tmp("ob-lane-");
  const L = mkLink();
  const outbox = openOutbox(dir, log);
  const up = createUplink({ link: L.link, outbox, log });
  let release: (() => void) | undefined;
  L.handlers.on = (f) => f.type === "seen"
    ? new Promise<Req>((r) => { release = () => r({ ok: true, frame: { type: "ack" } }); })
    : Promise.resolve({ ok: true, frame: { type: "write.res", ok: true, id: "x.1" } });
  up.submit({ type: "seen", uid: "wR", room: "chat:r", upTo: 1, batchAt: 1 });
  up.submit({ type: "seen", uid: "wR", room: "chat:s", upTo: 1, batchAt: 1 });
  const w = up.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "别排在 seen 后面" } });
  const got = await Promise.race([w.answer, tick(200).then(() => undefined)]);
  assert.equal(got?.ok, true, "write 没被在飞的 seen 挡住");
  assert.equal(up.status().seenQueued, 2);
  assert.ok(up.status().seenInflight);
  assert.equal(readFileSync(outbox.file, "utf8"), "", "write 答完, write 文件空");
  assert.equal(readFileSync(outbox.seenFile, "utf8").trim().split("\n").length, 2, "seen 在自己的文件里");
  release!(); await tick(); release!(); await tick();
  assert.equal(outbox.all().length, 0);
  // del 之后文件与内存一致 (tmp 写完 fsync 再 rename)。
  assert.equal(readFileSync(outbox.seenFile, "utf8"), "");
  // 老版本写在同一个文件里的 seen: 启动时搬进 seen 文件, write 照旧。
  const old = tmp("ob-migrate-");
  const legacy = [{ idem: "s-1", frame: { type: "seen", uid: "wR", room: "r", upTo: 1 }, at: 1 }, { idem: "w-1", frame: { type: "write", room: "r", as: "wR", kind: "say", draft: { text: "x" } }, at: 2 }];
  writeFileSync(join(old, "node-outbox.jsonl"), legacy.map((e) => JSON.stringify(e) + "\n").join(""));
  const mig = openOutbox(old, log);
  assert.deepEqual([mig.head("write")?.idem, mig.head("seen")?.idem], ["w-1", "s-1"]);
  assert.ok(!readFileSync(mig.file, "utf8").includes("s-1") && readFileSync(mig.seenFile, "utf8").includes("s-1"));
  ok("seen / write 两条 lane 各自串行、各自一个文件 (seen 的回答不再连带重写排着的 write); 老的混合文件启动时拆开; 删条目后文件与内存一致");
}
{
  // nit: detach 清队列, 每条以本地 error detached 交给监听方; 叫醒作者只对 write、只对没人在等的。
  const dir = tmp("ob-detach-");
  const L = mkLink();
  L.st.state = "backoff";
  const outbox = openOutbox(dir, log);
  const up = createUplink({ link: L.link, outbox, log });
  const awaited = new Set<string>();
  const fired: Array<[string, string]> = [];
  watchUplinkFailures(up, { awaited, notice: uplinkFailureNotice, fire: (u, t) => fired.push([u, t]), log });
  const a = up.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "排着的一句" } });
  const b = up.submit({ type: "write", room: "chat:r", as: "wQ", kind: "say", draft: { text: "有人在等的" } });
  up.submit({ type: "seen", uid: "wR", room: "chat:r", upTo: 1 });
  awaited.add(b.idem);
  assert.equal(up.clear(), 3);
  assert.equal(outbox.all().length, 0);
  assert.equal(readFileSync(outbox.file, "utf8"), "");
  assert.equal((await a.answer).code, "detached");
  assert.deepEqual(fired.map(([u]) => u), ["wR"], "只提醒没人在等的 write 作者 (seen 不提醒)");
  assert.match(fired[0]![1], /排着的一句/);
  ok("detach 清队列 (本地 error detached); 失败提醒只给没人在等的 write 作者");
}
{
  // ② 202 之后中枢迟到的拒收: 调用方已不在等 → 叫醒作者; 还在等的 → 不重复提醒。
  const dir = tmp("ob-late-");
  const L = mkLink();
  const outbox = openOutbox(dir, log);
  const up = createUplink({ link: L.link, outbox, log });
  const awaited = new Set<string>();
  const fired: string[] = [];
  watchUplinkFailures(up, { awaited, notice: uplinkFailureNotice, fire: (_u, t) => fired.push(t), log });
  let answer: ((r: Req) => void) | undefined;
  L.handlers.on = () => new Promise<Req>((r) => { answer = r; });
  const s = up.submit({ type: "write", room: "chat:r", as: "wR", kind: "reply", draft: { text: "交了", re: ["ab.1"], status: "done" } });
  awaited.add(s.idem);
  await tick();
  awaited.delete(s.idem); // 15s 到了, 调用方拿到 202
  answer!({ ok: true, frame: { type: "write.res", ok: false, status: 409, reason: "子件未关, done 被拒" } });
  await tick(); await tick();
  assert.equal(fired.length, 1);
  assert.match(fired[0]!, /chat_reply \(chat:r re=ab\.1\) 没写进中枢 —— 中枢拒收 \(409\): 子件未关/);
  const s2 = up.submit({ type: "write", room: "chat:r", as: "wR", kind: "say", draft: { text: "在等" } });
  awaited.add(s2.idem);
  await tick();
  answer!({ ok: true, frame: { type: "write.res", ok: false, status: 403, reason: "x" } });
  await tick(); await tick();
  assert.equal(fired.length, 1, "调用方还在等的: 回包里就有, 不另提醒");
  ok("202 queued 之后中枢拒收 = 叫醒作者 (原因 + 原文摘要); 15s 内等到的不重复提醒");
}

// ── 中枢 write: 幂等先于入座校验 · 账本行带 idem · 常驻整理 ─────────
{
  const NODE = "n0123456789abcdef";
  const A = uid(1), R = uid(2);
  const ROOM = "chat:wrIDEM";
  let clock = 5_000_000;
  const hubDir = tmp("hw-");
  const store = openRoomStore(join(hubDir, "rooms"));
  const hubWiz: Record<string, { target: string; name: string; node?: string }> = { [A]: { target: "hub:a", name: "lead" }, [R]: { target: `node:${NODE}/${R}`, name: "foo", node: NODE } };
  const hub = createRoomHub({
    store, log, now: () => clock, wizardOf: (u) => hubWiz[u] && { ...hubWiz[u]!, ...(hubWiz[u]!.node ? { remote: { node: hubWiz[u]!.node!, linkUp: true } } : {}) },
    nameOf: (w) => (w.kind === "wizard" ? "." + (hubWiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, interrupt: async () => undefined, paste: async () => "ok",
  });
  const mk = () => createHubWrite({ stateDir: hubDir, nodeOf: (u) => hubWiz[u]?.node, roomState: (r) => store.get(r), append: (room, d) => hub.append(room, d), log, now: () => clock });
  store.ensure(ROOM, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(ROOM, [{ op: "join", at: 2, room: ROOM, who: W(A), ord: 1, via: "founder", by: DAEMON }, { op: "join", at: 3, room: ROOM, who: W(R), ord: 2, via: "invite", by: DAEMON, role: "remote" }]);
  const wf = (idem: string, text: string) => ({ type: "write", idem, room: ROOM, as: R, kind: "say", draft: { text } });
  const msgs = () => store.get(ROOM)!.msgs.filter((m) => m.author.kind === "wizard" && m.author.id === R);
  let hw = mk();
  const r1 = hw.write(NODE, wf("k-aaaaaaaa", "第一句"));
  assert.equal(r1.ok, true);
  assert.equal(msgs()[0]!.idem, `${NODE}|k-aaaaaaaa`, "账本行带 <nodeId>|<idem>");
  // 回答丢了、期间被移出 room: 重发回原 verdict, 不是 not-seated。
  hub.write(ROOM, [{ op: "leave", at: clock, room: ROOM, who: W(R), by: DAEMON }]);
  const again = hw.write(NODE, wf("k-aaaaaaaa", "第一句"));
  assert.deepEqual([again.type, again.replay, again.id], ["write.res", true, r1.id]);
  assert.equal(hw.write(NODE, wf("k-bbbbbbbb", "新的一句")).code, "not-seated", "新键照常校验入座");
  hub.write(ROOM, [{ op: "join", at: clock, room: ROOM, who: W(R), ord: 3, via: "invite", by: DAEMON, role: "remote" }]);
  ok("幂等先于入座校验: 已落行的重发 (期间被移出) 回原 verdict; 新键照常 not-seated");

  // 崩溃窗口: 账本落了、幂等行没落 —— 幂等表丢了也按账本行上的 idem 认出来。
  rmSync(idemFileOf(hubDir));
  hw = mk();
  assert.equal(hw.size(), 0);
  const r3 = hw.write(NODE, wf("k-aaaaaaaa", "第一句"));
  assert.deepEqual([r3.replay, r3.id], [true, r1.id]);
  assert.equal(msgs().length, 1, "没出第二行");
  assert.equal(hw.size(), 1, "认出后补进幂等表");
  assert.equal(hw.write(NODE, wf("k-aaaaaaaa", "改过的内容")).code, "idem-conflict", "同键不同正文 = conflict");
  assert.equal(hw.write("nfedcba9876543210", wf("k-aaaaaaaa", "第一句")).code, "not-seated", "别的节点撞同一个 idem 认不到 (键按 nodeId 隔开)");
  ok("幂等表缺行 (崩在账本 fsync 与幂等行之间) 时按账本行上的 idem 认出重发, 不出第二行; 同键不同内容 conflict");

  // 常驻整理: 超过 PRUNE_EVERY_MS 且有超期的才重写。
  clock += IDEM_TTL_MS + 1;
  hw.write(NODE, wf("k-cccccccc", "一周后"));
  clock += PRUNE_EVERY_MS;
  hw.write(NODE, wf("k-dddddddd", "再过 6 小时"));
  const lines = readFileSync(idemFileOf(hubDir), "utf8").trim().split("\n").map((l) => JSON.parse(l).idem);
  assert.deepEqual(lines, ["k-cccccccc", "k-dddddddd"], "7 天前的整理掉了 (不等重启)");
  assert.equal(hw.size(), 2);
  ok("幂等表常驻时每 6 小时整理一次 (超期的丢掉, 原子重写)");
  void whoKey;
}

console.log("node-uplink-review ok");
