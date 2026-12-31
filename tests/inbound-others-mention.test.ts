// 「@ 了别人而没 @ 本机器人」的**软规则** (人 2d2beac6.82 / .94, 所有传输通用: 飞书 / Slack / 命名企微 / 默认企微 / 频道):
// 照常进账本 / monitor (不丢信息), 行上记 atOthers, 唤醒尾巴给被唤醒者一句「不是对你说的, 默认不回应」; 不改唤醒目标。
// 默认企微 (文本判据) 与频道在 mention-filter.test.ts / channel-mention-filter.test.ts; 这里是适配器 + sink 层。
// 四层: ① 纯判据 + 措辞 ② 飞书适配器 (@all / 缺 id / bot 身份未知 / 可读名) ③ wake-tail 的提示部件 ④ 真 inbound sink (行上记没记、Slack 旧硬门不变)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { addressedElsewhereByFacts, atOthersOf, renderOthersMentionHint } from "../src/shared/mention-filter.js";
import type { InboundSink } from "../src/shared/transport.js";
import { atOthersPart, humanWakeTail } from "../src/daemon/wake-tail.js";
import type { MsgRow } from "../src/shared/room.js";
import { W, H, room, say, uid } from "./room-fixture.js";
import { installInboundRouter } from "../src/daemon/inbound.js";
import { humanLineOf, mentionedOthers, othersMentioned } from "../src/daemon/transport/feishu/inbound.js";
import { humanLineOf as slackLineOf } from "../src/daemon/transport/slack/inbound.js";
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

assert.deepEqual(atOthersOf({ bot: false, others: ["feishu:ou_bob", "feishu:ou_cy"], labels: ["Bob", "Cy"] }, "看下"), ["Bob", "Cy"], "可读名");
assert.deepEqual(atOthersOf({ bot: false, others: ["feishu:ou_bob"] }, "看下"), ["feishu:ou_bob"], "没名字退 id");
assert.deepEqual(atOthersOf({ bot: true, others: ["feishu:ou_bob"], labels: ["Bob"] }, "看下"), [], "同时 @ 本 bot: 不提示");
assert.deepEqual(atOthersOf({ bot: false, others: [] }, "@所有人 开会"), [], "@所有人 (others 空): 不提示");
assert.deepEqual(atOthersOf({ bot: false, others: ["feishu:ou_bob"], labels: ["Bob"] }, ".fix 请 @Bob 看下"), [], "开头 .name 显式寻址: 不提示");
assert.equal(renderOthersMentionHint(["Bob", "Cy"]), "这条消息 @ 了 Bob、Cy, 不是对你说的; 默认不要回应, 除非确实该由你回应 (例如被点名 / 你持有相关 duty / 对方的活明显归你)。", "单句措辞");
assert.ok(!renderOthersMentionHint(["Bob"]).includes("\n"));
const lm = humanLineOf(asMessageEvent(messageEventFixture({ message: { content: JSON.stringify({ text: "@_user_1 hi" }), mentions: [m("@_user_1", "ou_bob", "Bob")] } })), ctx, 1)!;
assert.deepEqual(lm.mentionLabels, ["Bob"]); assert.deepEqual(lm.mentionsOthers, ["feishu:ou_bob"]);
assert.deepEqual(mentionedOthers([m("@_user_1", "ou_x")], ctx), [{ id: "ou_x", label: "ou_x" }], "没有名字退 id");

// Slack 适配器: `<@U9|bob>` 带名字就用名字, 没有退 user id; @ 本 bot 不算别人
const slackEv = (text: string, extra: Record<string, unknown> = {}) => ({ type: "message", user: "UALICE", channel: "C1", channel_type: "channel", ts: "1700000000.000100", text, ...extra });
{
  const l = slackLineOf(slackEv("<@U9|bob> 看下 <@U8>"), { botUserId: "UBOT" })!;
  assert.deepEqual(l.mentionsOthers, ["slack:U9", "slack:U8"]); assert.deepEqual(l.mentionLabels, ["bob", "U8"]);
  const b = slackLineOf(slackEv("<@UBOT> <@U9|bob> hi"), { botUserId: "UBOT" })!;
  assert.equal(b.mentionsBot, true); assert.deepEqual(b.mentionLabels, ["bob"], "本 bot 不在 labels 里");
}

// ── ③ wake-tail ──
const row = (author: "human" | "wizard", atOthers?: string[]): MsgRow => ({ op: "msg", at: 1, room: "feishu:chat:oc_1", id: "r1", seq: 1, author: { kind: author, id: "ou_alice" } as never, ord: 0, speak: "ok", kind: "say", text: "看下", wake: [], origin: "inbound", ...(atOthers ? { atOthers } : {}) } as never);
const ports = { isSteward: () => false, mentionsOf: () => [], cwdOf: () => "/repo" };
const seen = () => false;
const leadText = (rows: MsgRow[]): string => humanWakeTail(ports, "t", rows)!.lead.map((p) => p(seen).text).join("");
assert.ok(leadText([row("human", ["Bob"])]).includes(renderOthersMentionHint(["Bob"])), "全是 @ 别人的人话: 挂提示");
assert.ok(leadText([row("human", ["Bob"])]).includes('corps="hint"'), "走 hint 提醒块");
assert.equal(leadText([row("human")]), "", "没 @ 别人: 不挂");
assert.equal(leadText([row("human", ["Bob"]), row("human")]), "", "同批里有一条是对 bot 说的: 不挂 (别误导)");
assert.ok(leadText([row("human", ["Bob"]), row("human", ["Cy", "Bob"])]).includes("Bob、Cy"), "合并去重");
assert.equal(humanWakeTail(ports, "t", [row("wizard", ["Bob"])]), undefined, "没有人话触发行: 什么也不挂");
assert.equal(atOthersPart([row("human", ["Bob"])])(seen).keys.length, 0, "不占去重 key: 每次唤醒都提示");

// ── ③b 账本: atOthers 只是行上的事实, 不改唤醒目标 ──
{
  const st = room("feishu:chat:oc_1", [W(uid(1)), H("ou_alice")]);
  const plain = say(st, { author: H("ou_alice"), kind: "say", origin: "inbound", text: "看下", ext: "e1" });
  const tagged = say(st, { author: H("ou_alice"), kind: "say", origin: "inbound", text: "看下 @Bob", ext: "e2", atOthers: ["Bob"] });
  assert.deepEqual(tagged.atOthers, ["Bob"], "行上带 atOthers");
  assert.equal(plain.atOthers, undefined);
  assert.deepEqual(tagged.wake, plain.wake, "唤醒目标与不带它的人话一致 (软规则不改 wake)");
  assert.deepEqual(JSON.parse(JSON.stringify(tagged)).atOthers, ["Bob"], "可 JSON 往返 (落盘读回)");
}

// ── ④ 真 inbound sink ──
const ROOT = mkdtempSync(join(tmpdir(), "others-mention-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "t", secret: "t" }, daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["feishu:ou_alice", "slack:ou_alice"], mirror: { inboxDir: join(ROOT, "inbox") } },   // 不配 defaultChat: 群不走新群引导, 话直接交给会话层
  transports: { feishu: { appId: "a", appSecret: "s" }, slack: { botToken: "xo" + "xb-1", appToken: "xa" + "pp-1" }, accounts: { b2: { kind: "wecom", botId: "B2", secret: "S2", allowFrom: ["wecom@b2:alice"] } } },
});
bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
const def = createFakeTransport({ id: "feishu" }), slack = createFakeTransport({ id: "slack" }), wb2 = createFakeTransport({ id: "wecom", account: "b2" });
const registry = createTransportRegistry();
for (const r of [def, slack, wb2]) registry.register(r.transport);
const logs: string[] = [];
const logsAll = (): string => logs.join("\n");
const dispatched: Array<Record<string, unknown>> = [];   // 真正交给会话层的人话 (bridge.humanLine 的入参)
const bridge = {
  hasMirrorTarget: () => true, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
  getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }), slash: async () => undefined,
  humanLine: async (a: Record<string, unknown>) => { dispatched.push(a); },
  armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
};
const client = { on: () => undefined, replyStream: async () => ({}), downloadFile: async () => { throw new Error("x"); } };
const port = installInboundRouter(client as never, cfg, pino({ level: "debug" }, { write: (l: string) => { logs.push(l); } }), bridge as never, join(ROOT, "unused.jsonc"),
  (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never, {
    viaSink: true, transports: registry, guideInbound: async () => ({ ok: true }), sourceRoute: () => undefined,
  } as never);
const sink: InboundSink = { message: (l) => port.message(l), action: () => undefined, lifecycle: () => undefined };
await registry.start(sink);
const settle = () => new Promise((r) => setTimeout(r, 80));
const bob = "feishu:ou_bob";

const send = async (rig: typeof def, over: Record<string, unknown>) => {
  const n = dispatched.length;
  await rig.emitMessage({ addr: { kind: "group", chat: "oc_1" }, sender: { id: "feishu:ou_alice", name: "alice" }, text: "看下", mentionsBot: false, mentionsOthers: [], ...over });
  await settle();
  return dispatched.slice(n);
};

const one = async (rig: typeof def, over: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const r = await send(rig, over);
  assert.equal(r.length, 1, "应恰有一条进会话层: " + JSON.stringify(over));
  return r[0]!;
};
{
  const r = await send(def, {});
  assert.equal(r.length, 1, "基线: 无 @ 的话进会话层"); assert.equal(r[0]!.atOthers, undefined);
}
{
  const r = await send(def, { mentionsOthers: [bob], mentionLabels: ["Bob"] });
  assert.equal(r.length, 1, "群里 @ 了别人: 照常进会话层 (软规则, 不丢)"); assert.deepEqual(r[0]!.atOthers, ["Bob"]);
  assert.equal(r[0]!.mentionBot, undefined);
}
{
  const r = await send(def, { mentionsOthers: [bob], mentionLabels: ["Bob"], addr: { kind: "thread", container: "oc_1", root: "om_r" } });
  assert.deepEqual(r[0]?.atOthers, ["Bob"], "话题帖: 同样记");
}
assert.equal((await one(def, { mentionsOthers: [bob], mentionLabels: ["Bob"], mentionsBot: true })).atOthers, undefined, "同时 @ 本 bot: 不记");
assert.equal((await one(def, { mentionsOthers: [bob], mentionLabels: ["Bob"], text: ".fix 请 @Bob 也看下" })).atOthers, undefined, "开头 .name: 不记");
assert.equal((await one(def, { mentionsOthers: [], text: "@所有人 开会" })).atOthers, undefined, "@所有人: 不记");
assert.equal((await one(def, { mentionsOthers: [bob], addr: { kind: "direct", chat: "ou_alice" }, isDm: true, mentionsBot: true })).atOthers, undefined, "单聊: 不记");
// 带附件的飞书话同样进、同样记 (每一帧都带)
{
  const r = await send(def, { mentionsOthers: [bob], mentionLabels: ["Bob"], files: [{ kind: "file", ref: "om_1/fk", name: "a.pdf" }] });
  assert.ok(r.length >= 1 && r.every((x) => (x.atOthers as string[] | undefined)?.[0] === "Bob"), "文件帧也进, 也带 atOthers");
}
// 其余传输同一规则 (结构化提及): Slack / 命名企微 bot 的群话 @ 了别人而没 @ 本 bot → 照常进, 带 atOthers
{
  const r = await one(slack as never, { sender: { id: "slack:ou_alice", name: "alice" }, mentionsOthers: ["slack:U9"], mentionLabels: ["bob"] });
  assert.deepEqual(r.atOthers, ["bob"], "Slack: 照常进 + atOthers");
  assert.equal((await one(slack as never, { sender: { id: "slack:ou_alice", name: "alice" }, mentionsOthers: ["slack:U9"], mentionLabels: ["bob"], mentionsBot: true })).atOthers, undefined, "Slack: 同时 @ bot 不记");
  assert.equal((await one(slack as never, { sender: { id: "slack:ou_alice", name: "alice" }, mentionsOthers: ["slack:U9"], mentionLabels: ["bob"], addr: { kind: "direct", chat: "ou_alice" }, isDm: true })).atOthers, undefined, "Slack 单聊: 不记");
  const n = await one(wb2 as never, { sender: { id: "wecom@b2:alice", name: "alice" }, mentionsOthers: ["张三"] });
  assert.deepEqual(n.atOthers, ["张三"], "命名企微 bot: 照常进 + atOthers (适配器的名字当可读名)");
  assert.equal((await one(wb2 as never, { sender: { id: "wecom@b2:alice", name: "alice" }, mentionsOthers: ["张三"], mentionsBot: true })).atOthers, undefined, "命名企微: 同时 @ bot 不记");
}
// 残留的硬门已删: 没有任何路径在 @ 别人时丢弃 (日志里也不再有「不进 monitor (丢弃)」)
assert.ok(!logsAll().includes("不进 monitor"), "inbound 不再有 @ 别人的丢弃日志");

console.log("inbound-others-mention ok");
process.exit(0);
