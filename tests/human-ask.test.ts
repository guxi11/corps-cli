// 欠人的提问: 首发前缀 (humanAskHead) 与催办行 (humanRemindText) 的纯函数断言。
import assert from "node:assert/strict";
import { humanAskHead, humanAsked, humanRemindText, waited } from "../src/shared/human-ask.js";
import type { Who } from "../src/shared/room.js";
import { displayUser } from "../src/shared/user-names.js";

const wiz: Who = { kind: "wizard", id: "u1" }, ann: Who = { kind: "human", id: "ou_ann" }, sys = { kind: "system", id: "corps" } as unknown as Who;
const name = (w: Who): string => (w.id === "ou_ann" ? "安安" : w.id);

// 首发前缀: 人名下的 need / ask 才有; 账本正文不动 (只返回前缀)
assert.equal(humanAskHead({ kind: "reply", status: "need", author: wiz, to: [ann] }, name), "🙋 需要你处理 @安安\n");
assert.equal(humanAskHead({ kind: "ask", author: wiz, to: [ann] }, name), "🙋 需要你处理 @安安\n");
assert.equal(humanAskHead({ kind: "task", author: wiz, to: [wiz, ann] }, name), "🙋 需要你处理 @安安\n", "只 @ 人, 不 @ wizard");
assert.equal(humanAskHead({ kind: "reply", status: "done", author: wiz, to: [ann] }, name), "", "done 不是提问");
assert.equal(humanAskHead({ kind: "reply", status: "progress", author: wiz, to: [ann] }, name), "");
assert.equal(humanAskHead({ kind: "ask", author: wiz, to: [wiz] }, name), "", "问 wizard 不加");
assert.equal(humanAskHead({ kind: "reply", status: "need", author: ann, to: [wiz] }, name), "", "人发的不加");
assert.equal(humanAskHead({ kind: "say", author: sys, to: [ann] }, name), "");
assert.deepEqual(humanAsked({ kind: "reply", status: "need", author: wiz }), []);

// 已等多久
assert.equal(waited(5), "5 分钟");
assert.equal(waited(120), "2 小时");
assert.equal(waited(130), "2 小时 10 分钟");

// 催办行: @ 人 · 提问人 · 一句话题 (不是第一行) · 已等 · 回复指引
const long = "请在 Mac 终端执行: git push origin 4cf58d4:main。\n后面是一大段背景……";
const t = humanRemindText({ holder: "安安", asker: ".lisct-9", msg: "650bdd14.8", text: long, minutes: 120, reminds: 1 });
assert.match(t, /^\[corps\] ⏰ @安安 第 1 次提醒 · \.lisct-9 在等你处理: 「请在 Mac 终端执行/);
assert.ok(t.includes("(650bdd14.8)") && t.includes("已等 2 小时") && t.includes("直接回复这条消息即可"));
assert.ok(!t.includes("后面是一大段"), "只取一句话题");
assert.ok(!t.includes("不再催"));
const last = humanRemindText({ holder: "安安", asker: ".x", msg: "m1", text: "", minutes: 30, reminds: 3, final: true, where: "主群" });
assert.ok(last.includes("(无正文)") && last.includes("m1, 在 主群") && last.includes("已等 30 分钟") && last.includes("最后一次提醒, 之后不再催"));

// 昵称解析 (daemon 里 roomNameOf 对人就是 displayUser): 设了名用名字, 没设回落 userid
{
  const table = { ou_ann: "安安" };
  const nick = (w: Who): string => displayUser(table, w.id);
  assert.equal(humanAskHead({ kind: "reply", status: "need", author: wiz, to: [ann] }, nick), "🙋 需要你处理 @安安\n");
  const bob: Who = { kind: "human", id: "feishu:ou_bob" };
  assert.equal(humanAskHead({ kind: "ask", author: wiz, to: [ann, bob] }, nick), "🙋 需要你处理 @安安 @feishu:ou_bob\n", "无昵称回落 userid");
  assert.ok(humanRemindText({ holder: nick(ann), asker: ".x", msg: "m", text: "确认一下", minutes: 90, reminds: 1 }).includes("@安安 第 1 次提醒"));
  assert.ok(humanRemindText({ holder: nick(bob), asker: ".x", msg: "m", text: "确认一下", minutes: 90, reminds: 1 }).includes("@feishu:ou_bob 第 1 次提醒"));
}

console.log("human-ask ok");
