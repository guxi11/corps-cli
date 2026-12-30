// config 的 chatPolicy.<键>: 键认全 id / 聊天名 / 注入头的 #hash8 / 房名, 落盘一律是规范全 id (绝不把 #hash8 写进配置)。
// 探针 #6 暴露: 注入头只有 #hash8, 模型编全 id, config 回「认不出聊天」拒写。
import assert from "node:assert/strict";
import { ConfigSchema } from "../src/shared/config.js";
import { roomHash } from "../src/shared/room.js";
import { chatKeyOfRef, makeRoomKeyResolver, pinChatKeys } from "../src/daemon/config-api.js";

const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, chats: { 老群: "chat:wrOLD" } });
const LABELS: Record<string, string> = {
  "chat:wrAAA": "探针群", "chat:wrBBB": "dev 群", "chat:wrCCC": "Dev 群",
  "chat:wrOLD": "老群房", "dm:u1|u2": "私聊 x", "adhoc:ab12": "临时",
  "feishu:thread:oc_topicgrp/om_root1": "话题甲",
};
const ids = Object.keys(LABELS);
const hashOf = (id: string) => roomHash(id);
const byHash = (h: string) => ids.find((id) => hashOf(id) === h);
const resolver = (ambiguous: string[] = []) => makeRoomKeyResolver({
  ids: () => ids, roomByHash: byHash, hashAmbiguous: (h) => ambiguous.includes(h), labelOf: (id) => LABELS[id] ?? id,
});
const via = resolver();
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
  const h = hashOf("chat:wrAAA");
  const amb = set(`chatPolicy.#${h}.steward`, resolver([h]));
  assert.equal(amb.ok, false);
  assert.match(amb.reason ?? "", /歧义/);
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
assert.deepEqual(chatKeyOfRef(cfg, `#${hashOf("chat:wrAAA")}`, via), { key: "chat:wrAAA" });
assert.deepEqual(chatKeyOfRef(cfg, "探针群", via), { key: "chat:wrAAA" });
assert.deepEqual(chatKeyOfRef(cfg, "chat:wrAAA", via), { key: "chat:wrAAA" });
assert.equal(chatKeyOfRef(cfg, "nobody", via), undefined);

console.log("config-chat-ref: ok");
