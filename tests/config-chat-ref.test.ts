// config 的 chatPolicy.<键>: 键认全 id / 聊天名 / 注入头的 #hash8 / 房名, 落盘一律是规范全 id (绝不把 #hash8 写进配置)。
// 探针 #6 暴露: 注入头只有 #hash8, 模型编全 id, config 回「认不出聊天」拒写。
import assert from "node:assert/strict";
import { ConfigSchema } from "../src/shared/config.js";
import { roomHash } from "../src/shared/room.js";
import { chatKeyKnownOf, chatKeyOfRef, makeRoomKeyResolver, pinChatKeys, unknownChatKeyWarning } from "../src/daemon/config-api.js";

const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, chats: { 老群: "chat:wrOLD" } });
const LABELS: Record<string, string> = {
  "chat:wrAAA": "探针群", "chat:wrBBB": "dev 群", "chat:wrCCC": "Dev 群",
  "chat:wrOLD": "老群房", "dm:u1|u2": "私聊 x", "adhoc:ab12": "临时",
  "feishu:thread:oc_topicgrp/om_root1": "话题甲",
};
const ids = Object.keys(LABELS);
const hashOf = (id: string) => roomHash(id);
/** visible = 调用者看得见的 room (成员); 缺省 = 人 / 终端 (全可见)。 */
const resolver = (visible: (id: string) => boolean = () => true, all: readonly string[] = ids) => makeRoomKeyResolver({
  ids: () => all, visible, labelOf: (id) => LABELS[id] ?? id,
});
const via = resolver();
const collide = (): [string, string] => {
  const seen = new Map<string, string>();
  for (let i = 0; ; i++) { const id = `chat:wrC${i}`; const h = hashOf(id); const o = seen.get(h); if (o) return [o, id]; seen.set(h, id); }
};
const set = (path: string, r = via, threads: (c: string) => boolean = () => false) =>
  pinChatKeys(cfg, { path, op: "set", value: "corpslord" } as never, threads, r) as { path: string; ok?: false; reason?: string };

// ── 三种写法落同一规范键 ──
const want = "chatPolicy.chat:wrAAA.steward";
for (const key of ["chat:wrAAA", `#${hashOf("chat:wrAAA")}`, hashOf("chat:wrAAA"), "探针群"]) {
  const r = set(`chatPolicy.${key}.steward`);
  assert.equal(r.path, want, `键 ${key} → 规范全 id`);
  assert.ok(!r.path.includes("#"), "#hash8 不得写进配置键");
}

// ── 未知 → 报错 (不猜) ──
// (形如 chat:wr… 的全 id 即使 room 里还没有也照旧放行 —— 群可能先绑后来消息; 见下「老写法照旧」)
for (const key of ["#deadbeef", "不存在的群", "wrTEST"]) {
  const r = set(`chatPolicy.${key}.steward`);
  assert.equal(r.ok, false, `${key} 认不出要拒写`);
  assert.match(r.reason ?? "", /认不出聊天.*#hash8/);
}

// ── 撞车 → 报错并列候选 ──
{
  const r = set("chatPolicy.dev 群.steward");   // dev 群 / Dev 群 折叠后同名
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /2 个 room/);
  for (const id of ["chat:wrBBB", "chat:wrCCC"]) assert.ok((r.reason ?? "").includes(id) && (r.reason ?? "").includes("#" + hashOf(id)), `候选里有 ${id} 与它的 #hash`);
  // hash 撞车: 8 位 hash 的生日碰撞 (约 7 万个 id) 现算一对真的, 不 mock
  const [c1, c2] = collide();
  const amb = set(`chatPolicy.#${hashOf(c1)}.steward`, resolver(() => true, [...ids, c1, c2]));
  assert.equal(amb.ok, false);
  assert.match(amb.reason ?? "", /歧义/);
  assert.ok((amb.reason ?? "").includes(c1) && (amb.reason ?? "").includes(c2), "可见的两个候选都列出");
}

// ── 单聊 / 临时 room 没有 chatPolicy ──
for (const id of ["dm:u1|u2", "adhoc:ab12"]) {
  const r = set(`chatPolicy.#${hashOf(id)}.steward`);
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /私 \/ 临 room/);
}

// ── 话题 room 经 #hash8 照样改写到频道表 (容器键) ──
{
  const th = "feishu:thread:oc_topicgrp/om_root1";
  // 子项名根本不存在 (approvalMode 之类): 说「没有子项」并列有哪些, 不提「房名带点」, 也不装作是话题 room 的限制
  for (const key of [`#${hashOf(th)}`, th, "话题甲"]) {
    const r = set(`chatPolicy.${key}.approvalMode`, via, (c) => c === "feishu:chat:oc_topicgrp");
    assert.equal(r.ok, false, key);
    assert.match(r.reason ?? "", /没有子项 `approvalMode`/);
    assert.match(r.reason ?? "", /stewardBudget .*steward/, "列出真有的子项");
    assert.doesNotMatch(r.reason ?? "", /房名里带|拆开|认不出聊天|只有 `\.steward`/, `${key}: 不得落到别的几句`);
  }
  assert.equal(set(`chatPolicy.#${hashOf(th)}.steward`, via, (c) => c === "feishu:chat:oc_topicgrp").path, "wrc.channel.steward.feishu:chat:oc_topicgrp");
}

// ── 不污染其他路径 / 老写法照旧 ──
assert.equal(set("approval.longPollSec").path, "approval.longPollSec", "非 chatPolicy 路径原样");
assert.equal(set("chatPolicy.chat:wrOTHER.steward").path, "chatPolicy.chat:wrOTHER.steward", "全 id 即使 room 里没有也照旧 (旧行为)");
assert.equal(set("chatPolicy.老群.steward").path, "chatPolicy.chat:wrOLD.steward", "聊天名表 (chats) 优先于房名, 行为不变");
assert.equal(set("chatPolicy.chat:wrAAA.steward", undefined as never).path, "chatPolicy.chat:wrAAA.steward", "不传解析器 = 旧行为");
assert.equal((pinChatKeys(cfg, { path: "chatPolicy.#abcdef01.steward", op: "set", value: "x" } as never) as { ok?: false }).ok, false, "不传解析器时 #hash8 仍拒 (老调用方不受影响)");
// 整个 chatPolicy 对象写: 键同样规范化
{
  const r = pinChatKeys(cfg, { path: "chatPolicy", op: "set", value: { [`#${hashOf("chat:wrAAA")}`]: { steward: "corpslord" } } } as never, () => false, via) as { value: Record<string, unknown> };
  assert.deepEqual(Object.keys(r.value), ["chat:wrAAA"]);
}

// ── 读 config 走同一解析 ──
assert.deepEqual(chatKeyOfRef(cfg, `#${hashOf("chat:wrAAA")}`, via), { key: "chat:wrAAA", room: true });
assert.deepEqual(chatKeyOfRef(cfg, "探针群", via), { key: "chat:wrAAA", room: true });
assert.deepEqual(chatKeyOfRef(cfg, "chat:wrAAA", via), { key: "chat:wrAAA", id: true });
assert.equal(chatKeyOfRef(cfg, "nobody", via), undefined);


// ══════════ 越权: 解析只认调用者看得见的 room ══════════
// 调用者 = 只在「探针群」(chat:wrAAA) 里的成员; 别人的群 (dev 群 / Dev 群 / 老群房 / 私聊 / 话题甲) 对它不存在。
{
  const mine = new Set(["chat:wrAAA"]);
  const sc = resolver((id) => mine.has(id));
  const NOT = /认不出聊天/;
  const refusals: string[] = [];
  // 非成员: #hash / 裸 hash / 房名 / 撞车名 / 私聊 hash / 话题 hash —— 一律同一句「认不出聊天」
  for (const key of [`#${hashOf("chat:wrBBB")}`, hashOf("chat:wrBBB"), "老群房", "dev 群", "Dev 群", `#${hashOf("dm:u1|u2")}`, `#${hashOf("feishu:thread:oc_topicgrp/om_root1")}`, "话题甲", "#deadbeef", "不存在的群"]) {
    const r = set(`chatPolicy.${key}.steward`, sc);
    assert.equal(r.ok, false, `非成员 ${key} 必须拒`);
    assert.match(r.reason ?? "", NOT, `${key} 回「认不出聊天」`);
    for (const id of ids.filter((x) => x !== "chat:wrAAA")) assert.ok(!(r.reason ?? "").includes(id), `${key} 的报错不得泄露全 id ${id}`);
    assert.ok(!(r.reason ?? "").includes("#" + hashOf("chat:wrBBB")) || key.includes(hashOf("chat:wrBBB")), "不得补出别的 room 的 hash");
    refusals.push((r.reason ?? "").replaceAll(key, "<k>"));
  }
  assert.equal(new Set(refusals).size, 1, "存在与不存在的拒绝文案逐字一致 (不泄露存在性)");
  // 成员: 自己的群照常命中 (hash / 房名)
  for (const key of ["#" + hashOf("chat:wrAAA"), "探针群"]) assert.equal(set(`chatPolicy.${key}.steward`, sc).path, "chatPolicy.chat:wrAAA.steward");
  // 撞车名: 只有一个在调用者的群里 → 命中它自己的那个 (不报撞车, 也不列另一个); 都不在 → 认不出
  const both = resolver((id) => id === "chat:wrBBB" || id === "chat:wrAAA");
  assert.equal(set("chatPolicy.dev 群.steward", both).path, "chatPolicy.chat:wrBBB.steward", "撞车名按可见性消歧");
  assert.match(set("chatPolicy.dev 群.steward", sc).reason ?? "", NOT);
  // 两个同名 room 调用者都在 → 撞车报错只列自己所在的 room
  const two = resolver((id) => id === "chat:wrBBB" || id === "chat:wrCCC");
  const amb = set("chatPolicy.dev 群.steward", two);
  assert.match(amb.reason ?? "", /2 个 room/);
  assert.ok(!(amb.reason ?? "").includes("chat:wrAAA"));
  // hash 撞车: 两个同 hash room 只有一个可见 → 命中可见那个, 报错 / 候选里没有不可见的
  const [c1, c2] = collide();
  const only1 = resolver((id) => id === c1, [...ids, c1, c2]);
  assert.deepEqual(chatKeyOfRef(cfg, `#${hashOf(c1)}`, only1), { key: c1, room: true });
  const c2only = set(`chatPolicy.#${hashOf(c1)}.steward`, resolver((id) => id === "chat:wrAAA", [...ids, c1, c2]));
  assert.match(c2only.reason ?? "", NOT);
  assert.ok(!(c2only.reason ?? "").includes(c1) && !(c2only.reason ?? "").includes(c2));
  // 人 / 终端 (visible 恒真) 全命中; 报了身份却解不出 (visible 恒假) 全拒
  assert.equal(set(`chatPolicy.#${hashOf("chat:wrBBB")}.steward`).path, "chatPolicy.chat:wrBBB.steward");
  assert.match(set(`chatPolicy.#${hashOf("chat:wrAAA")}.steward`, resolver(() => false)).reason ?? "", NOT);
  // 整段对象写同样过滤
  const obj = pinChatKeys(cfg, { path: "chatPolicy", op: "set", value: { [`#${hashOf("chat:wrBBB")}`]: { steward: "x" } } } as never, () => false, sc) as { ok?: false; reason?: string };
  assert.equal(obj.ok, false);
  assert.match(obj.reason ?? "", NOT);
  // 读 config 同一过滤
  assert.equal(chatKeyOfRef(cfg, `#${hashOf("chat:wrBBB")}`, sc), undefined);
  assert.equal(chatKeyOfRef(cfg, "dev 群", sc), undefined);
  assert.deepEqual(chatKeyOfRef(cfg, "探针群", sc), { key: "chat:wrAAA", room: true });
}

// ══════════ 幻觉 id 软提示 ══════════
{
  const known = chatKeyKnownOf(cfg, { roomExists: (k) => ["chat:wrAAA", "chat:wrBBB"].includes(k), hasThreads: (c) => c === "feishu:chat:oc_topicgrp" });
  const warn = (path: string, value?: unknown, op = "set", r = via) => unknownChatKeyWarning(cfg, { path, op, value } as never, known, r);
  const w = warn("chatPolicy.chat:wrTYPO.steward", "x");
  assert.match(w ?? "", /该 room 尚不存在, 请确认没打错/);
  assert.ok(w!.includes("chat:wrTYPO"));
  assert.equal(warn("chatPolicy.chat:wrAAA.steward", "x"), undefined, "已有 room 不提示");
  assert.equal(warn(`chatPolicy.#${hashOf("chat:wrAAA")}.steward`, "x"), undefined, "#hash8 解析的不提示");
  assert.equal(warn("chatPolicy.探针群.steward", "x"), undefined, "房名解析的不提示");
  assert.equal(warn("chatPolicy.老群.steward", "x"), undefined, "chats 别名不提示");
  assert.equal(warn("chatPolicy.feishu:thread:oc_topicgrp/om_new.steward", "x"), undefined, "容器在的话题键不提示");
  assert.match(warn("chatPolicy.feishu:thread:oc_gone/om_new.steward", "x") ?? "", /尚不存在/, "容器不在的话题键提示");
  assert.equal(warn("chatPolicy.chat:wrTYPO.steward", undefined, "unset"), undefined, "unset 不提示");
  assert.equal(warn("approval.longPollSec", 5), undefined, "非 chatPolicy 不提示");
  const many = warn("chatPolicy", { "chat:wrT1": { steward: "x" }, "chat:wrT2": { steward: "x" }, "chat:wrAAA": { steward: "x" } });
  assert.equal((many ?? "").match(/该 room 尚不存在/g)?.length, 1, "多个未知键合并成一条");
  assert.ok(many!.includes("chat:wrT1") && many!.includes("chat:wrT2") && !many!.includes("chat:wrAAA"));
  // 软提示不改放行: pinChatKeys 仍照写
  assert.equal(set("chatPolicy.chat:wrTYPO.steward").path, "chatPolicy.chat:wrTYPO.steward");
  // 读 config 不经这条 (只有写路径调 unknownChatKeyWarning): 纯函数对读请求无输出
  assert.equal(warn("chatPolicy.chat:wrTYPO.steward"), w, "同一入参稳定");
}

// ══════════ 小点 ══════════
{
  // (a) 房名含点: 路径被 `.` 拆开 → 拒并指向 #hash8, 不写垃圾键
  LABELS["chat:wrDOT"] = "v1.2 群"; LABELS["chat:wrV1"] = "v1";
  const idsDot = [...ids, "chat:wrDOT", "chat:wrV1"];
  const rd = resolver(() => true, idsDot);
  const d1 = set("chatPolicy.v1.2 群.steward", rd);
  assert.equal(d1.ok, false);
  assert.match(d1.reason ?? "", /房名里带「\.」/);
  assert.ok((d1.reason ?? "").includes("#" + hashOf("chat:wrDOT")), "报错指给 #hash8");
  assert.ok(!/chatPolicy\.chat:wrV1\./.test(d1.path ?? ""), "没有拼出垃圾键");
  const d2 = set("chatPolicy.v1.2 群.steward", resolver((id) => id !== "chat:wrDOT", idsDot));   // 含点的 room 不可见: 只剩「v1」
  assert.equal(d2.ok, false, "前半恰好是别的房名也不能写出垃圾键");
  assert.match(d2.reason ?? "", /没有子项/);
  assert.equal(set(`chatPolicy.#${hashOf("chat:wrDOT")}.steward`, rd).path, "chatPolicy.chat:wrDOT.steward", "改写 #hash8 就行");
  assert.equal(set("chatPolicy.v1.stewardBudget", rd).path, "chatPolicy.chat:wrV1.stewardBudget", "合法子项照常");
  // 整段对象写的键本来就不被拆
  const o = pinChatKeys(cfg, { path: "chatPolicy", op: "set", value: { "v1.2 群": { steward: "x" } } } as never, () => false, rd) as { value: Record<string, unknown> };
  assert.deepEqual(Object.keys(o.value), ["chat:wrDOT"]);

  // (b) 与 chats 别名同形的 8 位 hex 不盖过真 hash
  const h = hashOf("chat:wrAAA");
  const cfgAlias = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, chats: { [h]: "chat:wrOLD" } });
  const clash = pinChatKeys(cfgAlias, { path: `chatPolicy.${h}.steward`, op: "set", value: "x" } as never, () => false, via) as { ok?: false; reason?: string };
  assert.equal(clash.ok, false);
  assert.match(clash.reason ?? "", /有歧义/);
  assert.ok((clash.reason ?? "").includes("chat:wrAAA") && (clash.reason ?? "").includes("chat:wrOLD"));
  // 不可见的真 hash 不触发歧义 (别名照旧; 也不泄露)
  const alias = pinChatKeys(cfgAlias, { path: `chatPolicy.${h}.steward`, op: "set", value: "x" } as never, () => false, resolver((id) => id !== "chat:wrAAA")) as { path: string };
  assert.equal(alias.path, "chatPolicy.chat:wrOLD.steward");
  // 别名与真 hash 指向同一个群 = 不算冲突
  const same = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, chats: { [h]: "chat:wrAAA" } });
  assert.equal((pinChatKeys(same, { path: `chatPolicy.${h}.steward`, op: "set", value: "x" } as never, () => false, via) as { path: string }).path, "chatPolicy.chat:wrAAA.steward");

  // (c) 大写 hash 统一认 (落盘仍是小写规范全 id)
  for (const key of [`#${hashOf("chat:wrAAA").toUpperCase()}`, hashOf("chat:wrAAA").toUpperCase()]) assert.equal(set(`chatPolicy.${key}.steward`).path, "chatPolicy.chat:wrAAA.steward", `大写 ${key}`);

  // (d) 话题 room 的 #hash8 + 非 steward 子项: 说清只有 steward 能落频道表, 不再误报「认不出聊天」
  const th = "feishu:thread:oc_topicgrp/om_root1";
  for (const sub of ["stewardBudget", "principalTier"]) {
    const r = set(`chatPolicy.#${hashOf(th)}.${sub}`, via, (c) => c === "feishu:chat:oc_topicgrp");
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.reason ?? "", /认不出聊天/);
    assert.match(r.reason ?? "", /只有 `\.steward` 能写/);
    assert.match(r.reason ?? "", /容器键 `feishu:chat:oc_topicgrp`/);
    assert.ok((r.reason ?? "").includes(sub));
  }
  assert.equal(set(`chatPolicy.#${hashOf(th)}.steward`, via, (c) => c === "feishu:chat:oc_topicgrp").path, "wrc.channel.steward.feishu:chat:oc_topicgrp", "steward 仍落频道表");
  // 三种情形各是各的话: 房名真带点 / 子项不存在 / 子项存在但话题只认 steward
  const kinds = [
    set("chatPolicy.v1.2 群.steward", rd).reason,
    set(`chatPolicy.#${hashOf(th)}.approvalMode`).reason,
    set(`chatPolicy.#${hashOf(th)}.stewardBudget`, via, (c) => c === "feishu:chat:oc_topicgrp").reason,
  ];
  assert.match(kinds[0] ?? "", /房名里带「\.」/);
  assert.match(kinds[1] ?? "", /没有子项/);
  assert.match(kinds[2] ?? "", /只有 `\.steward`/);
  assert.equal(new Set(kinds).size, 3);
}

console.log("config-chat-ref: ok");
