// 派活血缘 (for) 口径: 不显式传 for 时 —— 本轮唯一候选自动补; 多候选歧义拒派 (error, 不猜不放行);
// 零候选允许不传; 显式有效照用; 显式无效回落到唯一候选 (带 note), 落到多候选同样拒派。
// 运行: npx tsx tests/for-dispatch-reject.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "pino";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { openShortIdLog } from "../src/daemon/short-id-log.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const A = uid(1), B = uid(2);
const WA: Who = { kind: "wizard", id: A }, WB: Who = { kind: "wizard", id: B };

const env = () => {
  const dir = mkdtempSync(join(tmpdir(), "for-dispatch-reject-"));
  const store = openRoomStore(join(dir, "rooms"));
  let at = 10_000;
  const hub = createRoomHub({
    store, now: () => at,
    deliveryLog: openShortIdLog(join(dir, "short-id-deliveries.json"), { now: () => at }),
    log: { warn: () => {}, info: () => {}, debug: () => {} } as unknown as Logger,
    wizardOf: (u) => (u === A ? { target: "chat:wrA", name: "a" } : u === B ? { target: "chat:wrB", name: "b" } : undefined),
    nameOf: (w: Who) => (w.kind === "wizard" ? (w.id === A ? ".a" : ".b") : w.id),
    roomLabel: (r) => r,
    mirror: async () => true,
    live: async () => true,
    idle: async () => true,
    interrupt: async () => undefined,
    paste: async () => "ok" as const,
    stopGraceMs: 0,
  });
  const room = "chat:wrFor";
  store.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
  store.append(room, [WA, WB].map((who, i) => ({
    op: "join" as const, at: 1 + i, room, who, ord: i + 1, via: "founder" as const, by: DAEMON,
  })));
  const ask = (text: string) => {
    const r = hub.append(room, { author: WB, kind: "ask", origin: "tool", to: [WA], text });
    assert.ok(r.ok);
    return r.row.id;
  };
  return { hub, room, ask, tick: (ms = 1000) => { at += ms; } };
};

// ① 唯一候选: 自动补 for, 无 error / note
{
  const e = env();
  const id = e.ask("唯一一件");
  await e.hub.pump();
  const r = e.hub.resolveForEx(A);
  assert.equal(r.for, id, "唯一候选 → 自动补 for");
  assert.equal(r.error, undefined);
  assert.equal(r.note, undefined);
}

// ② 多候选 (同一轮被两条 duty 唤醒): 不猜也不放行 → error 列出候选并要求显式传 for
{
  const e = env();
  const id1 = e.ask("一");
  await e.hub.pump();
  const id2 = e.ask("二");
  await e.hub.pump();
  const r = e.hub.resolveForEx(A);
  assert.equal(r.for, undefined, "多候选不自动挂");
  assert.equal(r.note, undefined, "不再只带 forNote 放行");
  assert.ok(r.error, "多候选必须返回 error 拒派");
  assert.ok(r.error!.includes(id1) && r.error!.includes(id2), "error 列出全部候选 id");
  assert.match(r.error!, /2 条 duty/);
  assert.match(r.error!, /必须显式传 for/);
}

// ③ 零候选 (手上没有可挂的 duty): 允许不传, 无 error、不写 for
{
  const e = env();
  const r = e.hub.resolveForEx(A);
  assert.equal(r.for, undefined, "零候选不写 for");
  assert.equal(r.error, undefined, "零候选不拒派");
}

// ④ 显式有效 for (即使在多候选下): 照用 caller 指名的那条
{
  const e = env();
  const id1 = e.ask("一");
  await e.hub.pump();
  const id2 = e.ask("二");
  await e.hub.pump();
  const r = e.hub.resolveForEx(A, id1);
  assert.equal(r.for, id1, "显式有效 → 挂指名的候选");
  assert.equal(r.error, undefined);
  const r2 = e.hub.resolveForEx(A, id2);
  assert.equal(r2.for, id2, "显式有效 (另一条) → 挂它");
  assert.equal(r2.error, undefined);
}

// ⑤ 显式无效 for: 唯一候选可回落 (带 note); 落到多候选同样拒派 (error)
{
  const one = env();
  const fresh = one.ask("新的");
  await one.hub.pump();
  const r = one.hub.resolveForEx(A, "9f9f9f9f.1");
  assert.equal(r.for, fresh, "显式无效 + 唯一候选 → 回落 unique 并挂上");
  assert.equal(r.error, undefined);
  assert.match(r.note ?? "", /9f9f9f9f\.1/);
  assert.match(r.note ?? "", /改挂/);

  const multi = env();
  const id1 = multi.ask("一");
  await multi.hub.pump();
  const id2 = multi.ask("二");
  await multi.hub.pump();
  const bad = multi.hub.resolveForEx(A, "9f9f9f9f.1");
  assert.equal(bad.for, undefined, "显式无效 + 多候选不挂任何一条");
  assert.ok(bad.error, "显式无效落到多候选 → error 拒派");
  assert.ok(bad.error!.includes(id1) && bad.error!.includes(id2), "error 列出本轮候选 id");
  assert.match(bad.error!, /必须显式传 for/);
}

console.log("for-dispatch-reject: ok");
