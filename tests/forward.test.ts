// 引用转发 (forward-not-summarize P1): judgeForward 的 v1 边界、judge 落行、mirrors、出站计划 (先转发再增量 / 同群改引用块)、唤醒渲染与 rolepage 引用块。
import assert from "node:assert/strict";
import { forwardPlan, judgeForward, FORWARD_MAX, type Located } from "../src/shared/forward.js";
import { mirrors, renderMsgLine, type RoomState, type Who } from "../src/shared/room.js";
import { msgDecorator } from "../src/shared/duty-enrich.js";
import { toRoomMsg } from "../src/shared/room-view.js";
import { H, rejects, room as mkRoom, say, uid, W } from "./room-fixture.js";

const [host, kid, other] = [W(uid(1)), W(uid(2)), W(uid(3))];
const human = H("zyy");
const names: Record<string, string> = { [host.id]: ".host", [kid.id]: ".kid", [other.id]: ".other", zyy: "zyy" };
const nameOf = (w: Who): string => names[w.id] ?? w.id;

const group = mkRoom("chat:wrG", [host, kid]);
const dm = mkRoom("dm:a|b", [host, kid]);
const side = mkRoom("dm:b|c", [kid, other]);
const otherGroup = mkRoom("chat:wrH", [host, kid]);
const all: RoomState[] = [group, dm, side, otherGroup];
const locate = (id: string): Located | undefined => {
  for (const s of all) { const row = s.byId.get(id); if (row) return { room: s.id, state: s, row }; }
  return undefined;
};

const ask = say(group, { author: human, kind: "say", text: "把 X 修好", origin: "inbound" });
const task = say(dm, { author: host, kind: "task", to: [kid], text: "修复 X 的超时。验收: 单测过", for: ask.id });
const long = "修好了, 根因是重试没退避。\n\n" + "细节".repeat(400) + "\n\ncommit abc1234\nARTIFACT: src/x.ts";
const done = say(dm, { author: kid, kind: "reply", re: [task.id], status: "done", statusGiven: true, text: long });

// ── judgeForward ──
{
  const v = judgeForward({ by: host, target: group.id, ids: [done.id], locate });
  assert.ok(v.ok && v.rows[0]!.row.id === done.id, "dm 里子件对我派的活的交代可以转进群");
  const bad = (ids: string[], status: number, re: RegExp, by: Who = host, target = group.id): void => {
    const r = judgeForward({ by, target, ids, locate });
    assert.ok(!r.ok, "应被拒: " + ids.join(","));
    if (!r.ok) { assert.equal(r.status, status, r.reason); assert.match(r.reason, re); }
  };
  bad([], 400, /至少/);
  bad(["nope.1"], 400, /认不出/);
  bad(Array.from({ length: FORWARD_MAX + 1 }, (_, i) => "x." + i), 400, /最多/);
  // 不是源 room 成员: .other 不在 dm:a|b
  bad([done.id], 403, /不是 .*成员/, other);
  // 人的话不转 (哪怕在 dm 里看得见)
  bad([ask.id], 403, /只转成员对你派出去的活/);
  // 别人之间的往来: .kid 回 .other 派的活, .host 不是提问方 (且不在那个 room)
  const t2 = say(side, { author: other, kind: "task", to: [kid], text: "帮我看 Y" });
  const r2 = say(side, { author: kid, kind: "reply", re: [t2.id], status: "done", statusGiven: true, text: "Y 看过了" });
  bad([r2.id], 403, /成员/);
  { const sideHost = mkRoom("dm:x|y", [host, kid, other]); all.push(sideHost);
    const t3 = say(sideHost, { author: other, kind: "task", to: [kid], text: "帮我看 Z" });
    const r3 = say(sideHost, { author: kid, kind: "reply", re: [t3.id], status: "done", statusGiven: true, text: "Z 看过了" });
    bad([r3.id], 403, /只转成员对你派出去的活/, host); }
  // 不跨群: 别的群里的交代不能搬进这个群
  const t4 = say(otherGroup, { author: host, kind: "task", to: [kid], text: "在 H 群做 W" });
  const r4 = say(otherGroup, { author: kid, kind: "reply", re: [t4.id], status: "done", statusGiven: true, text: "W 好了" });
  bad([r4.id], 403, /不跨群/);
  assert.ok(judgeForward({ by: host, target: otherGroup.id, ids: [r4.id], locate }).ok, "同一个群里引用自己派的活的交代可以");
  // 自己的话不转
  const mine = say(dm, { author: host, kind: "reply", re: [done.id], text: "收到" });
  bad([mine.id], 403, /只转成员对你派出去的活/);
}

// ── judge: forward 落行; 只转不写 = done; say 只转也成行; 人话不带 forward ──
const relay = say(group, { author: host, kind: "reply", re: [ask.id], text: "", forward: [done.id] });
assert.deepEqual(relay.forward, [done.id], "行上记引用");
assert.equal(relay.status, "done", "处理人只转不写正文 = done (不是 passed)");
assert.ok((relay.closes ?? []).length === 1, "关掉了人那条 duty");
assert.ok(mirrors(relay), "只有 forward 没有正文的行也出站");
const relaySay = say(group, { author: host, kind: "say", text: "", forward: [done.id] });
assert.deepEqual(relaySay.forward, [done.id]);
rejects(group, { author: host, kind: "say", text: "" }, 400);
const humanFwd = say(group, { author: human, kind: "say", text: "看看", origin: "inbound", forward: [done.id] });
assert.equal(humanFwd.forward, undefined, "人话不带 forward");

// ── 唤醒渲染: 只露引用, 不展开原文 ──
{
  const line = renderMsgLine(relay, { nameOf, roomLabel: (r) => r }, 500);
  assert.match(line, /↪转发 /);
  assert.ok(!line.includes("细节细节"), "原文不进注入");
}

// ── 出站计划: 先转发 (原作者头、截取、标明谁转的), 再增量 ──
{
  const row = { ...relay, text: "另外: 重试上限我改成了 5 次。" };
  const p = forwardPlan(row, [locate(done.id)!], { nameOf, askOf: (l) => l.state.byId.get(l.row.re![0]!) });
  assert.equal(p.pre.length, 1, "dm 里的源 → 先单独发一条");
  const pre = p.pre[0]!;
  assert.deepEqual(pre.author, kid, "转发那条署原作者");
  assert.equal(pre.room, group.id);
  assert.notEqual(pre.id, row.id);
  assert.equal(pre.forward, undefined);
  assert.equal(pre.re, undefined, "转发体不挂 re (不重复回人那条)");
  assert.match(pre.text, /^↪ \.host 转发 · 交代 「修复 X 的超时/);
  assert.match(pre.text, /修好了, 根因是重试没退避/);
  assert.ok(pre.text.length < long.length, "长原文被截取");
  assert.match(pre.text, /commit abc1234/, "截掉的 commit 补回来");
  assert.match(pre.text, /ARTIFACT: src\/x\.ts/);
  assert.match(pre.text, /全文 \d+ 字, 见 \.kid/);
  assert.equal(p.row.text, "另外: 重试上限我改成了 5 次。", "增量原样在后");
  assert.equal(p.row.forward, undefined, "增量行去掉 forward (出站不再递归)");
  assert.deepEqual(p.row.re, relay.re);
  // 只转不补: 增量为空 → 调用方只发转发体
  const bare = forwardPlan(relay, [locate(done.id)!], { nameOf });
  assert.equal(bare.pre.length, 1);
  assert.equal(bare.row.text, "");
  assert.match(bare.pre[0]!.text, /^↪ \.host 转发\n/, "认不出派活 = 不带标题");
}

// ── 同群: 原行已出过站 → 不重发, 增量前加引用块 ──
{
  const t = say(group, { author: host, kind: "task", to: [kid], text: "在群里做 V" });
  const r = say(group, { author: kid, kind: "reply", re: [t.id], status: "done", statusGiven: true, text: "V 做完了, 结果在 out.txt" });
  assert.ok(mirrors(r));
  const row = say(group, { author: host, kind: "reply", re: [ask.id], text: "顺带关了旧开关。", forward: [r.id] });
  const p = forwardPlan(row, [locate(r.id)!], { nameOf });
  assert.equal(p.pre.length, 0, "同群已看过的不重发");
  assert.match(p.row.text, /^> \.kid: V 做完了, 结果在 out\.txt\n\n顺带关了旧开关。$/);
  // 混合: 一条同群 + 一条 dm → dm 那条先发, 同群那条成引用块
  const mix = forwardPlan(row, [locate(r.id)!, locate(done.id)!], { nameOf });
  assert.equal(mix.pre.length, 1);
  assert.deepEqual(mix.pre[0]!.author, kid);
  assert.match(mix.row.text, /^> \.kid: V 做完了/);
}

// ── rolepage: quoted 引用块 ──
{
  const n = { nameOf, roomLabel: (r: string) => r };
  const deco = msgDecorator([group], n, undefined, all)(() => ({}));
  const m = deco(toRoomMsg(relay, n));
  assert.deepEqual(m.forward, [done.id]);
  assert.equal(m.quoted?.length, 1);
  assert.equal(m.quoted![0]!.authorName, ".kid");
  assert.equal(m.quoted![0]!.room, dm.id);
  assert.equal(m.quoted![0]!.cut, true);
  const plain = deco(toRoomMsg(ask, n));
  assert.equal(plain.quoted, undefined, "没有 forward 的行不挂");
}

console.log("forward ok");
