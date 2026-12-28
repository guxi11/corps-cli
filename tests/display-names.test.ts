// 显示名层: me 分身显示成 me-<昵称>, 没昵称退 me-用户<前 4 位>, 永不露 ou_ / feishu-ou; 同一个人的几种 id 写法认回同一个人。
import assert from "node:assert/strict";
import { humanAliasNames, humanShort, meDisplayMap, nickOf, sameHuman, withDisplayNames } from "../src/shared/display-names.js";
import { meUser } from "../src/shared/user-id.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import { memberLabel } from "../src/shared/room-label.js";
import { aliasScrub } from "../src/shared/chat-http.js";

const REAL = "feishu:ou_5062c052522f336e7b30bf1149610689";
const LEGACY = "feishu-ou_5062c052522f336e7b30bf";   // 旧版 normalizeTag 截 32 的写法
const table = { [REAL]: "z" };

// 同一个人的三种写法
assert.ok(sameHuman(REAL, LEGACY) && sameHuman(LEGACY, REAL) && sameHuman(REAL, meUser(REAL)));
assert.ok(!sameHuman(REAL, "feishu:ou_aaaa0000bbbb1111cccc2222dddd3333"));
assert.equal(nickOf(table, REAL), "z"); assert.equal(nickOf(table, LEGACY), "z", "旧写法认回昵称"); assert.equal(nickOf(table, "human:" + REAL), "z");
assert.equal(nickOf(table, "feishu:ou_other"), "");

// 没昵称的写法
assert.equal(humanShort(REAL), "用户5062"); assert.equal(humanShort(LEGACY), "用户5062"); assert.equal(humanShort("zhangsan"), "zhangsan");

// me 分身: 新编码的 target / 旧版有损 target 都显示 me-z; 其他成员不动
const recs = [
  { target: "user:" + meUser(REAL) + "#me", name: "me-feishu-ou_5062c052522f336e7b3", kind: "me" },
  { target: "user:" + LEGACY + "#me", name: "me-feishu-ou_5062c052522f336e7b3-2", kind: "me" },
  { target: "user:zhangsan#me", name: "me-zhangsan", kind: "me" },
  { target: "chat:wr1", name: "corps-1", kind: "steward" },
];
const dm = meDisplayMap(recs, table);
assert.equal(dm.get(recs[0]!.target), "me-z");
assert.match(dm.get(recs[1]!.target)!, /^me-z·/, "同昵称的另一个 me 加后缀区分, 不重名");
assert.equal(dm.get(recs[2]!.target), "me-zhangsan");
assert.equal(dm.has("chat:wr1"), false);
const shown = withDisplayNames(recs, {});
assert.equal(shown[0]!.name, "me-用户5062", "没有昵称: me-用户<前 4 位>");
assert.ok(shown.every((r) => !/ou_|feishu-ou/.test(r.name)), "任何显示名里都不露原始开放 id");
assert.equal(recs[0]!.name, "me-feishu-ou_5062c052522f336e7b3", "原记录不变 (注册名 / 寻址不动)");

// humanNames 别名: 旧写法的人 id 也能查到昵称
const al = humanAliasNames(table);
assert.equal(al["human:" + LEGACY], "z"); assert.equal(al["human:" + meUser(REAL)], "z"); assert.equal(al["human:" + REAL], undefined, "真 id 本身不重复");

// 标题: 同名只算一位
assert.equal(memberLabel(["me-z", "z", "z"]), "me-z ↔ z");

// buildRoomFacts: 他说过话的真 id 与 join 进来的旧写法是同一个人 → 不补第二个参与者
const ME = { kind: "wizard" as const, id: "we5db6e37e067" };
const state: any = {
  id: "me:" + LEGACY, bindings: new Map(), notice: "", msgs: [{ id: "a.1", seq: 1, at: 1, room: "me:x", author: { kind: "human", id: REAL }, kind: "say", text: "hi", speak: "human", ord: 0, origin: "inbound", wake: [] }],
  members: new Map([[`wizard:${ME.id}`, { who: ME, ord: 1, via: "founder", since: 1, seen: 0 }], [`human:${LEGACY}`, { who: { kind: "human", id: LEGACY }, ord: 2, via: "invite", since: 1, seen: 0 }]]),
  duties: new Map(), hosts: [], seq: 1, kind: "dm", createdAt: 1,
};
{
  const f = buildRoomFacts([state], { nameOf: (w: any) => w.kind === "human" ? "z" : "me-z", roomLabel: (r: string) => r }, undefined, []);
  assert.equal(f[0]!.members.length, 2, "旧写法的人成员 + 真 id 说话人 = 同一个人, 只算一位: " + JSON.stringify(f[0]!.members.map((m: any) => m.who.id)));
}
// 系统行正文里的注册名读侧换成显示名 (长的先换: 带 -2 后缀的不被前缀截胡); 没有别名表 = 原样
{
  const f: any = { nameAliases: { "me-feishu-ou_5062c052522f336e7b3": "me-z", "me-feishu-ou_5062c052522f336e7b3-2": "me-z·5062" } };
  const sc = aliasScrub(f);
  assert.equal(sc({ text: "[corps] ⏰ @z 第 1 次提醒 · .me-feishu-ou_5062c052522f336e7b3 在等你; .me-feishu-ou_5062c052522f336e7b3-2 也在" }).text, "[corps] ⏰ @z 第 1 次提醒 · .me-z 在等你; .me-z·5062 也在");
  assert.equal(aliasScrub({} as any)({ text: "x" }).text, "x");
}
console.log("display-names.test: ok");
