// corps 工具精简视图: room id → #hash8, 成功回包压一行, 失败 / 不认识的回包不出摘要, 别的工具不碰。
import assert from "node:assert/strict";
import { briefOfTool } from "../src/shared/tool-brief.js";
import { roomHash } from "../src/shared/room.js";

const R = "web:~ZmVpc2h1Om91XzUwNjJjMDUyNTIyZjMzNmU3YjMwYmYxMTQ5NjEwNjg5|wa7c319cf5ced";
const h = "#" + roomHash(R);

const rm = briefOfTool("mcp__corps__room", { room: R, title: "等待态判定与改黄色" },
  JSON.stringify({ ok: true, room: R, steps: [{ name: { ok: true, room: R, name: "等待态判定与改黄色", changed: true, messageId: "08147400.3" } }] }));
assert.equal(rm?.input.room, h);
assert.equal(rm?.output, "改名「等待态判定与改黄色」 ✓");

const fail = briefOfTool("mcp__corps__room", { room: R, title: "x" }, JSON.stringify({ ok: false, reason: "无权" }));
assert.equal(fail?.output, undefined, "失败回包不出摘要 (前端展示原文)");

const sp = briefOfTool("mcp__corps__spawn", { tier: "standard" }, JSON.stringify({ ok: true, name: "KatePrice0", tier: "standard", model: "sonnet", queued: true, event: "83f1062f.1" }));
assert.equal(sp?.output, "已起 .KatePrice0 · standard · sonnet · 排队中 ✓");

const say = briefOfTool("mcp__corps__chat_say", { room: "dm:a|b" }, JSON.stringify({ ok: true, room: "dm:a|b", id: "54462462.3", woke: ["X"] }));
assert.equal(say?.output, "已发 54462462.3 · 唤醒 .X ✓");
assert.equal(briefOfTool("mcp__corps__chat_reply", { re: "1.1" }, JSON.stringify({ ok: true, id: "1f154b71.14", woke: [] }))?.output, "已回 1f154b71.14 ✓");

assert.equal(briefOfTool("mcp__corps__wizard_roster", {}, "{}"), undefined, "别的 corps 工具不碰");
assert.equal(briefOfTool("mcp__other__room", {}, "{}"), undefined, "别人的 MCP 不碰");
assert.equal(briefOfTool("Bash", { command: "ls" }, "x"), undefined);
console.log("tool-brief ok");
