// .me 的「发生地」读侧: 只有 me-room 里的人话行把账本行的 src 带进 RoomMsg (+ 只含种类、不含名字的 srcClass);
// 别的 room / 别的作者一概不带 —— 账本格式不变, 看不到那个 room 的人也拿不到它的名字。
import assert from "node:assert/strict";
import { roomHistory } from "../src/shared/room-view.js";
import type { RenderNames } from "../src/shared/room.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1));
const U = H("U1");
const NAMES: RenderNames = { nameOf: (w) => (w.kind === "human" ? "张三" : "alice"), roomLabel: (r) => "名字-" + r };

const ME = room("me:U1", [A, U]);
say(ME, { author: U, kind: "say", text: "在帖里说的", origin: "inbound", src: "topic:T9/c56e49" } as never);
say(ME, { author: U, kind: "say", text: "在群里说的", origin: "inbound", src: "chat:wrG" } as never);
say(ME, { author: U, kind: "say", text: "老行没有发生地", origin: "inbound" });
say(ME, { author: A, kind: "say", text: "好", origin: "tool", src: "chat:wrG" } as never);
const h = roomHistory(ME, {}, NAMES).msgs;

assert.deepEqual([h[0]!.src, h[0]!.srcClass], ["topic:T9/c56e49", { kind: "thread", kindShort: "帖子" }], "帖子发生地: id + 种类");
assert.deepEqual([h[1]!.src, h[1]!.srcClass], ["chat:wrG", { kind: "group", kindShort: "群" }], "群发生地");
assert.equal(h[2]!.src, undefined, "老行没有 src: 不带");
assert.equal(h[3]!.src, undefined, "wizard 的行不带发生地");
assert.ok(!JSON.stringify(h).includes("名字-"), "只给种类, 不下发 room 名");

const G = room("chat:wrG", [A, U]);
say(G, { author: U, kind: "say", text: "普通群里的人话", origin: "inbound", src: "chat:wrOther" } as never);
assert.equal(roomHistory(G, {}, NAMES).msgs[0]!.src, undefined, "非 me-room 不带 (副源 src 不在此列)");
console.log("me-origin: ok");
