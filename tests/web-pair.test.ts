// 一个对话一个 item: 同一对 (人, 成员) 的 web 1:1 并进它们已有的两人对话 (读侧, 账本不动)。
import assert from "node:assert/strict";
import { buildRoomFact, type RoomFact } from "../src/shared/room-view.js";
import type { RenderNames } from "../src/shared/room.js";
import { foldWebPairs, mergedHistory } from "../src/shared/web-pair.js";
import { webRoomId, webShownTitle } from "../src/shared/web-room.js";
import { meRoomId } from "../src/daemon/me-room.js";
import { H, room, say, uid, W } from "./room-fixture.js";

const names: RenderNames = { nameOf: (w) => (w.kind === "human" ? "z" : "me-z"), roomLabel: (r) => "L:" + r };
const ME = uid(1), OTHER = uid(2);
const REAL = "feishu:ou_5062c052522f336e7b30bf1149610689";   // 说话行里的真 id
const LOSSY = "feishu-ou_5062c052522f336e7b30bf";            // 旧版 me-room 成员表里的有损写法 (同一个人)

// me-room: 成员是有损 id 的人 + wizard; web room: 真 id 的人 + 同一个 wizard (现网就是这个形状)
const meRoom = room(meRoomId(REAL), [W(ME), H(LOSSY)], 100);
say(meRoom, { author: H(REAL), kind: "say", text: "me 房里的话", origin: "inbound" }, { now: 1_000 });
const webId = webRoomId(REAL, ME);
const web = room(webId, [W(ME), H(REAL)], 200);
say(web, { author: H(REAL), kind: "say", text: "网页上的话", origin: "inbound", via: "web" }, { now: 5_000 });
say(web, { author: W(ME), kind: "say", text: "回话", origin: "tool" }, { now: 6_000 });
const fact = (s: ReturnType<typeof room>, extra: Partial<RoomFact> = {}): RoomFact => ({ ...buildRoomFact(s, names), ...extra });

// ── 并入: 只剩主 room, 带 merged; last 取较新者; openDuties 相加; ball 逐人相加 ──
{
  const m = fact(meRoom, { openDuties: 1, ball: { ["human:" + REAL]: 1 } });
  const w = fact(web, { openDuties: 2, ball: { ["human:" + REAL]: 1, ["wizard:" + ME]: 1 } });
  const out = foldWebPairs([m, w]);
  assert.deepEqual(out.rooms.map((r) => r.id), [meRoom.id], "web room 并进主 room, 列表只一个");
  assert.deepEqual(out.into, { [webId]: meRoom.id });
  const r = out.rooms[0]!;
  assert.deepEqual(r.merged, [webId]);
  assert.equal(r.openDuties, 3, "未决 duty 两边相加");
  assert.deepEqual(r.ball, { ["human:" + REAL]: 2, ["wizard:" + ME]: 1 }, "任一边等人 = 等人 (逐人相加)");
  assert.equal(r.last!.preview, w.last!.preview, "最后一句 / 时间取较新的那边");
  assert.equal(r.last!.seq, m.last!.seq + w.last!.seq, "seq 取两边之和: 任一边新增一行都严格变大 (前端未读按它数)");
}

// ── 不并: 没有主 room / 成员不止两个 / 是别的人或别的 wizard ──
{
  assert.deepEqual(foldWebPairs([fact(web)]).rooms.map((r) => r.id), [webId], "这一对只有 web 对话: 留着它");
  const three = room("chat:wrgroup", [W(ME), H(REAL), W(OTHER)], 100);
  assert.deepEqual(foldWebPairs([fact(three), fact(web)]).into, {}, "三个人的群不是这一对的两人对话");
  const other = room(meRoomId("someone:else"), [W(ME), H("someone:else")], 100);
  assert.deepEqual(foldWebPairs([fact(other), fact(web)]).into, {}, "别人的单聊不并");
  const otherW = room(meRoomId(REAL) + "x", [W(OTHER), H(LOSSY)], 100);
  assert.deepEqual(foldWebPairs([fact(otherW), fact(web)]).into, {}, "同一个人但另一个 wizard 的单聊不并");
  const adhoc = room("adhoc:abc", [W(ME), H(REAL)], 100);
  assert.deepEqual(foldWebPairs([fact(adhoc), fact(web)]).into, {}, "没绑定传输的 room 不算「已有的单聊」");
}

// ── 规则对所有 (人, 成员) 对一视同仁: 绑定的 user: 单聊同样并 (不是 me 分身特例) ──
{
  const dm = room("user:ou_xyz", [W(OTHER), H("feishu:ou_xyz")], 100);
  const w2 = room(webRoomId("feishu:ou_xyz", OTHER), [W(OTHER), H("feishu:ou_xyz")], 200);
  assert.deepEqual(foldWebPairs([fact(dm), fact(w2)]).into, { [w2.id]: dm.id });
}

// ── 合并历史: 两边账本按时间合成一条线, 每行仍带自己的 room 与 id; 分页游标不丢行 ──
{
  const h = mergedHistory([meRoom, web], { limit: 60 }, names);
  assert.deepEqual(h.msgs.map((m) => [m.room, m.text]), [[meRoom.id, "me 房里的话"], [webId, "网页上的话"], [webId, "回话"]], "按时间排, 各自带 room");
  assert.equal(h.total, 3);
  assert.equal(h.earlier, undefined);
  const p1 = mergedHistory([meRoom, web], { limit: 2 }, names);
  assert.deepEqual(p1.msgs.map((m) => m.text), ["网页上的话", "回话"]);
  assert.ok(p1.earlier, "还有更早的");
  const p2 = mergedHistory([meRoom, web], { limit: 2, before: p1.earlier }, names);
  assert.deepEqual(p2.msgs.map((m) => m.text), ["me 房里的话"], "用上一页给的游标翻页, 不丢不重");
  assert.deepEqual(mergedHistory([meRoom, web], { limit: 2, before: p1.msgs[0]!.id }, names).msgs.map((m) => m.text), ["me 房里的话"], "前端把游标截回消息 id 也认");
  assert.deepEqual(mergedHistory([meRoom, web], { limit: 2, before: "no.such" }, names).msgs, [], "游标认不出 = 没有更早的了, 不是从头来过");
  assert.deepEqual(mergedHistory([meRoom], { limit: 60 }, names).msgs.map((m) => m.text), ["me 房里的话"], "只有一个 room 时就是原来的历史");
}
// 显示层标题: web 1:1 去掉「web · 」来源前缀 (来源由列表行「网页」标表达); 其它 room 一字不动; 账本里的 title 不改写
assert.equal(webShownTitle(webRoomId("U1", ME), "web · z ↔ .me-z"), "", "自动 open 标题不是人起的名, 显示层清空 (留给首条消息)");
assert.equal(webShownTitle(webRoomId("U1", ME), "room view"), "room view", "人改过的 room 名原样保留");
assert.equal(webShownTitle("me:feishu-ou_x", "web · 开头的普通标题"), "web · 开头的普通标题", "非 web room 不动");
assert.equal(webShownTitle(webRoomId("U1", ME), "z ↔ me-z"), "z ↔ me-z", "没有前缀 = 原样");
// 新 web room 的 open 不再写占位 title: 显示回落走首条消息缩略 / 成员名; 老占位 title 仍兼容 (上面已断言)
{
  const freshWeb = room(webRoomId("U2", ME), [W(ME), H("U2")], 100);
  assert.equal(freshWeb.title, undefined, "新 web 1:1 room 无 title");
  const f0 = buildRoomFact(freshWeb, names);
  assert.equal(webShownTitle(freshWeb.id, f0.title), "", "无名 -> 显示层空, 由回落补");
  assert.equal(f0.firstAsk, undefined, "还没消息: 回落成员名");
  assert.equal(f0.members.length, 2);
  say(freshWeb, { author: H("U2"), kind: "say", text: "第一条消息", origin: "inbound" }, { now: 1_000 });
  assert.equal(buildRoomFact(freshWeb, names).firstAsk, "第一条消息", "有消息后: 单聊显示回落首条消息缩略");
}
console.log("web-pair ok");
