// 飞书 (及所有结构化提及传输) 入站通用规则: 非单聊里 @ 了别人而没 @ 本机器人 → 整条不进 monitor / 不唤醒 / 不回话。
// 三层: ① 纯判据 addressedElsewhereByFacts ② 飞书适配器 othersMentioned (@all / 缺 id / bot 身份未知)
// ③ 真 inbound sink: 文本 / 带附件 (文件帧此前漏过) / 话题帖 / 命名账号 / 放行边界。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { addressedElsewhereByFacts } from "../src/shared/mention-filter.js";
import type { InboundSink } from "../src/shared/transport.js";
import { installInboundRouter } from "../src/daemon/inbound.js";
import { humanLineOf, othersMentioned } from "../src/daemon/transport/feishu/inbound.js";
import { createTransportRegistry } from "../src/daemon/transports.js";
import { bindWizardStore, loadWizardStore } from "../src/daemon/wizard.js";
import { createFakeTransport } from "./support/fake-transport.js";
import { BOT_OPEN_ID, asMessageEvent, messageEventFixture } from "./support/fake-lark-client.js";

// ── ① 纯判据 ──
const F = (bot: boolean, others: string[]) => ({ bot, others });
assert.deepEqual(addressedElsewhereByFacts(F(false, ["feishu:ou_bob"]), "看下"), ["feishu:ou_bob"], "只 @ 别人: 丢");
assert.deepEqual(addressedElsewhereByFacts(F(true, ["feishu:ou_bob"]), "看下"), [], "@ 了本 bot (哪怕同时 @ 别人): 放行");
assert.deepEqual(addressedElsewhereByFacts(F(false, []), "看下"), [], "没 @ 别人: 放行");
assert.deepEqual(addressedElsewhereByFacts(F(false, ["feishu:ou_bob"]), ".fix 请 @Bob 看下"), [], "开头点 .name: 显式寻址 wizard, 放行");
assert.deepEqual(addressedElsewhereByFacts(F(false, ["feishu:ou_bob"]), "请 .fix @Bob"), ["feishu:ou_bob"], ".name 不在开头只是提及: 丢");

// ── ② 飞书适配器 ──
const m = (key: string, open_id?: string, name?: string) => ({ key, id: open_id ? { open_id } : {}, ...(name ? { name } : {}) });
const ctx = { botOpenId: BOT_OPEN_ID };
assert.deepEqual(othersMentioned([m("@_user_1", "ou_bob")], ctx), ["ou_bob"]);
assert.deepEqual(othersMentioned([m("@_user_1", BOT_OPEN_ID), m("@_user_2", "ou_bob")], ctx), ["ou_bob"], "本 bot 不算别人");
assert.deepEqual(othersMentioned([m("@_all")], ctx), [], "@_all 不算 @ 其他人");
assert.deepEqual(othersMentioned([{ key: "@_user_3", id: { user_id: "u9" } }], ctx), ["u9"], "缺 open_id 退 user_id, 仍是 @");
assert.deepEqual(othersMentioned([m("@_user_4")], ctx), ["@_user_4"], "完全没 id 也算 @ 了某人");
assert.deepEqual(othersMentioned([m("@_user_1", "ou_bob")], {}), [], "bot 身份未知: fail-open, 不把 @ 我的话当成 @ 别人");
assert.deepEqual(othersMentioned([m("@_user_1", "ou_bob", "Bob")], { botName: "corps" }), ["ou_bob"], "只有 botName 时按名字认 bot");
const withAll = humanLineOf(asMessageEvent(messageEventFixture({ message: { content: JSON.stringify({ text: "@_all 开会" }), mentions: [m("@_all")] } })), ctx, 1)!;
assert.equal(withAll.mentionsBot, false); assert.deepEqual(withAll.mentionsOthers, [], "@所有人: others 空 → 照常 (按未 @ 处理)");

// ── ③ 真 inbound sink ──
const ROOT = mkdtempSync(join(tmpdir(), "others-mention-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "t", secret: "t" }, daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["feishu:ou_alice"], mirror: { inboxDir: join(ROOT, "inbox") } }, defaultChat: "user:home",
  transports: { feishu: { appId: "a", appSecret: "s" }, accounts: { sales: { kind: "feishu", appId: "a2", appSecret: "s2", allowFrom: ["feishu@sales:ou_alice"] } } },
});
bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
const def = createFakeTransport({ id: "feishu" }), sales = createFakeTransport({ id: "feishu", account: "sales" });
const registry = createTransportRegistry();
for (const r of [def, sales]) registry.register(r.transport);
const logs: string[] = [];   // 捕获 daemon 日志: 「被丢」= 出现入站边界的 debug 丢弃行; 「放行」= 没有它且处理器真的开始读 (rx text / 引导门)
const reached: string[] = [];
const bridge = {
  hasMirrorTarget: () => false, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
  getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }), slash: async () => undefined, humanLine: async () => undefined,
  armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
};
const client = { on: () => undefined, replyStream: async () => ({}), downloadFile: async () => { throw new Error("x"); } };
const port = installInboundRouter(client as never, cfg, pino({ level: "debug" }, { write: (l: string) => { logs.push(l); } }), bridge as never, join(ROOT, "unused.jsonc"),
  (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never, {
    viaSink: true, transports: registry,
    guideInbound: async (a: { base: string }) => { reached.push(a.base); return { ok: true }; }, sourceRoute: () => undefined,
  } as never);
const sink: InboundSink = { message: (l) => port.message(l), action: () => undefined, lifecycle: () => undefined };
await registry.start(sink);
const settle = () => new Promise((r) => setTimeout(r, 80));
const alice = { id: "feishu:ou_alice", name: "alice" };
const bob = "feishu:ou_bob";
const DROP = "整条不进 monitor";
const send = async (over: Record<string, unknown>): Promise<boolean> => {
  const n = logs.length;
  await def.emitMessage({ addr: { kind: "group", chat: "oc_1" }, sender: alice, text: "看下", mentionsBot: false, mentionsOthers: [], ...over });
  await settle();
  const fresh = logs.slice(n).join("\n"); 
  const dropped = fresh.includes(DROP);
  assert.ok(!dropped || !/"msg":"(rx (text|mixed|image|file|video|voice)|onboarding: guideGate)"/.test(fresh), "被丢的行后面不该有任何处理器日志");
  return !dropped && /"msg":"(rx (text|mixed|image|file|video|voice)|onboarding: guideGate)"/.test(fresh);
};

assert.equal(await send({}), true, "基线: 无 @ 的群话照常进");
assert.equal(await send({ mentionsOthers: [bob] }), false, "群: 只 @ 别人 → 不进 monitor");
assert.equal(await send({ mentionsOthers: [bob], addr: { kind: "thread", container: "oc_1", root: "om_r" } }), false, "话题帖: 同样不进");
assert.equal(await send({ mentionsOthers: [bob], files: [{ kind: "file", ref: "om_1/fk", name: "a.pdf" }] }), false, "带附件 + @ 别人: 文件帧也不漏");
assert.equal(await send({ mentionsOthers: [bob], files: [{ kind: "image", ref: "om_1/ik" }] }), false, "图 + 字 + @ 别人: 不进");
assert.equal(await send({ mentionsBot: true, mentionsOthers: [bob] }), true, "@ 了本 bot 同时 @ 别人: 照常");
assert.equal(await send({ mentionsOthers: [bob], text: ".fix 请 @Bob 也看下" }), true, "开头 .name 显式寻址: 照常");
assert.equal(await send({ mentionsOthers: [] }), true, "@所有人 (others 空): 照常");
assert.equal(await send({ mentionsOthers: [bob], addr: { kind: "direct", chat: "ou_alice" }, isDm: true, mentionsBot: true }), true, "单聊: 恒为对 bot 说, 照常");
// 命名账号同一规则
const before = logs.length;
await sales.emitMessage({ addr: { kind: "group", chat: "oc_5" }, sender: { id: "feishu@sales:ou_alice", name: "alice" }, text: "看下", mentionsBot: false, mentionsOthers: ["feishu@sales:ou_bob"] });
await settle();
assert.ok(logs.slice(before).join("\n").includes(DROP), "命名飞书账号: 同样丢");
assert.equal(def.outbox.length + sales.outbox.length, 0, "被丢的行不回话 (含不发「未授权 / 已由别的 bot 接待」)");

console.log("inbound-others-mention ok");
process.exit(0);
