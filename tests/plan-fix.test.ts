// duty 版 plan 的 3 个缺陷 (审查 2026-12-31): ① 同文步骤被 dedup 合并致 after 丢失 ② 前置 canceled / passed 后下游永久排队
// ③ plan_create 不原子 / 不幂等 (requestId)。每个断言修复前红、修复后绿。
// 运行: CORPS_HOME=$(mktemp -d) npx tsx tests/plan-fix.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub, type RoomHub } from "../src/daemon/room-hub.js";
import { DAEMON, msgIdOf, type MsgRow, type RoomOp, type Who } from "../src/shared/room.js";
import { planStepsOf } from "../src/shared/duty-steps.js";
import { uid } from "./room-fixture.js";

const dir = mkdtempSync(join(tmpdir(), "plan-fix-"));
const A = uid(1), B = uid(2);
const W = (id: string): Who => ({ kind: "wizard", id });
const wiz: Record<string, { target: string; name: string }> = { [A]: { target: "chat:wrP", name: "owner" }, [B]: { target: "chat:wrP#b", name: "bee" } };
let t = 10_000;
const tick = (ms = 1_000): void => { t += ms; };
const mkHub = (): { hub: RoomHub; store: ReturnType<typeof openRoomStore> } => {
  const store = openRoomStore(dir);
  const hub = createRoomHub({
    store, now: () => t, wizardOf: (u) => wiz[u],
    nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
    roomLabel: (r) => r, mirror: async () => true, idle: async () => true, interrupt: async () => undefined,
    paste: async () => "ok",
  });
  return { hub, store };
};
let { hub, store } = mkHub();
const restart = async (): Promise<void> => { await hub.pump(); ({ hub, store } = mkHub()); };
const room = "adhoc:pf01";
store.ensure(room, { at: 1, kind: "adhoc", by: DAEMON });
hub.write(room, [A, B].map((u, i): RoomOp => ({ op: "join", at: 1, room, who: W(u), ord: i + 1, via: "founder", by: DAEMON })));
const ok = (v: ReturnType<RoomHub["append"]>): MsgRow => { assert.ok(v.ok, v.ok ? "" : v.reason); return v.row; };
const rows = (): MsgRow[] => store.get(room)!.msgs;
const triggers = (msg: string, sys: string): MsgRow[] => rows().filter((m) => m.kind === "trigger" && m.sys === sys && (m.re ?? []).includes(msg));

// ① 同文步骤: 第二步 after 指第一步, 文本一样 → 不能被当成重复
{
  const s1 = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(A)], text: "跑全量测试" }));
  tick();
  const v2 = hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(A)], text: "跑全量测试", after: [s1.id] });
  assert.ok(v2.ok && !v2.duplicate, "同文但 after 不同: 不是重复");
  assert.notEqual(v2.ok && v2.row.id, s1.id, "第二步有自己的 id");
  assert.deepEqual(v2.ok && v2.row.after, [s1.id], "after 没丢");
  // 真重复 (同 after) 仍幂等
  const v3 = hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(A)], text: "跑全量测试", after: [s1.id] });
  assert.ok(v3.ok && v3.duplicate, "完全相同的重发仍去重");
  tick();
}

// ② 前置被 canceled → 下游 holder 收到一条 after-dead trigger (不自动 canceled), 幂等, boot 对账也覆盖
{
  const pre = ok(hub.append(room, { author: W(A), kind: "ask", origin: "tool", to: [W(B)], text: "前置: 建表" }));
  tick();
  const dep = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(B)], text: "下游: 写迁移", after: [pre.id] }));
  assert.deepEqual(dep.wake, []);
  tick();
  ok(hub.append(room, { author: W(A), kind: "reply", origin: "tool", re: [pre.id], text: "不要了", status: "canceled", statusGiven: true }));
  const tr = triggers(dep.id, "after-dead");
  assert.equal(tr.length, 1, "前置 canceled 关账时给下游 holder 写一条提示");
  assert.deepEqual(tr[0]!.to, [W(B)]);
  assert.deepEqual(tr[0]!.wake, [B], "叫醒 holder 做决定");
  assert.match(tr[0]!.text, new RegExp(pre.id.replace(".", "\\.")));
  assert.equal(triggers(dep.id, "after-wake").length, 0, "不是 after-wake");
  assert.equal(store.get(room)!.duties.get(dep.id + "@wizard:" + B)?.closed, undefined, "不自动 canceled, 让 holder 决定");
  hub.reconcileAfter();
  assert.equal(triggers(dep.id, "after-dead").length, 1, "再扫不重复");
  await restart();
  assert.equal(hub.reconcileAfter().written.length, 0, "重启 boot 对账不重复");
  assert.equal(triggers(dep.id, "after-dead").length, 1);

  // passed 同理; 且停机期间落盘 (没走 hub) 的关账由 boot 对账补上
  const pre2 = ok(hub.append(room, { author: W(A), kind: "ask", origin: "tool", to: [W(B)], text: "前置 2" }));
  tick();
  const dep2 = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(B)], text: "下游 2", after: [pre2.id] }));
  const seq = store.get(room)!.seq + 1;
  store.append(room, [{ op: "msg", at: t, room, id: msgIdOf(room, seq), seq, author: W(B), ord: 2, speak: "member", kind: "reply", text: "无需", re: [pre2.id],
    status: "passed", closes: [pre2.id + "@wizard:" + B], wake: [A], origin: "tool" }]);
  await restart();
  assert.equal(triggers(dep2.id, "after-dead").length, 0, "停机期间的关账还没补");
  const boot = hub.reconcileAfter();
  assert.equal(boot.written.length, 1, "boot 对账补上 passed 的下游");
  assert.equal(triggers(dep2.id, "after-dead").length, 1);
  assert.equal(hub.reconcileAfter().written.length, 0);

  // 前置 done 的不受影响: 仍是 after-wake, 不写 after-dead
  const pre3 = ok(hub.append(room, { author: W(A), kind: "ask", origin: "tool", to: [W(B)], text: "前置 3" }));
  tick();
  const dep3 = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(B)], text: "下游 3", after: [pre3.id] }));
  tick();
  ok(hub.append(room, { author: W(B), kind: "reply", origin: "tool", re: [pre3.id], text: "好了", status: "done", statusGiven: true }));
  assert.equal(triggers(dep3.id, "after-wake").length, 1);
  assert.equal(triggers(dep3.id, "after-dead").length, 0);
}

// ③ plan_create steps: 原子 + 幂等
const { commitPlanSteps } = await import("../src/daemon/plan-steps.js");
{
  const planOf = (texts: string[]) => {
    const p = planStepsOf(texts.map((text, i) => ({ key: "s" + i, text, ...(i ? { after: ["s" + (i - 1)] } : {}) })));
    assert.ok(p.ok);
    return p.steps;
  };
  const args = (steps: ReturnType<typeof planOf>, extra: Record<string, unknown> = {}) =>
    ({ hub, roomState: (r: string) => store.get(r), me: W(A), room, steps, tos: steps.map(() => undefined), ...extra });
  const count = (): number => rows().filter((m) => m.kind === "task").length;

  // 原子: 第 3 步被拒 → 整份不落 (hub 外包一层: 正文含 BAD 的行在 dry 与真落盘都被 judge 式拒收)
  const picky: Pick<RoomHub, "append"> = {
    append: (r, d, x, o) => (d.text.includes("BAD") ? { ok: false, status: 403, reason: "模拟 judge 拒收" } : hub.append(r, d, x, o)),
  };
  const before = count();
  const r1 = commitPlanSteps({ ...args(planOf(["a1", "a2", "BAD a3"])), hub: picky });
  assert.equal(r1.status, 403);
  assert.equal(count(), before, "被拒时前面的步骤一行都不落");
  assert.ok(!r1.body.ok && /整份计划未落账/.test(r1.body.reason));

  // 全过 → 落 3 行, 链式 after
  tick();
  const r2 = commitPlanSteps(args(planOf(["b1", "b2", "b3"]), { requestId: "req-1" }));
  assert.equal(r2.status, 200);
  assert.ok(r2.body.ok);
  const ids = r2.body.ok ? r2.body.steps : [];
  assert.equal(ids.length, 3);
  assert.deepEqual(ids[1]!.after, [ids[0]!.id]);
  assert.equal(count(), before + 3);

  // 幂等: 11 分钟后 (超过文本去重窗口) 同 requestId 重放 → 原结果, 不再落账
  tick(11 * 60_000);
  const r3 = commitPlanSteps(args(planOf(["b1", "b2", "b3"]), { requestId: "req-1" }));
  assert.equal(r3.status, 200);
  assert.ok(r3.body.ok && r3.body.replayed);
  assert.deepEqual(r3.body.ok && r3.body.steps.map((x) => x.id), ids.map((x) => x.id), "返回原 id");
  assert.equal(count(), before + 3, "重放不重复落账");
  // 重启后仍幂等 (键在账本里)
  await restart();
  const r4 = commitPlanSteps(args(planOf(["b1", "b2", "b3"]), { requestId: "req-1" }));
  assert.ok(r4.body.ok && r4.body.replayed);
  assert.equal(count(), before + 3);
  // 同 requestId 拿去建不同形状的计划 → 409
  const r5 = commitPlanSteps(args(planOf(["c1", "c2"]), { requestId: "req-1" }));
  assert.equal(r5.status, 409);
  // 没 requestId: 11 分钟后重放会重复 (旧行为, 调用方想幂等就带 requestId)
  tick();
  const r6 = commitPlanSteps(args(planOf(["d1"])));
  assert.equal(r6.status, 200);
}

console.log("plan-fix: ok");
