// 工具缺省 room 改读落盘的投递记录 (short-id-deliveries.json): daemon 重启 (内存 turns 清空) 后, 这一轮还没收口
// 时缺省 room 仍是唤醒它的那个; 轮终 (onIdle 写轮终标记) 后不再有缺省; 多 room 一起唤醒仍给 many (要显式)。
// 运行: npx tsx tests/default-room-persist.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { openShortIdLog } from "../src/daemon/short-id-log.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const A = uid(1), B = uid(2);
const WA: Who = { kind: "wizard", id: A }, WB: Who = { kind: "wizard", id: B };
const dir = mkdtempSync(join(tmpdir(), "default-room-persist-"));
const file = join(dir, "short-id-deliveries.json");
const store = openRoomStore(join(dir, "rooms"));
let at = 10_000;
let inRound = true; // 模拟 m.idleVerdict(target) === false (注册表确认它此刻在一轮中)

const makeHub = (logFile = file, windowMs?: number, log = openShortIdLog(logFile, { now: () => at, ...(windowMs ? { windowMs } : {}) })) => {
  const hub = createRoomHub({
    store, now: () => at,
    deliveryLog: log,
    wizardOf: (u) => (u === A ? { target: "chat:wrA", name: "a" } : u === B ? { target: "chat:wrB", name: "b" } : undefined),
    nameOf: (w: Who) => (w.kind === "wizard" ? (w.id === A ? ".a" : ".b") : w.id),
    roomLabel: (r) => r,
    mirror: async () => true,
    live: async () => true,
    idle: async () => true,
    interrupt: async () => undefined,
    paste: async () => "ok" as const,
    stopGraceMs: 0,
    inRound: () => inRound,
  });
  return hub;
};
const mkRoom = (id: string): void => {
  store.ensure(id, { at: 1, kind: "wecom-group", by: DAEMON });
  store.append(id, [
    { op: "join", at: 1, room: id, who: WA, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: id, who: WB, ord: 2, via: "spawn", by: WA },
  ]);
};
let nWake = 0;
const wake = async (hub: ReturnType<typeof makeHub>, room: string): Promise<void> => {
  at += 1000;
  const v = hub.append(room, { author: WA, kind: "ask", origin: "tool", to: [WB], text: "活 " + room + " #" + ++nWake });
  assert.ok(v.ok);
  await hub.pump();
};

const R1 = "chat:wrD1", R2 = "chat:wrD2", R3 = "chat:wrD3";
mkRoom(R1); mkRoom(R2); mkRoom(R3);

// ① 本轮被 R1 唤醒: 内存里有; 模拟 daemon 重启 (新 hub 读同一份落盘记录, 内存 turns 空) 后缺省 room 仍是 R1
{
  const first = makeHub();
  assert.deepEqual(first.defaultRoom(B), { many: [] }, "没被唤醒过 = 没有缺省 room");
  await wake(first, R1);
  assert.deepEqual(first.defaultRoom(B), { room: R1, many: [R1] }, "轮内 (内存)");
  const reloaded = makeHub();
  assert.deepEqual(reloaded.turnRooms(B), [], "前提: 重启后内存 turns 是空的");
  assert.deepEqual(reloaded.defaultRoom(B), { room: R1, many: [R1] }, "重启后读落盘记录, 缺省 room 仍是 R1");
  // ② 轮终: 写轮终标记, 之后不再有缺省 (与改动前一致); 重启后同样
  await reloaded.onIdle(B);
  assert.deepEqual(reloaded.defaultRoom(B), { many: [] }, "轮终后没有缺省 room");
  assert.deepEqual(makeHub().defaultRoom(B), { many: [] }, "轮终标记也是落盘的: 再重启仍没有");
}

// ②a' 重启后 defaultFor 同样回落 persistedTurn: 本轮被 R1 的 ask 唤醒且该 duty 仍开着 → 派活缺省 for 指向它
{
  const hub = makeHub();
  at += 1000;
  const v = hub.append(R1, { author: WA, kind: "ask", origin: "tool", to: [WB], text: "血缘活" });
  assert.ok(v.ok);
  const id = v.row.id;
  await hub.pump();
  const reloaded = makeHub();
  assert.deepEqual(reloaded.turnRooms(B), [], "前提: 重启后内存 turns 是空的");
  assert.equal(reloaded.resolveFor(B), id, "重启后 defaultFor 从落盘投递归属本轮唤醒的 duty");
  await reloaded.onIdle(B);
}

// ②b 它闲着 (不在一轮中): 即使记录里有批次 (上一轮没走到 turn_end, pane 被杀 / 崩溃) 也不回落 → 无缺省, 400 要求显式给
{
  const hub = makeHub();
  await wake(hub, R1);
  await hub.onIdle(B); // 清掉上面的状态, 下面单独造「没轮终标记的批次」
  await wake(hub, R1);
  const reloaded = makeHub();
  assert.deepEqual(reloaded.defaultRoom(B), { room: R1, many: [R1] }, "前提: 在一轮中时回落有效");
  assert.deepEqual(reloaded.turnMsgIds(B)?.length, 1, "本轮唤醒的消息也读得到");
  inRound = false;
  assert.deepEqual(reloaded.defaultRoom(B), { many: [] }, "闲着 → 不回落, 返回旧行为");
  assert.equal(reloaded.turnMsgIds(B), undefined, "闲着 → 不知道本轮");
  inRound = true;
  await reloaded.onIdle(B);
}

// ②c 内存与日志不一致时取内存 (日志优先于内存的变异必须变红): 内存里本轮是 R1, 日志被塞进一条 R3 的批次
{
  const f = join(dir, "short-id-mem.json");
  const log = openShortIdLog(f, { now: () => at });
  const hub = makeHub(f, undefined, log);
  await wake(hub, R1);
  log.record(B, { at, rooms: [{ room: R3, seqs: [1] }] }); // 同一份日志里多出一条 R3 的批次, 内存只知道 R1
  assert.deepEqual(log.turnRooms(B).sort(), [R1, R3].sort(), "前提: 日志口径是 R1 + R3");
  assert.deepEqual(hub.defaultRoom(B), { room: R1, many: [R1] }, "内存有本轮 → 以内存为准, 不看日志");
  assert.equal(hub.turnMsgIds(B)?.length, 1, "本轮唤醒的消息同样以内存为准 (不含日志里多出来的那条)");
  await hub.onIdle(B);
}

// ②d 旧版 daemon 写的批次 (没有 v, 也没有轮终标记): 升级后即使 pane 在一轮中也当已结束
{
  const f = join(dir, "short-id-legacy.json");
  writeFileSync(f, JSON.stringify({ [B]: [{ at: at - 1000, rooms: [{ room: R1, seqs: [1] }] }, { at: at - 500, rooms: [{ room: R2, seqs: [1] }] }] }));
  inRound = true;
  const hub = makeHub(f);
  assert.deepEqual(hub.turnRooms(B), [], "前提: 内存没有本轮");
  assert.deepEqual(hub.defaultRoom(B), { many: [] }, "旧批次视作已结束: 不读成当前这一轮");
  assert.equal(hub.turnMsgIds(B), undefined);
  // 升级后新写的批次照常生效, 且不把前面的旧批次一起算进来
  await wake(hub, R3);
  assert.deepEqual(makeHub(f).defaultRoom(B), { room: R3, many: [R3] }, "新版批次生效, 旧批次不混进来");
}

// ③ 下一轮被 R2 唤醒: 缺省 room 换成 R2, 不带上一轮的 R1
{
  const hub = makeHub();
  await wake(hub, R2);
  assert.deepEqual(makeHub().defaultRoom(B), { room: R2, many: [R2] }, "重启后只看最近一次轮终之后的批次");
  await hub.onIdle(B);
}

// ④ 本轮被多个 room 一起唤醒: 重启后仍是 many, 缺省 room 不猜 (调用方要显式给)
{
  const hub = makeHub();
  at += 1000;
  const a = hub.append(R1, { author: WA, kind: "ask", origin: "tool", to: [WB], text: "并发 1" });
  const b = hub.append(R3, { author: WA, kind: "ask", origin: "tool", to: [WB], text: "并发 3" });
  assert.ok(a.ok && b.ok);
  await hub.pump();
  const d = makeHub().defaultRoom(B);
  assert.equal(d.room, undefined, "多 room 一起唤醒不给缺省");
  assert.deepEqual([...d.many].sort(), [R1, R3].sort());
  assert.deepEqual([...hub.defaultRoom(B).many].sort(), [R1, R3].sort(), "内存口径一致");
  await hub.onIdle(B);
}

// ⑤ 记录出窗 (超过 windowMs) 后不再给缺省 —— 不会把很久以前的一轮当成现在这一轮
{
  const f2 = join(dir, "short-id-window.json");
  const hub = makeHub(f2, 5_000);
  await wake(hub, R1);
  at += 10_000;
  assert.deepEqual(makeHub(f2, 5_000).defaultRoom(B), { many: [] }, "出窗");
}

// ⑥ 日志层: closeTurn 幂等 (已是轮终 / 没有记录 = 不增长), batches() 不含轮终标记
{
  const log = openShortIdLog(join(dir, "log6.json"), { now: () => at });
  log.closeTurn(B);
  assert.deepEqual(log.turnRooms(B), []);
  log.record(B, { at, rooms: [{ room: R1, seqs: [1] }] });
  log.closeTurn(B); log.closeTurn(B);
  assert.equal(log.batches(B).length, 1, "轮终标记不进 batches()");
  assert.deepEqual(log.turnRooms(B), [], "轮终后清空");
  log.record(B, { at, rooms: [{ room: R2, seqs: [1] }] });
  assert.deepEqual(log.turnRooms(B), [R2]);
  assert.deepEqual(log.roomsOfSeq(B, 1).sort(), [R1, R2].sort(), "短 id 反查不受轮终标记影响");
  // 已是轮终时再 closeTurn 不写盘 (盘上内容逐字节不变, 即使时钟走了)
  log.closeTurn(B);
  const snap = readFileSync(join(dir, "log6.json"), "utf8");
  at += 5_000;
  log.closeTurn(B);
  assert.equal(readFileSync(join(dir, "log6.json"), "utf8"), snap, "重复 closeTurn 不改盘");
}

console.log("default-room-persist: ok");
