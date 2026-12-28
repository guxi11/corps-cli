// 频道的非 @ 帖子 / 评论 (topic_event / topic_reply_event) 里 @ 了别人而非本机器人 → 软规则 (人 2d2beac6.82 / .94): 照常 ingest,
// 行上带 atOthers (被 @ 的可读名), 唤醒尾巴提示被唤醒者「不是对你说的」; 不再丢弃。
// 不提示: 开头点 .name、艾特了本机器人 (内置名 + botNames)、只有路径 / 扩展名形状、代码里的 @、topic_at_bot 兜底行。
// 不 fail-open: botNames 没配也判; 只有 `${inline_mention}` 结构化标记 (正文被剥空) 也判 (名字退成「其他人」/ id)。
// 帖级闩锁: 本帖出现过明确 @ 别人后, 之后没有明确 @ corps 的消息沿用那几个名字继续提示; 明确 @ corps 才解除。
// 仍丢弃的只有「别的 corps 机器人的回复」(不是人话)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { installChannelEvents, type ChannelHuman } from "../src/daemon/channel.js";

// channel.ts 的 seen 去重表是模块级的: id 跨 run 要全局唯一。
let n = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const setup = (botNames: string[]) => {
  const ROOT = mkdtempSync(join(tmpdir(), "channel-mention-"));
  const cfg = ConfigSchema.parse({
    bot: { botId: "test", secret: "test" },
    daemon: { stateDir: join(ROOT, "state") },
    wrc: { allowFrom: ["user:tester"], botNames, channel: { history: { enabled: false } } },
    defaultChat: "user:home",
  });
  const ingested: ChannelHuman[] = [];
  const bodyOf = new Map<string, string>();
  const client = {
    wsManager: { handleFrame: (_f: unknown) => {} },
    reply: async (_h: unknown, body: { post_id_list?: string[]; reply_id_list?: string[] }) => {
      const id = String(body.reply_id_list?.[0] ?? body.post_id_list?.[0]);
      const content = bodyOf.get(id) ?? "";
      return { body: { post_list: [{ post_id: id, content }], reply_list: [{ reply_id: id, post_id: "P", content }] } };
    },
  };
  installChannelEvents(client as never, cfg, pino({ level: "silent" }), { nativeWaitMs: 50, ingest: (e) => ingested.push(e) });
  return { ingested, bodyOf, client: client as never };
};

const frameOf = (kind: "post" | "reply", post: string, id: string) => ({
  cmd: "aibot_topic_event_callback",
  body: {
    topic_id: "topicT", msgid: "m-" + id, from: { userid: "tester" }, create_time: 1700000000,
    event: kind === "post"
      ? { eventtype: "topic_event", topic_event: { type: 1, post_id: post } }
      : { eventtype: "topic_reply_event", topic_reply_event: { type: 1, post_id: post, reply_id: id } },
  },
});

const run = async (botNames: string[], contents: string[], kind: "post" | "reply" = "post"): Promise<ChannelHuman[]> => {
  const { ingested, bodyOf, client } = setup(botNames);
  for (const content of contents) {
    const id = "x" + ++n;
    bodyOf.set(id, content);
    client.wsManager.handleFrame(frameOf(kind, kind === "post" ? id : "P", id));
  }
  await sleep(400);
  return ingested;
};

/** 同一帖内的连续事件 (闩锁按 room 记): 缺省都用本帖的 post id, 也可显式给另一帖验隔离。 */
const runSeq = async (botNames: string[], steps: Array<{ kind: "post" | "reply"; content: string; post?: string }>): Promise<ChannelHuman[]> => {
  const { ingested, bodyOf, client } = setup(botNames);
  const firstPost = "P" + ++n;
  for (const step of steps) {
    const id = "s" + ++n;
    const post = step.post ?? firstPost;
    bodyOf.set(step.kind === "post" ? post : id, step.content);
    client.wsManager.handleFrame(frameOf(step.kind, post, id));
  }
  await sleep(400);
  return ingested;
};

const B = ["weSingapore"];
/** 每条 ingest 的 atOthers (无 = null), 按落行顺序。 */
const marks = (hs: ChannelHuman[]): Array<string[] | null> => hs.map((h) => h.atOthers ?? null);
const none = (hs: ChannelHuman[]): boolean => hs.every((h) => !h.atOthers);
for (const kind of ["post", "reply"] as const) {
  const o1 = await run(B, ["@张三 看下", "@张三 @src/foo.ts"], kind);
  assert.equal(o1.length, 2, kind + ": 艾特别人 → 照常落行 (不丢)");
  assert.ok(o1.every((h) => h.atOthers?.[0] === "张三"), kind + ": 且带 atOthers=张三");
  const pass = await run(B, ["@weSingapore 看下", "@张三 @weSingapore 一起", "@src/foo.ts 看下", "看下", "```java\n@Override\n```", "`@Component` 注解"], kind);
  assert.equal(pass.length, 6, kind + ": 都落行"); assert.ok(none(pass), kind + ": 机器人 / 机器人+别人 / 只有路径 / 无艾特 / 代码块里的 @ → 不提示");
  const o2 = await run([], ["@张三 看下"], kind);
  assert.deepEqual(marks(o2), [["张三"]], kind + ": botNames 未配也判 (不 fail-open)");
  assert.deepEqual(marks(await run(B, ["请 ${inline_mention:u1} 看下"], kind)), [["u1"]], kind + ": 只有结构化 @ 标记 → 提示 (名字退 id)");
  assert.deepEqual(marks(await run([], ["请 ${inline_mention:u1} 看下"], kind)), [["u1"]], kind + ": botNames 未配 + 只有结构化标记 → 提示");
  assert.deepEqual(marks(await run(B, ["请 ${inline_mention} 看下"], kind)), [["其他人"]], kind + ": 裸标记说不清点的是谁 → 「其他人」");
  const free = await run([], ["看下", "@src/foo.ts 看下", "@corps 看下"], kind);
  assert.ok(free.length === 3 && none(free), kind + ": botNames 未配, 无 @ / 路径 / 内置机器人名 → 不提示");
  // 结构化标记带 id: 点的是本机器人 (cfg.bot.botId) = 目标明确 → 直达 host, 不交给 perceptron。
  const self = await run(B, ["请 ${inline_mention:test} 看下"], kind);
  assert.equal(self.length, 1, kind + ": 结构化 @ 本机器人 → 落行");
  assert.equal(self[0]?.mention, "bot", kind + ": 结构化 @ 本机器人 → mention:bot (直达 host)"); assert.ok(none(self));
  assert.deepEqual(marks(await run(B, ["请 ${inline_mention:aibOther0001} 看下"], kind)), [["aibOther0001"]], kind + ": 结构化 @ 别的机器人 → 提示");
  // 企微选中式 @ 的真实渲染 (2026-12-01 实录): `@名字` + U+200B + 斜杠命令。零宽归一后按「艾特别人」判 (旧版名字与 `/log` 黏成路径形状被漏判)。
  const zw = await run(B, ["@项目助手​/log", "@项目助手​/loh", "@项目助手​​/sync template"], kind);
  assert.ok(zw.length === 3 && zw.every((h) => h.atOthers?.[0] === "项目助手"), kind + ": 零宽分隔的艾特别人 + 斜杠命令 → 提示 (实录形态)");
  const zs = await run(B, ["@weSingapore​/log"], kind);
  assert.ok(zs.length === 1 && none(zs), kind + ": 零宽分隔的艾特本机器人 → 不提示");
  // 别的 corps 机器人的回复 (出站收尾 `[✦](…/role?id=…)`) 不是人话 → 不激活任何 wizard (仍丢弃)。
  assert.equal((await run(B, ["结论 [✦](https://bubble.top/role?id=x&role=chat%3AG%23x)"], kind)).length, 0, kind + ": 其他机器人回复 (corps link) → 丢弃");
  assert.equal((await run([], ["结论 [✦](https://bubble.top/role?id=x&role=chat%3AG%23x)"], kind)).length, 0, kind + ": 其他机器人回复 → 丢弃 (botNames 未配也拦)");
}

// ── 帖级闩锁 ────────────────────────────────────────────────────────────
// 2026-12-04 实录: 首条帖文 `@项目助手 当前频道的创建人是谁` 只 @ 了别的机器人, 后续消息也不是说给我们的。
// 软规则: 首条帖文 @ 别人 → 闩上; 闩锁期内无 @ 的消息照常落行并沿用名字提示; 明确 @ corps 解除, 之后不提示。
assert.deepEqual(marks(await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "reply", content: "看下" },
  { kind: "reply", content: "再补一句" },
])), [["张三"], ["张三"], ["张三"]], "首条帖文 @ 别人 → 闩锁; 期内无 @ 的评论照常落行, 沿用名字提示");

assert.deepEqual(marks(await runSeq(B, [
  { kind: "post", content: "请 ${inline_mention:aibOther0001} 看下" },
  { kind: "reply", content: "看下" },
])), [["aibOther0001"], ["aibOther0001"]], "结构化 @ 别人 → 闩锁, 评论沿用");

assert.deepEqual(marks(await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "reply", content: "看下" },
  { kind: "reply", content: "@corps 处理下" },
  { kind: "reply", content: "补充" },
])), [["张三"], ["张三"], null, null], "明确 @ corps → 解除闩锁, 之后不提示");

assert.deepEqual(marks(await runSeq(B, [
  { kind: "post", content: "请 ${inline_mention:aibOther0001} 看下" },
  { kind: "reply", content: "@weSingapore 处理下" },
  { kind: "reply", content: "补充" },
])), [["aibOther0001"], null, null], "结构化 @ 别人后, @ 配置的机器人名同样解除");

assert.deepEqual(marks(await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "reply", content: "@all 都看下" },
  { kind: "reply", content: "补充" },
])), [["张三"], null, null], "@全员 = 明确点本机器人 → 解除");

// .name 寻址闩锁期内不提示 (显式寻址 wizard), 但不算「明确 @ corps」: 不解除, 后面的普通消息仍提示。
assert.deepEqual(marks(await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "reply", content: ".corpsd-53 看下" },
  { kind: "reply", content: "普通消息" },
])), [["张三"], null, ["张三"]], ".name 不提示但不解除闩锁");

// 闩锁按 room 记: 另一帖 (另一个 post id) 不受影响。
assert.deepEqual(marks(await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "post", content: "看下", post: "P-other" },
])), [["张三"], null], "另一帖的普通消息不受本帖闩锁影响");

// 同时 @ 别人与本机器人 → 明确点了我: 不提示 (且不闩锁)。
assert.deepEqual(marks(await runSeq(B, [
  { kind: "post", content: "@张三 @weSingapore 一起看下" },
  { kind: "reply", content: "看下" },
])), [null, null], "@别人 + @本机器人 → 不提示, 不闩锁");

console.log("channel mention filter ok");
