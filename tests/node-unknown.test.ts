// 阶段 2 步骤 6「断链 = 未知, 不是 gone / idle」(docs/design/multi-deploy-cochannel.md §8.4):
// roomWizardOf 的 remote {node, linkUp} 驱动的 5 处, 断链 / 通链各跑一遍:
//   ① 泵 deliver 跳过远端成员 (不探 pane / 不贴 / 不冷启动 / 不推 seen / 不写 undelivered);
//   ② coldStartVerdict 对 rec.node 回 declined (中枢不在本地给远端成员起 pane);
//   ③ overdue 的 isBusy、④ stale-gc 的 isBusy 对远端成员回 true (= 跳过: 没有 overdue 行、没有 canceled 行);
//   ⑤ isParked 对远端成员回 false (不补停卡 group 行)。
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
import { busyProbe, parkedProbe, remoteBusy } from "../src/daemon/remote-probe.js";
import { coldStartVerdict } from "../src/daemon/steward.js";
import { DAEMON, openDuties, whoKey, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const MIN = 60_000;
const log = { info: () => {}, warn: () => {}, debug: () => {}, child: () => log } as never;
type Wiz = { target: string; name: string; remote?: { node: string; linkUp: boolean } };

// ── 纯探针 ────────────────────────────────────────────────────────────
assert.equal(remoteBusy({ node: "n1", linkUp: false }), true, "断链 = 未知 → 忙");
assert.equal(remoteBusy({ node: "n1", linkUp: true }), true, "通链但节点没报忙闲 → 保守当忙");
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
console.log("node-unknown ok");
