// 阶段 2 步骤 6「断链 = 未知, 不是 gone / idle」(docs/design/multi-deploy-cochannel.md §8.4):
// roomWizardOf 的 remote {node, linkUp} 驱动的 5 处, 断链 / 通链各跑一遍:
//   ① 泵 deliver 跳过远端成员 (不探 pane / 不贴 / 不冷启动 / 不推 seen / 不写 undelivered);
//   ② coldStartVerdict 对 rec.node 回 declined (中枢不在本地给远端成员起 pane);
//   ③ overdue 的 isBusy、④ stale-gc 的 isBusy 对远端成员回 true (= 跳过: 没有 overdue 行、没有 canceled 行);
//   ⑤ isParked 对远端成员回 false (不补停卡 group 行)。
// 以上是「节点没报忙闲」(老节点) 的情形; 末尾一段是 busy 帧 (附录 A.7) 接上后的四种情况:
// 通链上报闲 → 照常 overdue / 通链上报忙 → 跳过 / 上报过期 → 当忙 / 断链 → 当忙, 以及节点侧上报的节拍。
// 本地成员作对照: 同样的阈值下照常提醒 / 收账。
// 运行: npx tsx tests/node-unknown.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createOverdueScan } from "../src/daemon/room-overdue.js";
import { createStaleGc } from "../src/daemon/room-stale-gc.js";
import { busyProbe, parkedProbe, remoteBusy, type ReportOf } from "../src/daemon/remote-probe.js";
import { createBusyReporter } from "../src/daemon/node-busy.js";
import { BUSY_HEARTBEAT_MS, BUSY_STALE_MS, busyEntryOf, freshReport, parseBusyFrame, type BusyEntry } from "../src/shared/node-busy.js";
import { coldStartVerdict } from "../src/daemon/steward.js";
import { DAEMON, openDuties, whoKey, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const MIN = 60_000;
const log = { info: () => {}, warn: () => {}, debug: () => {}, child: () => log } as never;
type Wiz = { target: string; name: string; remote?: { node: string; linkUp: boolean } };

// ── 纯探针 ────────────────────────────────────────────────────────────
assert.equal(remoteBusy(undefined), true, "没有可信上报 (断链 / 没报 / 过期) = 未知 → 忙");
assert.equal(remoteBusy({ busy: false, parked: false }), false, "上报闲 → 闲");
assert.equal(remoteBusy({ busy: true, parked: false }), true, "上报忙 → 忙");
{
  const probed: string[] = [];
  const wiz: Record<string, Wiz> = {
    L: { target: "chat:x#l", name: "l" },
    R: { target: "node:n1/R", name: "r", remote: { node: "n1", linkUp: false } },
  };
  const busy = busyProbe((u) => wiz[u], async (t) => { probed.push(t); return false; });
  const parked = parkedProbe((u) => wiz[u], async (t) => { probed.push(t); return "card"; });
  assert.equal(await busy("R"), true);
  assert.equal(await parked("R"), false);
  wiz.R!.remote!.linkUp = true;
  assert.equal(await busy("R"), true);
  assert.equal(await parked("R"), false);
  assert.equal(await busy("L"), false, "本地成员照探 pane");
  assert.equal(await parked("L"), "card");
  assert.equal(await busy("nobody"), false, "名册没有 = 不忙 (交给 known 判孤儿)");
  assert.deepEqual(probed, ["chat:x#l", "chat:x#l"], "远端成员从不探本地 pane");
  const throwing = parkedProbe((u) => wiz[u], async () => { throw new Error("x"); });
  assert.equal(await throwing("L"), false, "探停卡抛错 = 没停卡");
}

// ② 冷启动判据
{
  const rec = { target: "node:n1/R", identity: "node:n1/R", name: "r", description: "", bornAt: 1, memory: [] };
  assert.equal(coldStartVerdict({ rec, spoke: false, hasBinding: false, spawning: false }), "yes", "对照: 没 node 的空白记录可冷启动");
  assert.equal(coldStartVerdict({ rec: { ...rec, node: "n1" } as never, spoke: false, hasBinding: false, spawning: false }), "declined", "远端成员 → 中枢不替它起 pane");
}

// ①③④⑤ 用一份真账本跑 hub 泵 + overdue + stale-gc, 断链 / 通链各一遍
for (const linkUp of [false, true]) {
  const A = uid(1), R = uid(2), L = uid(3);
  const wiz: Record<string, Wiz> = {
    [A]: { target: "chat:wrU#a", name: "lead" },
    [R]: { target: `node:n1/${R}`, name: "far", remote: { node: "n1", linkUp } },
    [L]: { target: "chat:wrU#l", name: "near" },
  };
  const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id);
  const store = openRoomStore(mkdtempSync(join(tmpdir(), "node-unknown-")));
  let clock = 1_000_000;
  const touched: string[] = [];
  const hub = createRoomHub({
    store, log, now: () => clock,
    wizardOf: (u) => wiz[u], nameOf, roomLabel: (r) => r,
    mirror: async () => true,
    live: async (t) => { touched.push("live:" + t); return true; },
    idle: async (t) => { touched.push("idle:" + t); return true; },
    interrupt: async (t) => { touched.push("esc:" + t); },
    paste: async (t) => { touched.push("paste:" + t); return "ok"; },
    coldStart: async (_u, t) => { touched.push("cold:" + t); return "started"; },
  });
  const room = "adhoc:unk";
  store.ensure(room, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(room, [
    { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room, who: { kind: "wizard", id: R }, ord: 2, via: "invite", by: DAEMON },
    { op: "join", at: 3, room, who: { kind: "wizard", id: L }, ord: 3, via: "invite", by: DAEMON },
  ]);
  const askR = hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: R }], text: "远端干" });
  const askL = hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: L }], text: "本地干" });
  assert.ok(askR.ok && askL.ok);
  const tag = linkUp ? "通链" : "断链";

  // ① 泵
  for (let i = 0; i < 3; i++) { clock += 5 * MIN; await hub.pump(); }
  assert.deepEqual(touched.filter((x) => x.includes("node:")), [], tag + ": 泵不探 / 不贴 / 不 Esc / 不冷启动远端成员");
  assert.ok(touched.includes("paste:chat:wrU#l"), tag + ": 对照: 本地成员照常投递");
  const s0 = store.get(room)!;
  assert.equal(s0.members.get(whoKey({ kind: "wizard", id: R }))?.seen ?? 0, 0, tag + ": 远端 seen 游标不动");
  assert.equal(s0.msgs.filter((m) => m.sys === "undelivered").length, 0, tag + ": 不写 undelivered");

  // ③⑤ overdue: 远端也报停卡 (模拟本地探针被误调) —— 探针不会去调
  const localBusy = async (_t: string) => false;
  const overdue = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 2, groupMin: 4 }), rooms: store.ids,
    stateOf: (r) => store.get(r), append: (r, d, extra) => hub.append(r, d, extra),
    wizardOf: (u) => wiz[u], nameOf, roomLabel: (r) => r,
    isBusy: busyProbe((u) => wiz[u], localBusy),
    isParked: parkedProbe((u) => wiz[u], async () => "card"),
  });
  clock += 60 * MIN;
  await overdue.scan();
  clock += 60 * MIN;
  await overdue.scan();
  const s1 = store.get(room)!;
  const aboutR = (m: { re?: string[] }) => askR.ok && (m.re ?? []).includes(askR.row.id);
  const aboutL = (m: { re?: string[] }) => askL.ok && (m.re ?? []).includes(askL.row.id);
  assert.equal(s1.msgs.filter((m) => m.sys?.startsWith("overdue") && aboutR(m)).length, 0, tag + ": 远端 duty 没有 overdue 行 (含停卡 group)");
  assert.ok(s1.msgs.some((m) => m.sys?.startsWith("overdue") && aboutL(m)), tag + ": 对照: 本地 duty 照常提醒");

  // ④ stale-gc (真收账, 非 dry-run)
  const gc = createStaleGc({
    log, now: () => clock, thresholds: () => ({ minIdleMin: 1, humanWaitMin: 1 }), rooms: store.ids,
    stateOf: (r) => store.get(r), append: (r, d, extra, opts) => hub.append(r, d, extra, opts),
    wizardOf: (u) => wiz[u], nameOf,
    isBusy: busyProbe((u) => wiz[u], localBusy),
  });
  clock += 48 * 60 * MIN;
  const r = await gc.run({ dryRun: false });
  const s2 = store.get(room)!;
  assert.equal(s2.msgs.filter((m) => m.status === "canceled" && aboutR(m)).length, 0, tag + ": 远端 duty 没有 canceled 行");
  assert.ok(r.skipped.some((x) => x.holder === ".far"), tag + ": 远端 duty 记为跳过 (正忙)");
  assert.ok(s2.msgs.some((m) => m.status === "canceled" && aboutL(m)), tag + ": 对照: 本地陈旧 duty 照常收账");
  assert.ok(openDuties(s2).some((d) => askR.ok && d.msg === askR.row.id), tag + ": 远端 duty 一直开着");
}

// ── busy 帧 (附录 A.7) ─────────────────────────────────────────────────
{
  const U1 = uid(7), U2 = uid(8);
  const snap = parseBusyFrame({ uids: { [U1]: { busy: false, parked: "card" }, [U2]: { busy: true }, [uid(9)]: { busy: "x" }, bogus: 1 } }, (u) => u === U1 || u === U2 || u === "bogus");
  assert.deepEqual(snap, { [U1]: { busy: false, parked: "card" }, [U2]: { busy: true, parked: false } }, "只收本节点的 uid、形状对的条目");
  assert.deepEqual(parseBusyFrame({ uids: [1] }, () => true), {}, "坏载荷 = 空快照, 不报错");
  const e = { at: 1_000, uids: snap };
  assert.deepEqual(freshReport(e, U1, 1_000 + BUSY_STALE_MS, 500), { busy: false, parked: "card" }, "2 个心跳内 = 可信");
  assert.equal(freshReport(e, U1, 1_001 + BUSY_STALE_MS, 500), undefined, "过期 = 未知");
  assert.equal(freshReport(e, U1, 1_000, undefined), undefined, "断链 = 未知");
  assert.equal(freshReport(e, uid(9), 1_000, 500), undefined, "快照里没有 = 未知");
  assert.equal(freshReport(undefined, U1, 1_000, 500), undefined, "老节点从没报过 = 未知");
  assert.deepEqual(freshReport(e, U1, 1_200, 1_000), { busy: false, parked: "card" }, "快照在这条链路连通之后收到 (at = since 也算) = 可信");
  assert.equal(freshReport(e, U1, 1_200, 1_001), undefined, "重连: 快照是断链前那条连接上报的 = 未知 (当忙)");
  // 中枢收帧: 只留本节点的远端成员
  const nodeOf = (u: string) => (u === U1 ? "n1" : u === U2 ? "n2" : undefined);
  assert.deepEqual(busyEntryOf({ uids: { [U1]: { busy: true }, [U2]: { busy: false } } }, "n1", nodeOf, 42), { at: 42, uids: { [U1]: { busy: true, parked: false } } });
}

// overdue 四种情况: 同一份账本, 只换 (链路, 上报)。holder 只有远端成员 R。
{
  const A = uid(1), R = uid(2);
  const at0 = 5_000_000;
  const run = async (linkUp: boolean, entry: BusyEntry | undefined, at: number, linkSince = 0): Promise<{ remind: number; group: number }> => {
    const wiz: Record<string, Wiz> = {
      [A]: { target: "chat:wrB#a", name: "lead" },
      [R]: { target: `node:n1/${R}`, name: "far", remote: { node: "n1", linkUp } },
    };
    const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id);
    const store = openRoomStore(mkdtempSync(join(tmpdir(), "node-busy-")));
    const clock = { t: at0 };
    const hub = createRoomHub({
      store, log, now: () => clock.t, wizardOf: (u) => wiz[u], nameOf, roomLabel: (r) => r, mirror: async () => true,
      live: async () => true, idle: async () => true, interrupt: async () => {}, paste: async () => "ok",
    });
    const room = "adhoc:busy";
    store.ensure(room, { at: 1, kind: "adhoc", by: DAEMON });
    hub.write(room, [
      { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
      { op: "join", at: 2, room, who: { kind: "wizard", id: R }, ord: 2, via: "invite", by: DAEMON },
    ]);
    assert.ok(hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: R }], text: "干" }).ok);
    const reportOf: ReportOf = (u, r) => freshReport(entry, u, clock.t, r.linkUp ? linkSince : undefined);
    const scan = createOverdueScan({
      log, now: () => clock.t, thresholds: () => ({ remindMin: 2, groupMin: 100 }), rooms: store.ids,
      stateOf: (r) => store.get(r), append: (r, d, extra) => hub.append(r, d, extra),
      wizardOf: (u) => wiz[u], nameOf, roomLabel: (r) => r,
      isBusy: busyProbe((u) => wiz[u], async () => false, reportOf),
      isParked: parkedProbe((u) => wiz[u], async () => false, reportOf),
    });
    clock.t = at;
    return scan.scan();
  };
  const later = at0 + 3 * MIN;
  const idle: BusyEntry = { at: later - 30_000, uids: { [R]: { busy: false, parked: false } } };
  const busy: BusyEntry = { at: later - 30_000, uids: { [R]: { busy: true, parked: false } } };
  const stale: BusyEntry = { at: later - BUSY_STALE_MS - 1, uids: { [R]: { busy: false, parked: false } } };
  assert.equal((await run(true, idle, later)).remind, 1, "通链上报闲 → 照常 overdue 提醒");
  assert.equal((await run(true, busy, later)).remind, 0, "通链上报忙 → 跳过");
  assert.equal((await run(true, stale, later)).remind, 0, "上报过期 → 当忙");
  assert.equal((await run(false, idle, later)).remind, 0, "断链 → 当忙 (哪怕上报是闲)");
  assert.equal((await run(true, undefined, later)).remind, 0, "老节点没报过 → 当忙");
  assert.equal((await run(true, idle, later, later - 10_000)).remind, 0, "断了又重连 (链路 since 晚于快照): 断链前的「闲」不算 → 当忙, 不提醒");
}

// 节点侧节拍: 新连接报全量 / 没变不报 / 变了就报 / 满心跳再报 / 失败下一拍重报 / 老中枢暂停。
{
  let t = 100_000;
  let since = 1;
  let state: "up" | "backoff" = "up";
  const sent: Array<Record<string, unknown>> = [];
  let answer: { ok: true; frame: Record<string, unknown> } | { ok: false; reason: string } = { ok: true, frame: { type: "ack", n: 1 } };
  let busyNow = false;
  const rep = createBusyReporter({
    link: { status: () => ({ state, since, attempts: 0, hubId: "H" }), request: async (f) => { sent.push(f); return answer; } },
    seatedUids: (h) => (h === "H" ? ["u1"] : []), probe: async () => ({ busy: busyNow, parked: false }), log, now: () => t,
  });
  assert.equal(await rep.tick(), true, "链路 up 第一拍报全量");
  assert.deepEqual(sent[0], { type: "busy", uids: { u1: { busy: false, parked: false } } });
  t += 5_000; assert.equal(await rep.tick(), false, "没变不报");
  busyNow = true; t += 5_000; assert.equal(await rep.tick(), true, "变了就报");
  t += BUSY_HEARTBEAT_MS - 1; assert.equal(await rep.tick(), false);
  t += 1; assert.equal(await rep.tick(), true, "满一个心跳兜底再报");
  since = 2; t += 1_000; assert.equal(await rep.tick(), true, "重连 (upSince 变了) 报全量");
  answer = { ok: false, reason: "链路断了" }; busyNow = false; t += 1_000;
  assert.equal(await rep.tick(), false, "发不出去");
  answer = { ok: true, frame: { type: "ack", n: 1 } }; t += 1_000;
  assert.equal(await rep.tick(), true, "下一拍重报");
  state = "backoff"; busyNow = true; const n = sent.length; t += 1_000;
  assert.equal(await rep.tick(), false, "断链不探不报"); assert.equal(sent.length, n);
  state = "up"; answer = { ok: true, frame: { type: "error", code: "unknown-type" } }; t += 1_000;
  assert.equal(await rep.tick(), false, "老中枢不认");
  t += 60_000; const m = sent.length; assert.equal(await rep.tick(), false); assert.equal(sent.length, m, "老中枢: 10 分钟内不再发");
  t += 10 * 60_000; answer = { ok: true, frame: { type: "ack", n: 1 } }; assert.equal(await rep.tick(), true, "10 分钟后再试");
  // 评审 2: 老中枢暂停只对当时那条连接有效 —— 中枢升级后重连立刻报
  answer = { ok: true, frame: { type: "error", code: "unknown-type" } }; since = 3; t += 1_000;
  assert.equal(await rep.tick(), false, "老中枢不认 (暂停)");
  answer = { ok: true, frame: { type: "ack", n: 1 } }; t += 5_000;
  assert.equal(await rep.tick(), false, "同一条连接上仍暂停");
  since = 4; t += 1_000; assert.equal(await rep.tick(), true, "重连 (since 变了) = 暂停作废, 立刻报");
  // 评审 3: ack.n 少于发出的条数 (中枢刚重启、名册没接上) = 没收全, 下一拍重报, 不等 60s 心跳
  answer = { ok: true, frame: { type: "ack", n: 0 } }; busyNow = !busyNow; t += 5_000;
  assert.equal(await rep.tick(), false, "n:0 = 没收全");
  answer = { ok: true, frame: { type: "ack", n: 1 } }; t += 5_000;
  assert.equal(await rep.tick(), true, "下一拍 (快照没变) 照样重报");
  t += 5_000; assert.equal(await rep.tick(), false, "收全之后回到有变化 / 心跳才报");
  // 评审 I2: 短 ack 一直不恢复 (座位表里有中枢不认的 uid) → 连着 3 次后退回 60s 心跳, 不再每拍重发
  answer = { ok: true, frame: { type: "ack", n: 0 } }; busyNow = !busyNow;
  const s0 = sent.length;
  t += 5_000; assert.equal(await rep.tick(), false, "短 ack 第 1 次");
  t += 5_000; assert.equal(await rep.tick(), false, "第 2 次");
  t += 5_000; assert.equal(await rep.tick(), true, "第 3 次: 记下 last, 退回心跳");
  assert.equal(sent.length - s0, 3);
  t += 5_000; assert.equal(await rep.tick(), false, "之后不再每拍重发");
  t += BUSY_HEARTBEAT_MS - 5_000 - 1; assert.equal(await rep.tick(), false);
  t += 1; assert.equal(await rep.tick(), true, "满心跳再报一帧 (仍短, 仍按心跳)");
  t += 5_000; assert.equal(await rep.tick(), false);
  // 新连接: 计数从头来 (中枢可能刚升级 / 刚接上名册), 又是每拍重报直到第 3 次
  since = 5; const s1 = sent.length;
  for (let i = 1; i <= 3; i++) { t += 5_000; assert.equal(await rep.tick(), i === 3, `新连接短 ack 第 ${i} 次`); }
  assert.equal(sent.length - s1, 3);
  // 收全一次就清零: 之后再短, 又给 3 次
  answer = { ok: true, frame: { type: "ack", n: 1 } }; busyNow = !busyNow; t += 5_000; assert.equal(await rep.tick(), true);
  answer = { ok: true, frame: { type: "ack", n: 0 } }; busyNow = !busyNow; t += 5_000; assert.equal(await rep.tick(), false, "收全后计数清零, 再短又从第 1 次起");
}
console.log("node-unknown ok");
