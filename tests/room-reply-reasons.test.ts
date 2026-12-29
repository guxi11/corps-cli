// 契约 §2 的 status 写入权, 2026-12-27 分析 §3: 别人回给我的 need 降级成线程回复 (说明「未关账」),
// 其余 403 逐条写明原因 (谁何时关的 / 是 say 还是 trigger / 处理人是谁)。运行: npx tsx tests/room-reply-reasons.test.ts
import assert from "node:assert/strict";
import { DAEMON, applyOp, explainNotMine, judge, needAddressedTo, openDuties, type Draft, type JudgeCtx, type MsgRow, type Who } from "../src/shared/room.js";
import { H, rejects, room, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), human = H("T1");
const names: Record<string, string> = { [A.id]: "Ann", [B.id]: "Bob", [C.id]: "Cy" };
const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (names[w.id] ?? w.id) : w.kind === "human" ? "human:" + w.id : "corps");
const ctx: Partial<JudgeCtx> = { nameOf };
const tryJudge = (s: ReturnType<typeof room>, d: Partial<Draft> & { author: Who }) =>
  judge(s, { kind: "reply", text: "x", origin: "tool", ...d }, { now: 2_000 + s.seq, ...ctx });

// ── 1. 别人 (子成员) 回给我的 need: 我用任何 status 回都降级成线程回复, 回包带「未关账」 ──
for (const st of ["done", "passed", "canceled", "need", "progress"] as const) {
  const s = room("adhoc:000000a1", [A, B]);
  const q = say(s, { author: A, kind: "ask", to: [B], text: "做个事" });
  const need = say(s, { author: B, kind: "reply", re: [q.id], status: "need", statusGiven: true, text: "要哪个?" });
  assert.ok(needAddressedTo(s, need.id, A), "A 是 need 的提问者");
  assert.ok(!needAddressedTo(s, need.id, B), "B 自己写的不算");
  assert.ok(!needAddressedTo(s, q.id, B), "不是 reply 行不算");
  const v = tryJudge(s, { author: A, re: [need.id], status: st, statusGiven: true, text: "要 X" });
  assert.ok(v.ok, st + " 降级而不是 403: " + (v.ok ? "" : v.reason));
  if (!v.ok) continue;
  assert.equal(v.row.status, undefined, st + ": 降级成普通线程回复, 行上没有 status");
  assert.equal(v.row.closes, undefined, "不关账");
  assert.deepEqual(v.row.wake, [B.id], st + ": 仍唤醒被答的对方 (含 progress)");
  assert.match(v.note ?? "", /未关账/, "note 明说未关账");
  assert.match(v.note ?? "", /\.Bob/, "note 写明转给了谁");
  assert.match(v.note ?? "", /status 已忽略/);
  applyOp(s, v.row);
  assert.equal(openDuties(s).filter((d) => d.msg === q.id).length, 1, "B 名下原来那条账照旧开着");
}

// ── 1b. 一行里既有我自己的账又有别人回我的 need: 账照关, need 那条只是不关, note 不再说「status 已忽略」──
{
  const s = room("adhoc:000000a2", [A, B, C]);
  const q = say(s, { author: A, kind: "ask", to: [B], text: "做个事" });
  const need = say(s, { author: B, kind: "reply", re: [q.id], status: "need", statusGiven: true, text: "要哪个?" });
  const mine = say(s, { author: C, kind: "ask", to: [A], text: "你来答" });
  const v = tryJudge(s, { author: A, re: [need.id, mine.id], status: "done", statusGiven: true, text: "好了" });
  assert.ok(v.ok, v.ok ? "" : v.reason);
  if (v.ok) {
    assert.equal(v.row.status, "done", "我自己的账照旧按 done 关");
    assert.equal(v.row.closes?.length, 1);
    assert.match(v.note ?? "", /未关账/);
    assert.ok(!/status 已忽略/.test(v.note ?? ""), "status 没被忽略");
  }
}

// ── 1c. 回复自己说了 need 的行 / 无关第三者回 need → 仍 403 (只有被反问的提问者才降级) ──
{
  const s = room("adhoc:000000a3", [A, B, C]);
  const q = say(s, { author: A, kind: "ask", to: [B], text: "做个事" });
  const need = say(s, { author: B, kind: "reply", re: [q.id], status: "need", statusGiven: true, text: "要哪个?" });
  const why = rejects(s, { author: C, kind: "reply", re: [need.id], status: "done", statusGiven: true, text: "我替答" }, 403, ctx);
  assert.match(why, /reply \(need\)/, "第三者回 need 仍拒, 且写明是 reply 行不开账: " + why);
  // (B 自己在自己 need 的线程里写 done = 回到它的原账 (threadRoot), 是合法的关账, 不在此列)
}

// ── 2. 403 逐条写明原因 ──
{
  const s = room("adhoc:000000b1", [A, B, C]);
  // 账还开着, 处理人是别人
  const q = say(s, { author: A, kind: "ask", to: [B], text: "?" });
  let why = rejects(s, { author: C, kind: "reply", re: [q.id], status: "done", statusGiven: true, text: "我替它答" }, 403, ctx);
  assert.ok(why.includes(q.id) && why.includes("处理人是 .Bob"), "还开着: 点名处理人 — " + why);
  assert.match(why, /去掉 status/, "给出怎么改");

  // 已被别人关了: 谁 / 几点 / 什么状态
  const done = say(s, { author: B, kind: "reply", re: [q.id], status: "done", statusGiven: true, text: "好了" });
  why = rejects(s, { author: C, kind: "reply", re: [q.id], status: "done", statusGiven: true, text: "又一遍" }, 403, ctx);
  assert.match(why, /已由 \.Bob 于 \d\d:\d\d done 关账/, "已关: " + why);
  // 提问者自己也不能给已关的账再写 status
  why = rejects(s, { author: A, kind: "reply", re: [q.id], status: "done", statusGiven: true, text: "收到" }, 403, ctx);
  assert.match(why, /已由 \.Bob/, "提问者回已关账: " + why);

  // 回的是一条 chat_say
  const sayRow = say(s, { author: B, kind: "say", to: [C], text: "点你一下" });
  why = rejects(s, { author: C, kind: "reply", re: [sayRow.id], status: "done", statusGiven: true, text: "ok" }, 403, ctx);
  assert.match(why, /chat_say.*不开账/, "say 行: " + why);
  assert.ok(why.includes("\u200b") === false);
  // 不带 status 回同一条 = 普通线程回复, 通
  assert.ok(tryJudge(s, { author: C, re: [sayRow.id], text: "ok" }).ok, "不带 status 照常可回");

  // 回的是 daemon 的 trigger 行
  const trig: MsgRow = say(s, { author: DAEMON, kind: "trigger", sys: "overdue-remind", to: [B], re: [q.id], text: "[corps] 催一下", origin: "daemon" });
  why = rejects(s, { author: B, kind: "reply", re: [trig.id], status: "done", statusGiven: true, text: "ok" }, 403, ctx);
  assert.match(why, /trigger 行 \(overdue-remind\)/, "trigger 行: " + why);

  // 回的是人话
  const hs = say(s, { author: human, kind: "say", text: "大家好", origin: "inbound" });
  why = rejects(s, { author: C, kind: "reply", re: [hs.id], status: "done", statusGiven: true, text: "ok" }, 403, ctx);
  assert.ok(why.includes(hs.id), why);

  // 混着: 一条自己的 + 一条不是 → 整行 403, 只点不是自己的那条
  const q2 = say(s, { author: A, kind: "ask", to: [C], text: "?2" });
  why = rejects(s, { author: C, kind: "reply", re: [q2.id, q.id], status: "done", statusGiven: true, text: "ok" }, 403, ctx);
  assert.ok(why.includes(q.id) && !why.includes(q2.id + " ——"), "只点名不归自己的那条: " + why);

  // explainNotMine 纯函数, 缺 nameOf 退回 uid
  assert.match(explainNotMine(s, q.id), new RegExp("已由 " + B.id));
  assert.equal(explainNotMine(s, "nope"), "不在这个 room");
  void done;
}

// ── 3. 回归: 原有 403 / 线程回复 / need 语义不变 ──
{
  const s = room("adhoc:000000c1", [A, B, C]);
  const q = say(s, { author: A, kind: "ask", to: [B], text: "?" });
  for (const st of ["done", "passed", "canceled", "need", "progress"] as const)
    rejects(s, { author: C, kind: "reply", re: [q.id], status: st, statusGiven: true, text: "我替它答" }, 403);
  const v = judge(s, { kind: "reply", re: [q.id], text: "插一句", origin: "tool", author: C }, { now: 3_000 });
  assert.ok(v.ok && v.row.status === undefined && v.note === undefined, "普通线程回复没有 note");
}
// ── 4. 对人 need 的回包 note (2026-12-27 实录: 等子件写成 need, 人收到反问「需要等我做啥?」): 说明开出的
//    反问账、等子件时点名在等的执行者; 发错了可按回包 id canceled 撤回 ──
{
  const s = room("chat:wrX", [A, human]);
  const h = say(s, { author: human, kind: "say", origin: "inbound", text: "查下 x" });
  const v = tryJudge(s, { author: A, re: [h.id], status: "need", statusGiven: true, text: "要哪个分支?" });
  assert.ok(v.ok, v.ok ? "" : v.reason);
  if (v.ok) {
    assert.match(v.note ?? "", /human:T1/, "note 点出在谁名下开了反问账: " + v.note);
    assert.match(v.note ?? "", /反问账/);
    assert.match(v.note ?? "", /progress/, "note 给出等子件该用的 status");
    applyOp(s, v.row);
    assert.equal(openDuties(s).filter((d) => d.kind === "need").length, 1, "确实开了反问账");
  }
  // 等子件: 派出去的子件 for 挂着所持 duty → note 点名它在等的执行者
  const s2 = room("chat:wrY", [A, B, human]);
  const h2 = say(s2, { author: human, kind: "say", origin: "inbound", text: "查下 y" });
  say(s2, { author: A, kind: "task", to: [B], text: "去做 y", for: h2.id });
  const v2 = tryJudge(s2, { author: A, re: [h2.id], status: "need", statusGiven: true, text: "等 .Bob" });
  assert.ok(v2.ok, v2.ok ? "" : v2.reason);
  if (v2.ok) {
    assert.match(v2.note ?? "", /\.Bob/, "等子件时点名子件处理人: " + v2.note);
    assert.match(v2.note ?? "", /canceled/, "告诉模型怎么撤回");
    applyOp(s2, v2.row);
    // 发错了: 按回包 id 回 canceled 撤回反问账 (不留一条开在人名下的账)
    const undo = tryJudge(s2, { author: A, re: [v2.row.id], status: "canceled", statusGiven: true, text: "撤回" });
    assert.ok(undo.ok, undo.ok ? "" : undo.reason);
    if (undo.ok) applyOp(s2, undo.row);
    assert.equal(openDuties(s2).filter((d) => d.kind === "need").length, 0, "canceled 撤回反问账");
  }
}

// ── 4b. need 显式点名成员 (to 里有 wizard): 不自动补人提问者 / 不在人名下开反问账, 回包 note 提示改用 progress ──
{
  const s = room("chat:wrZ", [A, B, human]);
  const h = say(s, { author: human, kind: "say", origin: "inbound", text: "查下 z" });
  const v = tryJudge(s, { author: A, re: [h.id], to: [B], status: "need", statusGiven: true, text: "等 .Bob 确认" });
  assert.ok(v.ok, v.ok ? "" : v.reason);
  if (v.ok) {
    assert.deepEqual(v.row.to, [B], "只留点名的成员, 不补 human 提问者");
    assert.match(v.note ?? "", /progress/, "提示等同伴 / 子件用 progress: " + v.note);
    assert.match(v.note ?? "", /\.Bob/, "点出点名的是谁");
    applyOp(s, v.row);
    assert.equal(openDuties(s).filter((d) => d.kind === "need").length, 0, "人名下没有开反问账");
    assert.equal(s.duties.has(v.row.id + "@human:T1"), false);
    assert.equal(openDuties(s).filter((d) => d.msg === h.id).length, 1, "A 原账照旧开着");
  }
}

console.log("room-reply-reasons ok");
