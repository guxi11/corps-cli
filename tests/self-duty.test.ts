// plan → duty 统一 (S1 / S2 / amend): plan 的一步 = owner 开给自己的一条 duty。
// 覆盖: 自派行不唤醒不镜像 · 前置 done 后恰一条 trigger 给 owner · 回合末欠账 / Stop hook 不算自派步骤 ·
//       for=该步的子件开着时 overdue 只催子件、stale-gc 不收 · owner 能 done / canceled · 排队中的自派步骤不算逾期 ·
//       amend 原位改 text / after / to (权限、after 无环、改派唤醒、重放一致) · planStepsOf 校验。
// 运行: npx tsx tests/self-duty.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../src/daemon/room-hub.js";
import { DAEMON, holderOf, leaveOps, mirrors, openDuties, type MsgRow, type RoomOp, type Who } from "../src/shared/room.js";
import { buildClosedDone, buildDescendantActivity, buildOpenChildDuties, overdueDue, overdueStateOf } from "../src/shared/room-overdue.js";
import { staleDutyDue } from "../src/shared/room-stale.js";
import { planStepsOf } from "../src/shared/duty-steps.js";
import { debtsOf } from "../src/shared/duty-enrich.js";
import { W as WZ, room as fixtureRoom, say, uid } from "./room-fixture.js";

const A = uid(1), B = uid(2), C = uid(3), X = uid(9);
const W = (id: string): Who => ({ kind: "wizard", id });
const names: Record<string, string> = { [A]: "owner", [B]: "bee", [C]: "cee", [X]: "outsider" };
const pasted: Array<{ target: string; text: string }> = [];
const mirrored: string[] = [];
let t = 10_000;
const tick = (ms = 1_000): void => { t += ms; };
const dir = mkdtempSync(join(tmpdir(), "self-duty-"));
const mk = (): { hub: ReturnType<typeof createRoomHub>; store: ReturnType<typeof openRoomStore> } => {
  const store = openRoomStore(dir);
  const hub = createRoomHub({
    store, now: () => t, stopGraceMs: 0,
    wizardOf: (u) => (names[u] ? { target: "chat:wrG#" + names[u], name: names[u]!, parentUid: u === B ? A : undefined } : undefined),
    nameOf: (w: Who) => (w.kind === "wizard" ? "." + (names[w.id] ?? w.id) : w.id),
    roomLabel: (r) => r,
    mirror: async (row: MsgRow) => { mirrored.push(row.id); return true; },
    idle: async () => true,
    interrupt: async () => undefined,
    paste: async (target, text): Promise<PasteResult> => { pasted.push({ target, text }); return "ok"; },
  });
  return { hub, store };
};
let { hub, store } = mk();
const room = "chat:wrSelf"; // 绑定企微的群: 镜像规则才有意义
store.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
hub.write(room, [A, B, C].map((u, i): RoomOp => ({ op: "join", at: 1, room, who: W(u), ord: i + 1, via: "founder", by: DAEMON })));
const ok = (v: ReturnType<typeof hub.append>): MsgRow => { assert.ok(v.ok, v.ok ? "" : v.reason); return v.row; };
const st = () => store.get(room)!;
const triggersFor = (msg: string, sys?: string): MsgRow[] => st().msgs.filter((m) => m.kind === "trigger" && (!sys || m.sys === sys) && (m.re ?? []).includes(msg));
const holderIds = (msg: string): string[] => openDuties(st()).filter((d) => d.msg === msg).map((d) => holderOf(st(), d)?.id ?? "?");

// ① 自派行: judge 放行、不唤醒、不镜像; 派给别人的照常镜像
const s1 = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(A)], text: "步骤 1: 读代码" }));
tick();
const s2 = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(A)], text: "步骤 2: 改实现", after: [s1.id] }));
tick();
const s3 = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(B)], text: "步骤 3: 评审", after: [s2.id] }));
assert.equal(s1.self, true);
assert.equal(s2.self, true);
assert.equal(s3.self, undefined, "派给别人的不是自派行");
assert.deepEqual([s1.wake, s2.wake, s3.wake], [[], [], []], "自派 / 前置未满足都不唤醒");
assert.equal(mirrors(s1), false, "自派行不镜像");
assert.equal(mirrors(s3), true, "派给别人的照常镜像");
await hub.pump();
assert.deepEqual(mirrored.filter((id) => id === s1.id || id === s2.id), [], "自派行没出站");
assert.ok(mirrored.includes(s3.id));
assert.deepEqual(holderIds(s1.id), [A], "账开在 owner 名下");

// ② owner 关 s1 → 不镜像; s2 前置满足 → 恰一条 trigger 给 owner; 重复扫不重复
tick();
const r1 = ok(hub.append(room, { author: W(A), kind: "reply", origin: "tool", re: [s1.id], status: "done", statusGiven: true, text: "读完了" }));
assert.equal(r1.self, true, "只答自派行的 reply 也是自派行");
assert.equal(mirrors(r1), false);
assert.deepEqual(r1.closes, [s1.id + "@wizard:" + A], "owner 能 done 自己的步骤");
const wake2 = triggersFor(s2.id, "after-wake");
assert.equal(wake2.length, 1, "前置 done 后恰一条 trigger");
assert.deepEqual(wake2[0]!.wake, [A]);
assert.equal(hub.reconcileAfter().written.length, 0);
assert.equal(triggersFor(s2.id, "after-wake").length, 1, "再扫不重复");
await hub.pump();
assert.ok(pasted.some((p) => p.text.includes("轮到你了")), "owner 收到「轮到你了」");
assert.equal(mirrored.includes(r1.id), false);

// ③ 回合末欠账 / Stop hook 不把自派步骤算进去 (它是 owner 自己的待办, 没有提问方在等)
assert.deepEqual(hub.onStop(A), {}, "s2 已轮到 owner 但是自派步骤: Stop hook 不拦");
const idleBefore = pasted.length;
await hub.onIdle(A);
assert.equal(pasted.length, idleBefore, "轮终不提醒自派步骤");

// ④ owner 能 canceled 自己的步骤; 取消的自派步骤也不镜像
tick();
const r2 = ok(hub.append(room, { author: W(A), kind: "reply", origin: "tool", re: [s2.id], status: "canceled", statusGiven: true, text: "不做了" }));
assert.equal(mirrors(r2), false);
assert.equal(openDuties(st()).some((d) => d.msg === s2.id), false);

// ⑤ 逾期 / 陈旧: 子件开着只催子件, stale-gc 不收自派步骤, 排队中的自派步骤不算逾期
{
  const s = fixtureRoom("adhoc:00000071", [WZ(A), WZ(B), WZ(C)]);
  const root = say(s, { author: WZ(B), kind: "task", to: [WZ(A)], text: "根 duty (B 派给 A)" });
  const step1 = say(s, { author: WZ(A), kind: "task", to: [WZ(A)], text: "步骤 1", for: root.id });
  const step2 = say(s, { author: WZ(A), kind: "task", to: [WZ(A)], text: "步骤 2", for: root.id, after: [step1.id] });
  const child = say(s, { author: WZ(A), kind: "task", to: [WZ(C)], text: "子件", for: step1.id });
  const O = { remindMs: 60 * 60_000, groupMs: 120 * 60_000, zombieMs: 0 };
  const hitsAt = (now: number): string[] => overdueDue(s, now, O, () => true, buildDescendantActivity([s]), buildOpenChildDuties([s]), buildClosedDone([s]))
    .map((h) => h.duty.msg);
  assert.deepEqual(hitsAt(child.at + 130 * 60_000), [child.id], "只催子件: 根 / 步骤 1 因为下游开着不催, 步骤 2 排队中不催");
  const board = (d: typeof step2): boolean => overdueStateOf(s, openDuties(s).find((x) => x.msg === d.id)!, step2.at + 500 * 60_000, O, () => true, buildDescendantActivity([s]), buildOpenChildDuties([s]), buildClosedDone([s])).overdue;
  assert.equal(board(step2), false, "看板: 排队中的自派步骤不显示已超时");
  const ctx = { descendant: buildDescendantActivity([s]), openChild: buildOpenChildDuties([s]), closedDone: buildClosedDone([s]), planActive: () => false };
  const O2 = { minIdleMs: 60 * 60_000, humanWaitMs: 60 * 60_000 };
  assert.deepEqual(staleDutyDue(s, child.at + 48 * 3_600_000, O2, ctx).map((h) => h.duty.msg), [child.id], "stale-gc 只收子件, 不收自派步骤与根");
  // 子件交代后: 步骤 1 就绪, 过了阈值会被催 (它是 owner 的待办, 催的是 owner); 步骤 2 前置仍未满足 → 仍排队
  say(s, { author: WZ(C), kind: "reply", re: [child.id], status: "done", statusGiven: true, text: "好了" });
  const later = child.at + 130 * 60_000;
  assert.ok(hitsAt(later).includes(step1.id), "子件关了, 就绪的自派步骤会被催");
  assert.ok(!hitsAt(later).includes(step2.id), "前置未 done 的自派步骤仍不催");
}

// ⑥ leaveOps: owner 离开时它名下的自派步骤收成 canceled, 且不镜像
{
  const s = fixtureRoom("chat:wrLeave", [WZ(A), WZ(B)]);
  say(s, { author: WZ(A), kind: "task", to: [WZ(A)], text: "自派" });
  const ops = leaveOps(s, WZ(A), WZ(A), 5_000, "end");
  const canceled = ops.find((o): o is MsgRow => o.op === "msg" && o.status === "canceled")!;
  assert.equal(canceled.self, true);
  assert.equal(mirrors(canceled), false);
}

// ⑦ amend: 权限 / 原位改正文 / 改派唤醒 / after 无环 / 已关账不能改 / 重放一致
{
  tick();
  const job = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(B)], text: "v1: 写接口" }));
  await hub.pump();
  const n0 = pasted.length;
  assert.equal(hub.amend(room, { by: W(X), msg: job.id, text: "偷改" }).ok, false, "非成员不能改");
  const denied = hub.amend(room, { by: W(C), msg: job.id, text: "偷改" });
  assert.ok(!denied.ok && denied.status === 403, "既非提问方 / host / parent 的成员不能改");
  tick();
  const edit = hub.amend(room, { by: W(A), msg: job.id, text: "v2: 写接口 + 单测" });
  assert.ok(edit.ok && edit.changed.join() === "text", "提问方原位改正文");
  assert.equal(st().byId.get(job.id)!.text, "v2: 写接口 + 单测");
  assert.ok(st().byId.get(job.id)!.amendedAt);
  const note = triggersFor(job.id, "amended");
  assert.equal(note.length, 1, "处理人不是修改者 → 叫醒它读新全文");
  assert.deepEqual(note[0]!.wake, [B]);
  assert.match(note[0]!.text, /v2: 写接口 \+ 单测/);
  assert.equal(hub.amend(room, { by: W(A), msg: job.id, text: "v2: 写接口 + 单测" }).ok, false, "没有变化 = 400");
  await hub.pump();
  assert.ok(pasted.slice(n0).some((p) => p.target.endsWith("#bee") && p.text.includes("v2")), "B 的输入框里是新全文");

  // 自己改自己的自派步骤: 不叫醒任何人
  const mine = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(A)], text: "自己的一步" }));
  assert.ok(hub.amend(room, { by: W(A), msg: mine.id, text: "自己的一步 (改)" }).ok);
  assert.equal(triggersFor(mine.id, "amended").length, 0);

  // after: 改前置 + 无环
  tick();
  const p = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(A)], text: "P" }));
  const q = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(A)], text: "Q", after: [p.id] }));
  const cyc = hub.amend(room, { by: W(A), msg: p.id, after: [q.id] });
  assert.ok(!cyc.ok && cyc.status === 409 && /成环/.test(cyc.reason), "P 依赖 Q 而 Q 依赖 P → 成环");
  const selfRef = hub.amend(room, { by: W(A), msg: p.id, after: [p.id] });
  assert.ok(!selfRef.ok && selfRef.status === 400);
  const ghost = hub.amend(room, { by: W(A), msg: p.id, after: ["nope.99"] });
  assert.ok(!ghost.ok && ghost.status === 400, "认不出的前置");
  assert.ok(hub.amend(room, { by: W(A), msg: q.id, after: [] }).ok, "空数组 = 清掉前置");
  assert.deepEqual(openDuties(st()).find((d) => d.msg === q.id)!.after, undefined);
  assert.equal(triggersFor(q.id).length, 0, "owner 自己清自己步骤的前置: 它正在跑, 不叫醒它");
  // 别人名下排队的 duty 被提问方清掉前置 → 此刻就绪, 处理人从没被叫过 → 叫醒一次
  const queued = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(B)], text: "排队的活", after: [p.id] }));
  assert.deepEqual(queued.wake, []);
  assert.ok(hub.amend(room, { by: W(A), msg: queued.id, after: [] }).ok);
  assert.deepEqual(triggersFor(queued.id, "amended").map((m) => m.wake), [[B]], "前置清掉后叫醒处理人");

  // 改派: 单收件人 B → C; 账换人、行上的 to 换人、C 被叫醒、B 不再持有
  tick();
  const moved = hub.amend(room, { by: W(A), msg: job.id, to: W(C) });
  assert.ok(moved.ok && moved.changed.join() === "to");
  assert.deepEqual(holderIds(job.id), [C]);
  assert.deepEqual(st().byId.get(job.id)!.to, [W(C)]);
  assert.equal(triggersFor(job.id, "amended").length, 2);
  assert.deepEqual(triggersFor(job.id, "amended").at(-1)!.wake, [C]);
  const bad = hub.amend(room, { by: W(A), msg: job.id, to: W(X) });
  assert.ok(!bad.ok && bad.status === 409, "改派对象必须是 room 成员");

  // 已关账不能改; 直属 parent 能改 (B 是 C?? 此处 B.parent = A, 故 A 对 B 持有的账有 parent 权, 另验 parent 路径)
  tick();
  ok(hub.append(room, { author: W(C), kind: "reply", origin: "tool", re: [job.id], status: "done", statusGiven: true, text: "做完" }));
  const closed = hub.amend(room, { by: W(A), msg: job.id, text: "太晚了" });
  assert.ok(!closed.ok && closed.status === 409);
  const byB = ok(hub.append(room, { author: W(C), kind: "task", origin: "tool", to: [W(B)], text: "C 派给 B" }));
  assert.ok(hub.amend(room, { by: W(A), msg: byB.id, text: "C 派给 B (A 是 B 的 parent, 可改)" }).ok, "处理人的直属 parent 能改");

  // 重放: 从盘上重新 fold, 结果与内存一致
  await hub.pump();
  ({ hub, store } = mk());
  assert.equal(st().byId.get(job.id)!.text, "v2: 写接口 + 单测");
  assert.deepEqual(st().byId.get(job.id)!.to, [W(C)]);
  assert.equal(openDuties(st()).some((d) => d.msg === job.id), false, "重放后账仍是关的");
}

// ⑧ planStepsOf: after 只许指前面的步骤 / 外部全 id, 天然无环
{
  const good = planStepsOf([{ key: "a", text: "A" }, { key: "b", text: "B", after: ["a"], oracle: "npm test" }, { key: "c", text: "C", after: ["a", "b", "abcd1234.7"] }]);
  assert.ok(good.ok && good.steps[1]!.text.includes("验收: npm test") && good.steps[2]!.after.length === 3);
  const fwd = planStepsOf([{ key: "a", text: "A", after: ["b"] }, { key: "b", text: "B" }]);
  assert.ok(!fwd.ok && /只许指前面/.test(fwd.reason));
  assert.ok(!planStepsOf([{ key: "a", text: "A", after: ["a"] }]).ok, "指自己");
  assert.ok(!planStepsOf([{ key: "a", text: "A" }, { key: "a", text: "B" }]).ok, "key 重复");
  assert.ok(!planStepsOf([{ key: "a", text: "" }]).ok, "text 必填");
  assert.ok(!planStepsOf([]).ok, "空");
  assert.ok(!planStepsOf([{ key: "a", text: "A", after: ["nowhere"] }]).ok, "认不出的 after");
}

// ⑨ 名片: 自派步骤不进「别人欠我」, 挂在根 duty 下的折叠进它的 ↓依赖
{
  const s = fixtureRoom("adhoc:00000072", [WZ(A), WZ(B)]);
  const root = say(s, { author: WZ(B), kind: "task", to: [WZ(A)], text: "根 duty" });
  const a1 = say(s, { author: WZ(A), kind: "task", to: [WZ(A)], text: "步骤 1", for: root.id });
  const a2 = say(s, { author: WZ(A), kind: "task", to: [WZ(A)], text: "步骤 2", for: root.id, after: [a1.id] });
  const lone = say(s, { author: WZ(A), kind: "task", to: [WZ(A)], text: "没挂根的一步" });
  const nm = { nameOf: (w: Who) => (w.id === A ? "owner" : "bee"), roomLabel: (r: string) => r };
  const d = debtsOf([s], A, nm);
  assert.deepEqual(d.owes.map((x) => x.msg).sort(), [root.id, lone.id].sort(), "挂在根下的步骤折叠, 独立的一步仍单列");
  assert.deepEqual(d.owes.find((x) => x.msg === root.id)!.down!.map((l) => l.msg), [a1.id, a2.id], "根的 ↓依赖 列出步骤");
  assert.equal(d.owed.length, 0, "自派步骤不是「别人欠我」");
}

// ⑩ 提问方撤回自己问出去的 duty = chat_reply canceled (处理人是 wizard 也行); done 仍只有处理人能写
{
  tick();
  const job = ok(hub.append(room, { author: W(A), kind: "task", origin: "tool", to: [W(B)], text: "要撤回的活" }));
  await hub.pump();
  const stranger = hub.append(room, { author: W(C), kind: "reply", origin: "tool", re: [job.id], status: "canceled", statusGiven: true, text: "别人撤" });
  assert.equal(stranger.ok, false, "不是提问方也不是处理人: 不能撤");
  const doneByAsker = hub.append(room, { author: W(A), kind: "reply", origin: "tool", re: [job.id], status: "done", statusGiven: true, text: "我替它交代" });
  assert.equal(doneByAsker.ok, false, "提问方不能替处理人 done");
  tick();
  const cancel = ok(hub.append(room, { author: W(A), kind: "reply", origin: "tool", re: [job.id], status: "canceled", statusGiven: true, text: "不需要了" }));
  assert.deepEqual(cancel.closes, [job.id + "@wizard:" + B], "提问方撤回关账");
  assert.deepEqual(cancel.wake, [B], "处理人被叫醒知道撤了");
  assert.equal(openDuties(st()).some((d) => d.msg === job.id), false);
}

console.log("self-duty ok");
