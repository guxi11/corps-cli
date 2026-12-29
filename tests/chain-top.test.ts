// 链顶归并: dm 里的 duty 沿 re / for (跨 room) 找到链顶那行所在的 room, 看板卡带 topRoom, 列表按它归并 (标题 / 预览 / 排序 / 未读都归链顶)。
import assert from "node:assert/strict";
import { buildDutyBoard, type BoardEnv } from "../src/shared/duty-board.js";
import type { RenderNames } from "../src/shared/room.js";
import { chainTopRoomOf } from "../src/shared/view-scope.js";
import { H, room, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), U = H("U1");
const names: RenderNames = { nameOf: (w) => w.id, roomLabel: (r) => r };
const env: BoardEnv = { names, now: 1000, thresholds: { remindMs: 60_000, groupMs: 120_000 } };

const G = room("chat:wrG", [A, B, C, U]);
const human = say(G, { author: U, kind: "say", text: "人的需求", origin: "inbound" });
const DM1 = room("dm:a|b", [A, B]);
const DM2 = room("dm:b|c", [B, C]);
const k1 = say(DM1, { author: A, kind: "ask", to: [B], text: "派给 B", for: human.id, origin: "tool" });   // 链顶 = 群里人的那句
const k2 = say(DM2, { author: B, kind: "ask", to: [C], text: "B 再派给 C", for: k1.id, origin: "tool" });  // 跨两间 room 往上
const k3 = say(DM1, { author: A, kind: "ask", to: [B], text: "没有血缘的活", origin: "tool" });            // 无 re / for = 自己就是链顶
const k4 = say(DM1, { author: A, kind: "ask", to: [B], text: "只有 re 的活 (re 只能指同 room 的行)", re: [k1.id], origin: "tool" });

// ── 纯函数: 链顶所在 room ──
{
  const top = chainTopRoomOf([G, DM1, DM2]);
  assert.equal(top(DM1.id, k1.id), G.id, "for 指向群里的人话 → 群");
  assert.equal(top(DM2.id, k2.id), G.id, "跨两间 room 一路往上");
  assert.equal(top(DM1.id, k3.id), DM1.id, "没有 re / for = 自己所在的 room");
  assert.equal(top(DM1.id, k4.id), G.id, "re 也算血缘");
  assert.equal(top(DM1.id, "nope"), DM1.id, "未知行 = 传入的 room");
  assert.equal(chainTopRoomOf([DM1, DM2])(DM2.id, k2.id), DM1.id, "往上走到没载入的 room 就停在能到的最高处");
}

// ── 看板卡: 只在链顶不是本 room 时带 topRoom ──
{
  const b = buildDutyBoard([G, DM1, DM2], {}, env);
  const by = new Map([...b.columns.open.cards, ...b.columns.overdue.cards].map((c) => [c.msg, c]));
  assert.equal(by.get(k1.id)!.topRoom, G.id);
  assert.equal(by.get(k2.id)!.topRoom, G.id);
  assert.equal(by.get(k3.id)!.topRoom, undefined, "链顶就是本 room: 不带");
  assert.equal(by.get(k4.id)!.topRoom, G.id);
}
// ── 无血缘 dm 根账的归并 (dmAnchorOf): 全房 wizard 成员同属一间对话 → 链顶按那间算 (只作读侧归并) ──
{
  const b = buildDutyBoard([G, DM1, DM2], {}, { ...env, dmAnchorOf: (s) => (s.id.startsWith("dm:") ? G.id : undefined) });
  const by = new Map([...b.columns.open.cards, ...b.columns.overdue.cards].map((c) => [c.msg, c]));
  assert.equal(by.get(k3.id)!.topRoom, G.id, "无血缘的 dm 根账也归到那间对话");
  assert.equal(by.get(k1.id)!.topRoom, G.id, "有血缘的照旧");
  assert.equal(buildDutyBoard([G, DM1], {}, env).columns.open.cards.find((c) => c.msg === k3.id)!.topRoom, undefined, "没给 dmAnchorOf = 不归");
}
console.log("chain-top ok");
