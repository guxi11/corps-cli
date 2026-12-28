// index.ts 的两处胶水 (daemon/room-glue.ts): chat_reply 的 re 解析 (给了键 vs 没给键 / 回包带 re) 与 /new 提示钩子。
// 运行: npx tsx tests/room-glue.test.ts
import assert from "node:assert/strict";
import { makeNewSessionNoteHook, resolveReplyRe } from "../src/daemon/room-glue.js";
import { applyOp } from "../src/shared/room.js";
import { room, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2));
const label = (r: string): string => "【" + r + "】";

// ── resolveReplyRe ────────────────────────────────────────────────────
const s = room("adhoc:000000e1", [A, B]);
const ask = say(s, { author: A, kind: "ask", to: [B], text: "唯一的活" });
const base = { states: () => [s], me: B, roomLabel: label };
/** woken thunk + 调用计数: 显式写了 re 时不该被求值 (求值要读注册表 / 落盘记录)。 */
const woke = (ids?: string[]) => { const f = Object.assign(() => (f.calls++, ids), { calls: 0 }); return f; };

{ // 没给键 + 本轮已知且唯一欠着: 选它, 回包要带 re (extra), 并标 implied
  const w = woke([ask.id]);
  const r = resolveReplyRe({ ...base, raw: undefined, explicit: [], woken: w });
  assert.ok(r.ok && r.implied && r.re[0] === ask.id, JSON.stringify(r));
  assert.deepEqual(r.ok && r.extra, { re: [ask.id] }, "省略 re 时回包带上选中的那条 (模型据此知道答了谁)");
  assert.equal(w.calls, 1);
}
{ // 不知道本轮 (定时任务轮: 内存无本轮 + 日志无本轮): 省略 re 不自动选, 即使只欠着这一条 → 报错带候选
  const r = resolveReplyRe({ ...base, raw: undefined, explicit: [], woken: woke(undefined) });
  assert.ok(!r.ok, "woken 未知 → 不自动选 (旧版会静默 done 关掉它): " + JSON.stringify(r));
  if (r.ok) throw new Error("unreachable");
  assert.match(r.reason, /不知道这一轮/);
  assert.ok(r.reason.includes(ask.id) && r.reason.includes("re required"), "列候选并请显式写 re: " + r.reason);
}
{ // 给了键 (不管值): 完全走显式, 不挑、不加 extra、不求值 woken —— 含空值 (路由随后照旧 400 re required)
  const w = woke([ask.id]);
  const some = resolveReplyRe({ ...base, raw: ["x.9"], explicit: ["x.9"], woken: w });
  assert.ok(some.ok && !some.implied && some.re[0] === "x.9" && Object.keys(some.extra).length === 0, "显式 re 不带 extra");
  const empty = resolveReplyRe({ ...base, raw: [], explicit: [], woken: w });
  assert.ok(empty.ok && !empty.implied && empty.re.length === 0, "给了空值 ≠ 没给: 不替它挑, 交回空 re 由路由 400");
  assert.equal(w.calls, 0, "显式写了 re (含空值) 时 woken 不求值");
}
{ // 「给了键」的判定: "" / [] / "  " 都算给了 (空值不被当成省略), undefined / null 才是没给
  for (const raw of ["", [], "  ", [""]] as unknown[]) {
    const r = resolveReplyRe({ ...base, raw, explicit: [], woken: woke([ask.id]) });
    assert.ok(r.ok && !r.implied && r.re.length === 0, "raw=" + JSON.stringify(raw) + " 是显式的空值, 不挑 duty");
  }
  for (const raw of [undefined, null] as unknown[]) {
    const r = resolveReplyRe({ ...base, raw, explicit: [], woken: woke([ask.id]) });
    assert.ok(r.ok && r.implied && r.re[0] === ask.id, "raw=" + String(raw) + " = 省略 → 取本轮唯一欠着的");
  }
}
{ // 没给键 + 零条: 报错; 本轮已知但没开账: 报错 (不关别处的账)
  const none = resolveReplyRe({ ...base, me: A, raw: undefined, explicit: [], woken: woke([ask.id]) });
  assert.ok(!none.ok && /没有欠着/.test(none.reason));
  const talk = say(s, { author: A, kind: "say", text: "不开账的一句" });
  const turn = resolveReplyRe({ ...base, raw: undefined, explicit: [], woken: woke([talk.id]) });
  assert.ok(!turn.ok && /本轮唤醒你的消息没有给你开账/.test(turn.reason), "本轮没给它开账 → 不去关 " + ask.id);
  const hit = resolveReplyRe({ ...base, raw: undefined, explicit: [], woken: woke([ask.id]) });
  assert.ok(hit.ok && hit.re[0] === ask.id, "本轮开了账 → 选它");
}

// ── makeNewSessionNoteHook ────────────────────────────────────────────
{
  const posts: Array<[string, string]> = [];
  const read = room("adhoc:000000e2", [A, B]);
  for (let i = 0; i < 4; i++) say(read, { author: A, kind: "say", text: "第 " + i });
  applyOp(read, { op: "seen", at: 9_000, room: read.id, who: B, seq: 4 });
  const hook = makeNewSessionNoteHook({
    roomSelfOf: (t) => (t === "chat:wrB" ? B : undefined),
    states: () => [read], roomLabel: label, post: (t, text) => posts.push([t, text]),
  });
  hook("chat:wrB");
  assert.equal(posts.length, 1, "有读过的 → 投一条");
  assert.equal(posts[0]![0], "chat:wrB", "投给这个会话 (target) 的信箱");
  assert.match(posts[0]![1], /此前读过的 4 条/);
  hook("chat:unknown");
  assert.equal(posts.length, 1, "不在名册上 (没有 uid) = 什么也不投");
  makeNewSessionNoteHook({ roomSelfOf: () => A, states: () => [read], roomLabel: label, post: (t, x) => posts.push([t, x]) })("chat:wrA");
  assert.equal(posts.length, 1, "A 的游标是 0, 一条没读过 = 不投");
}

console.log("room-glue: ok");
