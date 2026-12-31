// 终句一行规则 (系统提示层) + 终句指标。
import assert from "node:assert/strict";
import { FINAL_LINE_RULE, finalLineArgs, withFinalLine } from "../src/daemon/charter-blocks.js";
import { containment, finalTextStat } from "../src/shared/final-text.js";
import type { TurnItem } from "../src/shared/detail-store.js";

// 旗标: 有系统提示追加旗标才加, 没有 = 退化 (只靠宪章)。
assert.deepEqual(finalLineArgs({ systemPromptFlag: "--append-system-prompt" }), ["--append-system-prompt", FINAL_LINE_RULE]);
assert.deepEqual(finalLineArgs({}), []);
// codex: 宪章 + 规则; 没宪章 = 只有规则。
assert.equal(withFinalLine(undefined), FINAL_LINE_RULE);
assert.equal(withFinalLine("charter"), "charter\n\n" + FINAL_LINE_RULE);
// 措辞不绑死单个工具: chat_reply 与 chat_say 都点到。
assert.ok(FINAL_LINE_RULE.includes("chat_reply") && FINAL_LINE_RULE.includes("chat_say"));

const tu = (toolName: string, toolInput: unknown): TurnItem => ({ t: "tool_use", toolUseId: "x", toolName, toolInput, ts: 0 });
const tx = (body: string): TurnItem => ({ t: "text", body, ts: 0 });

// 没在 room 发言 = 不记。
assert.equal(finalTextStat([tu("Read", {}), tx("done")]), undefined);
// 发言后复述: 字数 + 包含度。
const reply = "已修复登录超时问题, commit abc1234, 单测全过";
const s = finalTextStat([tx("先看看"), tu("mcp__corps__chat_reply", { re: "a.1", text: reply }), tx(reply)])!;
assert.equal(s.fl, [...reply].length);
assert.equal(s.fc, 100);
// 一行状态: 短、几乎不重复。
const one = finalTextStat([tu("mcp__corps__chat_say", { text: reply }), tx("已交代 a.1 done")])!;
assert.ok(one.fl <= 20 && one.fc < 50, JSON.stringify(one));
// 终句 = 最后一次工具调用之后的文本 (发言后又调了别的工具也照算); 旧前缀 / notify 也认。
const late = finalTextStat([tu("mcp__wezard__notify", { markdown: "hello world" }), tx("mid"), tu("Bash", {}), tx("tail")])!;
assert.equal(late.fl, 4);
assert.equal(containment("", "x"), 0);
console.log("final-text ok");
