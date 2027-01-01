// 飞书群 mention 门 (docs/design/multi-deploy-cochannel.md 阶段 1 第 1 条): groupGate=mention 下群里没 @ 本 bot 的人话直接丢, 不进账本。
// 四种情况: 群里不 @ 丢弃 / @ 放行 / 单聊不受影响 / 缺省行为不变; 另: 按群覆盖、@ 别人不算 @ 我、纯函数。
import assert from "node:assert/strict";
import pino from "pino";
import { groupGateOf, passesGroupGate } from "../src/daemon/transport/feishu/inbound.js";
import { createFeishuTransport } from "../src/daemon/transport/feishu/transport.js";
import { BOT_OPEN_ID, asMessageEvent, createFakeLark, messageEventFixture } from "./support/fake-lark-client.js";
import type { HumanLine, InboundSink } from "../src/shared/transport.js";

const ok = (what: string): void => console.log(`  ✓ [group-gate] ${what}`);
const BASE = { appId: "cli_a5fb0ae6a4000000", appSecret: "s", domain: "feishu" as const, botName: "" };
const OTHER = { key: "@_user_2", id: { union_id: "on_o", user_id: "", open_id: "ou_other_bot" }, name: "other-bot", tenant_key: "t" };
const AT_BOT = { key: "@_user_1", id: { union_id: "on_bot", user_id: "", open_id: BOT_OPEN_ID }, name: "corps", tenant_key: "t" };

type Over = Record<string, unknown>;
const run = async (cfg: Over, message: Over): Promise<HumanLine[]> => {
  const fake = createFakeLark();
  const lines: HumanLine[] = [];
  const sink = { message: (l: HumanLine) => { lines.push(l); }, action: () => undefined, lifecycle: () => undefined } as unknown as InboundSink;
  const t = createFeishuTransport({ cfg: { ...BASE, groupGate: "open", groupGates: {}, ...cfg } as never, log: pino({ level: "silent" }), client: fake.client, inboxDir: "/tmp/fx-inbox-gate" });
  await t.start(sink);
  fake.handlers()!.message(asMessageEvent(messageEventFixture({ message: { message_id: "om_gate1", create_time: String(Date.now()), ...message } })));
  await t.stop();
  return lines;
};
const groupNoAt = { content: JSON.stringify({ text: "大家好" }), mentions: [] };
const groupAtBot = { content: JSON.stringify({ text: "@_user_1 你好" }), mentions: [AT_BOT] };
const groupAtOther = { content: JSON.stringify({ text: "@_user_2 你好" }), mentions: [OTHER] };
const dmNoAt = { chat_type: "p2p", chat_id: "oc_dm", content: JSON.stringify({ text: "在吗" }), mentions: [] };
const topicNoAt = { chat_type: "topic_group", thread_id: "omt_1", root_id: "om_root", content: JSON.stringify({ text: "回帖" }), mentions: [] };

const MENTION = { groupGate: "mention" };

assert.equal((await run(MENTION, groupNoAt)).length, 0);
ok("mention: 群里不 @ → 丢弃, 不进账本");
assert.equal((await run(MENTION, groupAtOther)).length, 0);
ok("mention: 群里只 @ 别人 (别的 bot) → 丢弃");
assert.equal((await run(MENTION, topicNoAt)).length, 0);
ok("mention: 话题里不 @ → 丢弃");
const at = await run(MENTION, groupAtBot);
assert.equal(at.length, 1);
assert.equal(at[0]!.mentionsBot, true);
assert.equal(at[0]!.text, "你好");
ok("mention: 群里 @ 本 bot → 放行 (正文里的 @bot 照旧剥掉)");
const dm = await run(MENTION, dmNoAt);
assert.equal(dm.length, 1);
assert.equal(dm[0]!.isDm, true);
ok("mention: 单聊不受影响 (不 @ 也放行)");

assert.equal((await run({}, groupNoAt)).length, 1);
ok("缺省 (老形状配置, 连 groupGate 键都没有) = 现状: 群里不 @ 照样进账本");
assert.equal((await run({ groupGate: undefined, groupGates: undefined }, groupNoAt)).length, 1);
assert.equal((await run({ groupGate: "open" }, groupNoAt)).length, 1);
ok("groupGate=open 显式写 = 现状");
assert.equal((await run({ groupGate: "open" }, topicNoAt)).length, 1);
ok("open: 话题里不 @ 照样进账本");

// 按群覆盖
assert.equal((await run({ groupGate: "open", groupGates: { oc_1: "mention" } }, groupNoAt)).length, 0);
assert.equal((await run({ groupGate: "mention", groupGates: { oc_1: "open" } }, groupNoAt)).length, 1);
assert.equal((await run({ groupGate: "mention", groupGates: { oc_other: "open" } }, groupNoAt)).length, 0);
ok("按群覆盖: groupGates[chat_id] 压过账号级, 没列的群用账号级");

// 纯函数
assert.equal(groupGateOf({}, "oc_1"), "open");
assert.equal(groupGateOf({ groupGate: "mention" }, "oc_1"), "mention");
assert.equal(groupGateOf({ groupGate: "mention", groupGates: { oc_1: "open" } }, "oc_1"), "open");
assert.equal(passesGroupGate({ mentionsBot: false }, "open"), true);
assert.equal(passesGroupGate({ mentionsBot: false }, "mention"), false);
assert.equal(passesGroupGate({ mentionsBot: true }, "mention"), true);
ok("groupGateOf / passesGroupGate 纯函数");
