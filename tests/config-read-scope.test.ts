// config 读 / 写口按调用者可见范围裁剪 (cfg-id 遗留: 整表读仍列他人群 id; 全 id 写入不查成员)。
// 可见 = 调用者是该群 (或话题容器下任一话题 room) 的成员; 无身份终端 / 人不裁; 带身份却解不出 = 一个也看不见。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "cfg-read-scope-"));
process.env.CORPS_HOME = tmp;
const { ConfigSchema } = await import("../src/shared/config.js");
const api = await import("../src/daemon/config-api.js");
const { chatBaseOf } = await import("../src/daemon/chat-name.js");
const { configGet, scopeConfig, scopePlan, planSet, pinChatKeys, chatKeyOfRef, HIDDEN_CHAT } = api;

const RAW = {
  bot: { botId: "b", secret: "s" },
  defaultChat: "chat:wrBBB",
  chats: { 甲群: "chat:wrAAA", 乙群: "chat:wrBBB" },
  chatPolicy: {
    corps: { stewardBudget: 4 },
    "chat:wrAAA": { steward: "lordA" },
    "chat:wrBBB": { steward: "lordB" },
    "user:zz_dm9": { steward: "dmlord" },
    "feishu:chat:oc_topicgrp": { stewardBudget: 3 },
    "feishu:chat:oc_other": { stewardBudget: 7 },
  },
  wrc: {
    allowFrom: ["chat:wrAAA", "user:zs", "chat:wrBBB"],
    mirror: { pushChat: "chat:wrBBB" },
    channel: { steward: { "feishu:chat:oc_topicgrp": "lordF", "feishu:chat:oc_other": "lordO", TOPIC_B: "lordTB" }, name: { TOPIC_B: "乙频道" } },
  },
  approval: { approvers: ["user:zs", "chat:wrBBB"] },
  weixin: { fallbackChat: "chat:wrBBB" },
  me: { proxyRooms: ["*", "chat:wrAAA", "chat:wrBBB"] },
  external: { principals: [{ name: "ext1", reception: "r", owner: "chat:wrBBB" }] },
};
const cfg = ConfigSchema.parse(RAW);
const SRC = join(tmp, "config.jsonc");
writeFileSync(SRC, JSON.stringify(RAW, null, 2));

// 调用者 = 只在 chat:wrAAA 和飞书话题群 oc_topicgrp 里 (话题容器靠话题 room 成员关系)
const mine = new Set(["chat:wrAAA", "feishu:chat:oc_topicgrp"]);
const sees = (k: string) => mine.has(k);
const none = () => false;
const SECRETS = ["wrBBB", "lordB", "dmlord", "zz_dm9", "oc_other", "lordO", "TOPIC_B", "lordTB", "乙群", "乙频道"];
const leaks = (text: string, typed = ""): string[] => SECRETS.filter((s) => (typed ? text.replaceAll(typed, "") : text).includes(s));
const read = (c: typeof cfg, path: string) => { const r = configGet(c, SRC, path); return r.ok ? r.text : r.reason; };

// ══════════ 读: 整表 / 按路径 / 频道表 / 单值 ══════════
const PATHS = ["", "chatPolicy", "chats", "defaultChat", "wrc", "wrc.allowFrom", "wrc.mirror.pushChat", "wrc.channel.steward", "wrc.channel.name",
  "approval.approvers", "weixin.fallbackChat", "external.principals", "me.proxyRooms",
  "chatPolicy.chat:wrBBB", "chatPolicy.chat:wrBBB.steward", "chatPolicy.user:zz_dm9", "chats.乙群", "wrc.channel.steward.TOPIC_B", "wrc.channel.steward.feishu:chat:oc_other"];
const raw = Object.fromEntries(PATHS.map((p) => [p, read(cfg, p)]));
// 基线: 不裁剪 (人 / 终端) 时这些确实带出别人的群 —— 否则下面的断言是空转
assert.ok(leaks(raw["chatPolicy"]!).length >= 3, "基线: 未裁剪的整表读带出他人群");
assert.ok(raw["defaultChat"]!.includes("wrBBB") && raw["wrc.channel.steward"]!.includes("lordO"));

for (const [name, s] of [["成员 (只在甲群 + 话题群)", sees], ["解不出身份", none]] as const) {
  const v = scopeConfig(cfg, s);
  for (const p of PATHS) assert.deepEqual(leaks(read(v, p), p), [], `${name}: 读 ${p || "<root>"} 不得带出他人群信息`);
}
{
  const v = scopeConfig(cfg, sees);
  // 成员: 自己的群、话题容器、非群键 (corps) 照常; 别人的整行消失, 项数跟着减
  const t = read(v, "chatPolicy");
  for (const k of ["chat:wrAAA", "lordA", "feishu:chat:oc_topicgrp", "corps"]) assert.ok(t.includes(k), `成员读得到 ${k}`);
  assert.equal(Object.keys(v.chatPolicy).length, 3);
  assert.deepEqual(Object.keys(v.chats), ["甲群"], "chats 只剩指向他在的群的别名");
  assert.deepEqual(Object.keys(v.wrc.channel.steward), ["feishu:chat:oc_topicgrp"]);
  assert.deepEqual(v.wrc.channel.name, {}, "过滤后空表照常返回 (不报错)");
  assert.deepEqual(v.wrc.allowFrom, ["chat:wrAAA", "user:zs"], "准入名单只裁群项, 人 (user:zs) 保留");
  assert.deepEqual(v.approval.approvers, ["user:zs"]);
  assert.deepEqual(v.me.proxyRooms, ["*", "chat:wrAAA"]);
  assert.equal(v.defaultChat, HIDDEN_CHAT, "单值不是空串 (空串会被读成没写)");
  assert.equal(v.wrc.mirror.pushChat, HIDDEN_CHAT);
  assert.equal(v.weixin.fallbackChat, HIDDEN_CHAT);
  assert.equal(v.external.principals[0]!.owner, HIDDEN_CHAT);
  assert.equal(read(v, "chatPolicy.chat:wrBBB.steward").includes("lordB"), false, "按路径点名别人的群 = 读到的跟不存在一样");
  assert.equal(read(v, "chatPolicy.chat:wrBBB"), read(scopeConfig(cfg, none), "chatPolicy.chat:wrBBB"), "存在的他群与全看不见的读法逐字相同");
  // 自己的 defaultChat 仍明文
  assert.equal(scopeConfig(ConfigSchema.parse({ ...RAW, defaultChat: "chat:wrAAA" }), sees).defaultChat, "chat:wrAAA");
  // 别名解析走裁剪视图: 指向别的群的别名 = 不认, 不把全 id 解出来
  assert.equal(chatKeyOfRef(v, "乙群"), undefined);
  assert.deepEqual(chatKeyOfRef(v, "甲群"), { key: "甲群" });
  assert.equal(chatBaseOf(v, "甲群"), "chat:wrAAA");
  assert.equal(chatBaseOf(v, "乙群"), "", "指向别的群的别名解析不出全 id");
  // 不改入参
  assert.ok("chat:wrBBB" in cfg.chatPolicy && cfg.defaultChat === "chat:wrBBB");
  // 解不出身份: 群项都没了, 非群键 / "*" 还在
  const n = scopeConfig(cfg, none);
  assert.deepEqual(Object.keys(n.chatPolicy), ["corps"]);
  assert.deepEqual(n.me.proxyRooms, ["*"]);
}

// ══════════ 写: 全 id 写入查成员 ══════════
const ROOMS_EXIST = new Set(["chat:wrAAA", "chat:wrBBB", "user:zz_dm9", "feishu:thread:oc_topicgrp/om1", "feishu:thread:oc_other/om2"]);
const known = (k: string) => ROOMS_EXIST.has(k) || Object.values(cfg.chats).includes(k) || k in cfg.chatPolicy || k in cfg.wrc.channel.steward || k in cfg.wrc.channel.name
  || [...ROOMS_EXIST].some((r) => r.startsWith(`feishu:thread:${k.replace(/^feishu:chat:/, "")}/`));
const guard = { sees: (k: string) => sees(k) || k === "feishu:thread:oc_topicgrp/om1", known, full: cfg };
const view = scopeConfig(cfg, guard.sees);
const pin = (path: string, value: unknown = "x", op = "set", g: typeof guard | null = guard, c = view) =>
  pinChatKeys(c, { path, op, value } as never, (container) => [...ROOMS_EXIST].some((r) => r.startsWith(`feishu:thread:${container.replace(/^feishu:chat:/, "")}/`)), undefined, g ?? undefined) as { path: string; value?: unknown; ok?: false; reason?: string };
const NOT = /认不出聊天/;

assert.equal(pin("chatPolicy.chat:wrAAA.steward").path, "chatPolicy.chat:wrAAA.steward", "存在 + 成员 → 放");
assert.equal(pin("chatPolicy.chat:wrNEW.steward").path, "chatPolicy.chat:wrNEW.steward", "不存在 → 放 (群先绑后有消息)");
const deny = pin("chatPolicy.chat:wrBBB.steward");
assert.equal(deny.ok, false, "存在 + 非成员 → 拒");
assert.match(deny.reason ?? "", NOT);
assert.equal(deny.reason, pin("chatPolicy.chat:wrZZZ.steward", "x", "set", { ...guard, known: () => true, sees: () => false }).reason?.replace("wrZZZ", "wrBBB"), "文案与别的拒绝同一句, 不泄露存在性");
assert.ok(!(deny.reason ?? "").includes("lordB"), "拒绝文案不带领主名");
assert.equal(pin("chatPolicy.chat:wrBBB.steward", undefined, "unset").ok, false, "unset 别人的群同样拒 (不走「盘上存在原样 unset」的捷径)");
assert.equal(pin("chatPolicy.user:zz_dm9.steward").ok, false, "别人的单聊键同拒");
// 别名 / 话题
assert.equal(pin("chatPolicy.乙群.steward").ok, false, "指向别人群的别名在裁剪视图里不认 → 拒");
assert.equal(pin("chatPolicy.甲群.steward").path, "chatPolicy.chat:wrAAA.steward");
assert.equal(pin("chatPolicy.feishu:thread:oc_topicgrp/om1.steward").path, "wrc.channel.steward.feishu:chat:oc_topicgrp", "话题成员 → 落容器键");
assert.equal(pin("chatPolicy.feishu:thread:oc_other/om2.steward").ok, false, "别的话题群 → 拒");
assert.equal(pin("chatPolicy.feishu:chat:oc_other.steward").ok, false, "别的话题容器键 → 拒");
assert.equal(pin("chatPolicy.feishu:chat:oc_topicgrp.steward").path, "wrc.channel.steward.feishu:chat:oc_topicgrp", "自己的容器键 → 放");
// 人 / 无身份终端: 不传 guard, 旧行为一字不变
assert.equal(pin("chatPolicy.chat:wrBBB.steward", "x", "set", null, cfg).path, "chatPolicy.chat:wrBBB.steward", "人 / 终端不受限");
assert.equal(pin("chatPolicy.chat:wrBBB.steward", undefined, "unset", null, cfg).path, "chatPolicy.chat:wrBBB.steward");
// 解不出身份 (sees 恒假): 已存在一律拒, 不存在的仍放
const lost = { sees: none, known, full: cfg };
assert.equal(pin("chatPolicy.chat:wrAAA.steward", "x", "set", lost, scopeConfig(cfg, none)).ok, false);
assert.equal(pin("chatPolicy.chat:wrNEW.steward", "x", "set", lost, scopeConfig(cfg, none)).path, "chatPolicy.chat:wrNEW.steward");

// 整段对象写: 有他人条目时整表写会覆盖 → 拒并让逐键写; 没有他人条目 (或带上了) 的整表写照常, 其中存在非成员的键同拒
{
  const r = pin("chatPolicy", { "chat:wrAAA": { steward: "x" } });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /逐键写/);
  assert.ok(!(r.reason ?? "").includes("wrBBB") && !(r.reason ?? "").includes("lordB"), "整表拒绝不点名别人的群");
  assert.equal(pin("chatPolicy", undefined, "unset").ok, false, "整表 unset 同拒");
  const solo = ConfigSchema.parse({ bot: RAW.bot, chatPolicy: { corps: { stewardBudget: 4 }, "chat:wrAAA": { steward: "lordA" } } });
  const sv = scopeConfig(solo, guard.sees);
  const g2 = { ...guard, full: solo };
  const ok = pin("chatPolicy", { "chat:wrAAA": { steward: "x" }, "chat:wrNEW": { steward: "y" } }, "set", g2, sv);
  assert.deepEqual(Object.keys(ok.value as object), ["chat:wrAAA", "chat:wrNEW"], "无他人条目: 成员 + 不存在的键照放");
  assert.equal(pin("chatPolicy", { "chat:wrBBB": { steward: "x" } }, "set", g2, sv).ok, false, "整表里夹一个存在非成员的键 → 拒");
  assert.match(pin("chatPolicy", { "chat:wrBBB": { steward: "x" } }, "set", g2, sv).reason ?? "", NOT);
}
// 另三张表: chats 值是别人群 / 频道表键是别人的频道 → 拒; 不存在放; 祖先节整写 (wrc.channel) 会清掉别人的条目 → 拒
assert.equal(pin("chats.新别名", "chat:wrBBB").ok, false, "把别人群的 id 登记成自己的别名 = 绕过键解析, 拒");
assert.equal(pin("chats.新别名", "chat:wrNEW").path, "chats.新别名");
assert.equal(pin("chats.乙群", undefined, "unset").ok, false, "unset 指向别人群的别名拒");
assert.equal(pin("wrc.channel.steward.TOPIC_B", "lordX").ok, false, "别人的频道领主绑定拒");
assert.equal(pin("wrc.channel.steward.feishu:chat:oc_other", "lordX").ok, false);
assert.equal(pin("wrc.channel.steward.feishu:chat:oc_topicgrp", "lordX").path, "wrc.channel.steward.feishu:chat:oc_topicgrp", "自己的频道照放");
assert.equal(pin("wrc.channel.steward.TOPIC_NEW", "lordX").path, "wrc.channel.steward.TOPIC_NEW", "不存在的频道键放");
assert.equal(pin("wrc.channel", { steward: { "feishu:chat:oc_topicgrp": "z" } }).ok, false, "祖先节整写会抹掉别人的频道领主 → 拒");
assert.equal(pin("wrc.channel.steward", {}).ok, false);
assert.equal(pin("wrc.channel.name", {}, "set").ok, false, "频道名表整写同拒");
// 祖先节写 (wrc / wrc.channel) 同时盖住 steward 与 name 两张表: 两张的隐藏项都得保留 (回归: 曾用 find 只校验 steward)
{
  const keepSteward = { "feishu:chat:oc_topicgrp": "lordF", "feishu:chat:oc_other": "lordO", TOPIC_B: "lordTB" };
  const keepName = { TOPIC_B: "乙频道" };
  const wrcOf = (channel: unknown) => ({ channel });
  for (const [path, wrap] of [["wrc.channel", (c: object) => c], ["wrc", wrcOf]] as const) {
    const ch = (steward: object, name: object) => wrap({ steward, name });
    assert.equal(pin(path, ch(keepSteward, { TOPIC_B: "HACK" })).ok, false, `${path}: 改隐藏的频道名项 → 拒`);
    assert.equal(pin(path, ch(keepSteward, {})).ok, false, `${path}: 清掉隐藏的频道名项 → 拒`);
    assert.equal(pin(path, ch({ ...keepSteward, TOPIC_B: "HACK" }, keepName)).ok, false, `${path}: 改隐藏的领主项 → 拒`);
    assert.equal(pin(path, ch({ "feishu:chat:oc_topicgrp": "lordF" }, keepName)).ok, false, `${path}: 清掉隐藏的领主项 → 拒`);
    assert.ok(!("ok" in pin(path, ch({ ...keepSteward, "feishu:chat:oc_topicgrp": "lordF2" }, keepName))), `${path}: 只改可见项, 隐藏项原样 → 放行`);
    assert.ok(!("ok" in pin(path, ch(keepSteward, { ...keepName, TOPIC_NEW: "新" }))), `${path}: 隐藏项原样 + 新增不存在的频道名 → 放行`);
  }
  // 终端 / 人不传 guard: 祖先写不受限
  assert.ok(!("ok" in pin("wrc.channel", { steward: {}, name: {} }, "set", null, cfg)));
}
assert.equal(pin("approval.longPollSec", 5).path, "approval.longPollSec", "非 chat 路径不受影响");
assert.equal(pin("wrc.channel.history", {}).path, "wrc.channel.history", "同节的别的子项不受影响");

// ══════════ 写回包: before / after / diff 裁剪 ══════════
{
  const sv = scopeConfig(cfg, sees);
  // 向准入名单 add 一项: 回包不得带出其中他人的群 (值 + diff 的逗号变更行 + 上下文行)
  const pl = planSet(cfg, SRC, { path: "wrc.allowFrom", op: "add", value: "user:new" });
  assert.ok(pl.ok);
  assert.ok(leaks(JSON.stringify([pl.before, pl.after, pl.diff])).length === 0 || JSON.stringify([pl.before, pl.after]).includes("wrBBB"), "基线: 未裁剪的回包确含他人群");
  const shown = scopePlan(pl, sees);
  assert.deepEqual(leaks(api.renderPlan(shown)), [], "裁剪后的回包不带他人群");
  assert.deepEqual(shown.after, ["chat:wrAAA", "user:zs", "user:new"]);
  assert.ok(shown.diff.split("\n").every((l) => !l.startsWith("  ")), "diff 无上下文行");
  assert.ok(shown.diff.includes("+") && shown.diff.includes("user:new"));
  // 单键写: 值没被裁, diff 保留改动行, 只去掉上下文 (邻居行可能是别人的键)
  const one = planSet(cfg, SRC, { path: "chatPolicy.chat:wrAAA.steward", value: "lordA2" });
  assert.ok(one.ok);
  const so = scopePlan(one, sees);
  assert.deepEqual(leaks(api.renderPlan(so)), []);
  assert.ok(so.diff.includes("lordA2") && so.diff.includes("-") );
  assert.equal(so.before, "lordA");
  // 不裁剪 (人 / 终端) 的计划保持原样
  assert.ok(pl.diff.split("\n").some((l) => l.startsWith("  ")), "原 diff 有上下文行 (终端 / 人看到的不变)");
  void sv;
}

console.log("config-read-scope: ok");
