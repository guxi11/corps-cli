// chat_reply 省略 re = 调用者此刻唯一欠着的 duty (shared/room-view.ts pickSoleOwed); 零条 / 多条报错并列候选。
// 运行: npx tsx tests/reply-implied-re.test.ts
import assert from "node:assert/strict";
import { OWED_LIST_MAX, pickSoleOwed } from "../src/shared/room-view.js";
import { DAEMON } from "../src/shared/room.js";
import { room, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), C = W(uid(3));
const label = (r: string): string => "【" + r + "】";
/** 「本轮被这些 room 里的全部消息唤醒」: 已知本轮时的宽口径 (只用来单独测「挑唯一一条」本身)。 */
const every = (...ss: Array<ReturnType<typeof room>>): Set<string> => new Set(ss.flatMap((s) => s.msgs.map((m) => m.id)));

// ① 恰好一条: 返回它的 id 与 room
{
  const s = room("adhoc:000000b1", [A, B]);
  const ask = say(s, { author: A, kind: "ask", to: [B], text: "看一下这个 bug。再多一句" });
  const p = pickSoleOwed([s], B, label, every(s));
  assert.ok(p.ok && p.msg === ask.id && p.room === s.id, JSON.stringify(p));
  // 不知道本轮 (定时任务轮 / 手敲 / 重启后): 即使只欠着这一条也不自动选 —— 报错, 标明「不知道这一轮」并列候选
  const unknown = pickSoleOwed([s], B, label);
  assert.ok(!unknown.ok, "woken 未知 → 不自动选: " + JSON.stringify(unknown));
  if (unknown.ok) throw new Error("unreachable");
  assert.match(unknown.reason, /不知道这一轮/);
  assert.ok(unknown.reason.includes(ask.id) && unknown.reason.includes("re required"), "候选列出, 请显式写 re: " + unknown.reason);
}

// ② 零条: 没人派给 B / 派给别人的不算 / 已关的不算 → 报错, 不猜
{
  const s = room("adhoc:000000b2", [A, B, C]);
  const none = pickSoleOwed([s], B, label, every(s));
  assert.ok(!none.ok && /没有欠着的 duty/.test(none.reason) && /re required/.test(none.reason), JSON.stringify(none));
  const toC = say(s, { author: A, kind: "ask", to: [C], text: "给 C 的" });
  assert.ok(!pickSoleOwed([s], B, label, every(s)).ok, "别人名下的不算");
  const mine = say(s, { author: A, kind: "ask", to: [B], text: "给 B 的" });
  assert.ok(pickSoleOwed([s], B, label, every(s)).ok);
  const closed = say(s, { author: B, kind: "reply", re: [mine.id], status: "done", statusGiven: true, text: "好了" });
  assert.ok(closed.closes?.length, "前提: 这条回复关了账");
  const after = pickSoleOwed([s], B, label, every(s));
  assert.ok(!after.ok && /没有欠着/.test(after.reason), "关账后回到零条: " + JSON.stringify(after));
  const forC = pickSoleOwed([s], C, label, every(s));
  assert.ok(forC.ok && forC.msg === toC.id, "C 仍欠着自己那条");
}

// ③ 多条 (跨 room): 报错并列出每条的 id + room + 一句话题
{
  const s1 = room("adhoc:000000b3", [A, B]), s2 = room("adhoc:000000b4", [C, B]);
  const q1 = say(s1, { author: A, kind: "ask", to: [B], text: "第一件: 修 daemon 重启后的缺省 room。\n细节略" });
  const q2 = say(s2, { author: C, kind: "task", to: [B], text: "第二件: 补测试" });
  const p = pickSoleOwed([s1, s2], B, label);
  assert.ok(!p.ok, "两条不猜");
  if (p.ok) throw new Error("unreachable");
  assert.match(p.reason, /欠着 2 条/);
  for (const q of [q1, q2]) assert.ok(p.reason.includes(q.id), "候选列出 id " + q.id + ": " + p.reason);
  assert.ok(p.reason.includes(label(s1.id)) && p.reason.includes(label(s2.id)), "带 room 标签");
  assert.match(p.reason, /第一件: 修 daemon 重启后的缺省 room/, "带一句话题");
  assert.ok(p.reason.split("\n").filter((l) => l.startsWith("  ")).length === 2, "每条候选只占一行 (正文折行被压平)");
}

// ④ 候选太多只列前 OWED_LIST_MAX 条并标 (+N)
{
  const s = room("adhoc:000000b5", [A, B]);
  const n = OWED_LIST_MAX + 3;
  for (let i = 0; i < n; i++) say(s, { author: A, kind: "ask", to: [B], text: "件 " + i });
  const p = pickSoleOwed([s], B, label);
  assert.ok(!p.ok);
  if (p.ok) throw new Error("unreachable");
  assert.match(p.reason, new RegExp("欠着 " + n + " 条"));
  assert.match(p.reason, /…\(\+3\)/);
  assert.equal(p.reason.split("\n").filter((l) => l.startsWith("  ")).length, OWED_LIST_MAX + 1, "列 OWED_LIST_MAX 行 + 一行 (+N)");
}

// ⑤ 一条 duty 的两个 state 副本 (同一 msg 不会算两次): 同一 room 重复传入也只算一条
{
  const s = room("adhoc:000000b6", [A, B]);
  const q = say(s, { author: A, kind: "ask", to: [B], text: "只有一条" });
  const p = pickSoleOwed([s, s], B, label, every(s));
  assert.ok(p.ok && p.msg === q.id, "同一 msg 去重: " + JSON.stringify(p));
}
// ⑥ join-req (入群申请, host 名下) 不算「欠着的 duty」: 那是 room_approve 的事, 不能被省略 re 的 chat_reply 顺手答掉
{
  const s = room("adhoc:000000b7", [A, B]); // A 是 host (加入序最小)
  const outsider = W(uid(9));
  const req = say(s, { author: outsider, kind: "join-req", text: "想进来" });
  assert.ok([...s.duties.values()].some((d) => d.kind === "join-req" && !d.closed), "前提: host 手上有一条未关的 join-req");
  const p = pickSoleOwed([s], A, label, every(s));
  assert.ok(!p.ok && /没有欠着/.test(p.reason), "host 只有 join-req 时算零条: " + JSON.stringify(p));
  const q = say(s, { author: B, kind: "ask", to: [A], text: "真正的活" });
  const p2 = pickSoleOwed([s], A, label, every(s));
  assert.ok(p2.ok && p2.msg === q.id && p2.msg !== req.id, "join-req 不参与计数: " + JSON.stringify(p2));
}
// ⑦ 已知本轮唤醒的消息: 只在这些消息开出的账里挑唯一一条, 不顺手关别处陈旧的 duty
{
  const a = room("adhoc:000000b8", [A, B]), b = room("adhoc:000000b9", [C, B]);
  const stale = say(b, { author: C, kind: "ask", to: [B], text: "B room 里一条陈旧的账" });
  const talk = say(a, { author: A, kind: "say", text: "A room 里不开账的一句闲话" }); // 唤醒了 B 但没给 B 开账
  const woken = new Set([talk.id]);
  const p = pickSoleOwed([a, b], B, label, woken);
  assert.ok(!p.ok, "本轮没有给它开账, 不能把陈旧的 B 账当成唯一: " + JSON.stringify(p));
  if (p.ok) throw new Error("unreachable");
  assert.match(p.reason, /本轮唤醒你的消息没有给你开账/);
  assert.ok(p.reason.includes(stale.id), "候选里列出了手上那条陈旧的, 让它显式选: " + p.reason);
  // 对照: 不知道本轮 (woken 不给) 时, 即使手上只有这一条陈旧 duty 也不自动选 (误关账不可接受) —— 报错列候选
  const unknown = pickSoleOwed([a, b], B, label);
  assert.ok(!unknown.ok, "不知道本轮 → 不自动选: " + JSON.stringify(unknown));
  if (unknown.ok) throw new Error("unreachable");
  assert.match(unknown.reason, /不知道这一轮/);
  assert.ok(unknown.reason.includes(stale.id), "候选里有那条陈旧的, 由它显式选");
  // 本轮被一条真正开账的消息唤醒: 唯一 → 选它, 即便手上另有陈旧账
  const real = say(a, { author: A, kind: "ask", to: [B], text: "A room 里这一轮的活" });
  const p2 = pickSoleOwed([a, b], B, label, new Set([real.id]));
  assert.ok(p2.ok && p2.msg === real.id && p2.room === a.id, "本轮唯一: " + JSON.stringify(p2));
  // 本轮是被 overdue 补唤醒的 trigger 行叫醒的 (trigger.re 指向 duty): 这条 duty 也算本轮的
  const tr = say(a, { author: DAEMON, kind: "trigger", to: [B], re: [real.id], sys: "overdue-remind", text: "催一下" });
  const p2b = pickSoleOwed([a, b], B, label, new Set([tr.id]));
  assert.ok(p2b.ok && p2b.msg === real.id, "trigger 行 re 着的 duty 算本轮: " + JSON.stringify(p2b));
  // 本轮开了两条 → 报错只列本轮的两条, 不混进陈旧的
  const real2 = say(a, { author: A, kind: "task", to: [B], text: "A room 里这一轮的另一件" });
  const p3 = pickSoleOwed([a, b], B, label, new Set([real.id, real2.id]));
  assert.ok(!p3.ok);
  if (p3.ok) throw new Error("unreachable");
  assert.match(p3.reason, /本轮唤醒你的消息开了 2 条 duty/);
  assert.ok(p3.reason.includes(real.id) && p3.reason.includes(real2.id) && !p3.reason.includes(stale.id), "只列本轮的: " + p3.reason);
}

console.log("reply-implied-re: ok");
