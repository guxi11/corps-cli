// 显示名层: me 分身显示成 me-<昵称>, 没昵称退 me-用户<前 4 位>, 永不露 ou_ / feishu-ou; 同一个人的几种 id 写法认回同一个人。
import assert from "node:assert/strict";
import { humanAliasNames, humanShort, meDisplayMap, nickOf, sameHuman, withDisplayNames } from "../src/shared/display-names.js";
import { meUser } from "../src/shared/user-id.js";
import { roomBubble, stripSelfName } from "../src/daemon/message-format.js";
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
assert.equal(dm.get(recs[1]!.target), "me-z-5062", "同一个人的旧写法记录: 现行 (~ 编码) 的占干净名 me-z, 旧的才加后缀");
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
  const f: any = { nameAliases: { "me-feishu-ou_5062c052522f336e7b3": "me-z", "me-feishu-ou_5062c052522f336e7b3-2": "me-z-5062" } };
  const sc = aliasScrub(f);
  assert.equal(sc({ text: "[corps] ⏰ @z 第 1 次提醒 · .me-feishu-ou_5062c052522f336e7b3 在等你; .me-feishu-ou_5062c052522f336e7b3-2 也在" }).text, "[corps] ⏰ @z 第 1 次提醒 · .me-z 在等你; .me-z-5062 也在");
  assert.equal(aliasScrub({} as any)({ text: "x" }).text, "x");
}

// ── 人面显示名是合法名字 token, 回复头能反解回 target (去重 / 引用路由都靠这条) ──
import { bindTagLinker, parseTagHeader, resolveTagTarget, tagHead, shownName, displayName, linkTags } from "../src/shared/session-label.js";
const U = (id: string, nick: string) => ({ target: "user:" + meUser(id) + "#me", name: "me-" + id.replace(/\W/g, "-"), kind: "me", id, nick });
const odd = [
  U("feishu:ou_aaaa0000bbbb1111cccc2222dddd3333", "张 三·Zhang"),                 // 空格 + 间隔号
  U("feishu:ou_bbbb0000bbbb1111cccc2222dddd3333", "😀!!"),                          // 清完为空
  U("feishu:ou_cccc0000bbbb1111cccc2222dddd3333", "abcdefghij_abcdefghij_abcdefghij"),   // 表可手写超 24 字, me- 后超 32
  U("feishu:ou_dddd0000bbbb1111cccc2222dddd3333", "张 三·Zhang"),                 // 与第一位同昵称
];
const oddTable = Object.fromEntries(odd.map((r) => [r.id, r.nick]));
const om = meDisplayMap(odd, oddTable);
const TOKEN = /^[\p{L}\p{N}_-]{1,32}$/u;
assert.ok([...om.values()].every((n) => TOKEN.test(n)), "显示名全是名字 token 且 ≤ 32: " + [...om.values()].join(" | "));
assert.equal(om.get(odd[0]!.target), "me-张-三-Zhang", "空格 / 间隔号折成 -");
assert.equal(om.get(odd[1]!.target), "me-用户bbbb", "清完为空退 me-用户<前 4 位>");
assert.equal(Array.from(om.get(odd[2]!.target)!).length, 32, "超长截到 32");
assert.equal(om.get(odd[3]!.target), "me-张-三-Zhang-dddd", "同名加 id 前 4 位");
assert.equal(new Set(om.values()).size, odd.length, "互不重名");
// 不与非 me 成员的注册名撞
assert.equal(meDisplayMap([{ target: "chat:wr1", name: "me-z", kind: "steward" }, recs[0]!], table).get(recs[0]!.target), "me-z-5062");

// 头 → 反解 → 回到 target: 模拟 daemon 的 linker (注册名优先, 认不出按显示名)
{
  const all = [...recs, ...odd];
  const tb = { ...table, ...oddTable };
  const shownMap = meDisplayMap(all, tb);
  const byReal = new Map(all.map((r) => [r.name.toLowerCase(), r.target] as const));
  bindTagLinker({
    urlOf: () => undefined,
    resolve: (n) => byReal.get(n.replace(/^\./, "").toLowerCase()) ?? [...shownMap].find(([, v]) => v.toLowerCase() === n.replace(/^\./, "").toLowerCase())?.[0],
    nameOf: (t) => all.find((r) => r.target === t)?.name ?? "",
    shownOf: (t) => shownMap.get(t),
  });
  for (const r of all.filter((x) => x.kind === "me")) {
    const head = tagHead(r.target);
    assert.equal(shownName(r.target), shownMap.get(r.target));
    assert.equal(displayName(r.target), r.name, "系统面仍是注册名");
    const parsed = parseTagHeader(head + "：正文");
    assert.equal(parsed.tag, shownMap.get(r.target), "头里写的是显示名, 能解析出来: " + head);
    assert.equal(resolveTagTarget(parsed.tag!, "chat:wr1"), r.target, "显示名反解回同一个 target (去重 / 引用路由)");
    assert.equal(resolveTagTarget(r.name, "chat:wr1"), r.target, "旧头 (注册名) 仍反解得到");
  }
  assert.equal(tagHead("chat:wr1"), tagHead("chat:wr1"), "非 me 成员不受影响");
  assert.ok(tagHead("chat:wr1").endsWith("corps-1"));
  assert.match(linkTags(recs[0]!.target, "找 .me-z 看看"), /me-z/, "正文里的显示名提及也认得");
}


// 单个 z 的 me (没有旧写法重复记录): 头就是 me-z, 不带 id 后缀; 旧记录排在前面也不抢干净名
{
  const only = meDisplayMap([recs[0]!], table);
  assert.equal(only.get(recs[0]!.target), "me-z");
  const legacyFirst = meDisplayMap([recs[1]!, recs[0]!], table);
  assert.equal(legacyFirst.get(recs[0]!.target), "me-z", "现行记录占干净名, 与记录顺序无关");
  assert.equal(legacyFirst.get(recs[1]!.target), "me-z-5062");
  // 不同的人同昵称: 先来的干净, 后来者加后缀
  const two = meDisplayMap([{ target: "user:" + meUser("feishu:ou_1111aaaa") + "#me", name: "a", kind: "me" }, { target: "user:" + meUser("feishu:ou_2222bbbb") + "#me", name: "b", kind: "me" }], { "feishu:ou_1111aaaa": "z", "feishu:ou_2222bbbb": "z" });
  assert.deepEqual([...two.values()], ["me-z", "me-z-2222"]);
}

// 正文开头自署的名字 (头已写了是谁) 在出站时剥掉; 别人的名字 / 句中名字 / 剥空了的不动
{
  const own = ["me-feishu-ou_5062c052522f336e7b3", "me-z"];
  assert.equal(stripSelfName(own, "me-z: 已交给 .SamDavis0"), "已交给 .SamDavis0");
  assert.equal(stripSelfName(own, ".me-z： 已交给"), "已交给");
  assert.equal(stripSelfName(own, "🫡 me-z：已交给"), "已交给");
  assert.equal(stripSelfName(own, "me-feishu-ou_5062c052522f336e7b3: 好"), "好");
  assert.equal(stripSelfName(own, "corps-1: 已交给"), "corps-1: 已交给", "别人的名字不动");
  assert.equal(stripSelfName(own, "已交给 me-z: x"), "已交给 me-z: x", "句中不动");
  assert.equal(stripSelfName(own, "me-z-5062: 好"), "me-z-5062: 好", "名字只是前缀不算");
  assert.equal(stripSelfName(own, "me-z:"), "me-z:", "剥空了就不剥");
  assert.equal(stripSelfName([], "x: y"), "x: y");
}
// roomBubble: 头 + 剥过名字的正文, 不重复
{
  const t = recs[0]!.target;
  bindTagLinker({ urlOf: () => undefined, resolve: () => undefined, nameOf: (x) => (x === t ? recs[0]!.name : ""), shownOf: (x) => (x === t ? "me-z" : undefined) });
  const b = roomBubble(t, "me-z: 已交给 .SamDavis0");
  assert.equal((b.match(/me-z/g) ?? []).length, 1, "名字只出现在头里: " + b);
  assert.ok(b.includes("已交给 .SamDavis0"));
}

console.log("display-names.test: ok");
