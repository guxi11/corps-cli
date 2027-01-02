// `corps audit errors`: transcript → 报错调用 → 分类 → 聚合 / 渲染。运行: npx tsx tests/tool-errors.test.ts
import assert from "node:assert/strict";
import { classify, errorsOfTranscript, groupErrors, renderErrorReport, type AuditRow } from "../src/shared/tool-errors.js";
import { parseErrorArgs } from "../src/cli/audit-errors.js";
import { createCorpsServer } from "../src/mcp/tools.js";

const names = new Set(["room", "room_read", "chat_reply", "peek_peer", "room_search"]);
const ts = "2027-01-02T01:00:00.000Z";
const use = (id: string, name: string, input: unknown) =>
  JSON.stringify({ type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id, name, input }] } });
const res = (id: string, content: unknown, isErr = true) =>
  JSON.stringify({ type: "user", timestamp: ts, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isErr, content }] } });

// 配对: tool_use 的名字 / 参数挂到 is_error 的结果上; 成功结果与无关行不出现。
const raw = [
  use("t1", "room", { room: "dm:x" }),
  res("t1", "<tool_use_error>Error: No such tool available: room</tool_use_error>"),
  use("t2", "mcp__corps__chat_reply", { re: "a.1", status: "done" }),
  res("t2", [{ type: "text", text: "chat_reply failed: status 只有 duty 的处理人能写; 这几条不归你 (或已关): a.1" }]),
  use("t3", "Bash", { command: "ls" }),
  res("t3", "ok", false),
  "not json {",
  res("orphan", "Exit code 1"),
].join("\n");
const rows = errorsOfTranscript(raw, "sid-1");
assert.equal(rows.length, 3, "two paired errors + one orphan result; success rows skipped");
assert.equal(rows[0]!.tool, "room");
assert.equal(rows[0]!.text, "Error: No such tool available: room", "<tool_use_error> shell stripped");
assert.match(rows[1]!.input, /"status":"done"/);
assert.equal(rows[1]!.text.startsWith("chat_reply failed"), true, "array content flattened");
assert.equal(rows[2]!.tool, "?", "unpaired result keeps an unknown tool");
assert.equal(errorsOfTranscript(raw, "s", true)[0]!.sub, true);

// 分类。
const k = (tool: string, text: string) => classify({ tool, text }, names).kind;
assert.equal(k("room", "Error: No such tool available: room"), "corps.short-name", "corps short name → short-name");
assert.match(classify({ tool: "room", text: "No such tool available: room" }, names).hint ?? "", /mcp__corps__<名字>/, "hint names the full spelling");
assert.equal(k("mcp__corps__room_activate", "No such tool available: mcp__corps__room_activate"), "corps.unknown-tool");
assert.equal(k("mcp__corps", "No such tool available: mcp__corps"), "corps.unknown-tool", "bare server name");
assert.equal(k("bash", "No such tool available: bash. Tool names are case-sensitive"), "other.no-such-tool");
assert.equal(k("mcp__corps__chat_reply", "chat_reply failed: status 只有 duty 的处理人能写; 这几条不归你"), "corps.reject.not-handler");
assert.equal(k("mcp__corps__chat_reply", "chat_reply failed: 短 id 3 认不出: 最近的投递记录里没有它"), "corps.reject.short-id");
assert.equal(k("mcp__corps__chat_say", "chat_say failed: 非成员: 先 room({room, with:[你自己]}) 申请入群"), "corps.reject.not-member");
assert.equal(k("mcp__corps__room_read", "room_read failed: 认不出这个 room: dm:1"), "corps.reject.unknown-room");
assert.equal(k("mcp__corps__chat_reply", "chat_reply failed: 一个新花样"), "corps.reject.other");
assert.equal(k("mcp__wezard__chat_ask", "MCP error -32602: Input validation error: Invalid arguments for tool chat_ask"), "corps.schema", "legacy server name counts as ours");
assert.equal(k("mcp__corps__config", "corps daemon connection lost mid-request via /x/daemon.sock"), "corps.daemon-down");
assert.equal(k("Bash", "PreToolUse:Bash hook error: corps: 你是这个群的领主, 这条 Bash 在写文件"), "corps.hook");
assert.equal(k("Bash", "PreToolUse:Bash hook error: [可信变更门] 需要 admin 确认"), "other.hook");
assert.equal(k("Bash", "Exit code 2"), "other.exit-code");
assert.equal(k("mcp__corps__peek_peer", "something odd"), "corps.tool-error");

// 聚合 + 渲染。
const mk = (kind: string, tool: string, member: string, sid: string, t: number, text = "x"): AuditRow =>
  ({ sid, ts: t, tool, input: "{}", text, member, verdict: classify({ tool, text: kind }, names) });
const audit = [
  mk("No such tool available: room", "room", ".a", "s1", 1),
  mk("No such tool available: room_read", "room_read", ".a", "s1", 3, "newest"),
  mk("No such tool available: room", "room", ".b", "s2", 2),
  mk("Exit code 1", "Bash", ".b", "s2", 4),
].map((r) => ({ ...r, text: r.text === "x" ? r.verdict.kind : r.text }));
const groups = groupErrors(audit);
assert.deepEqual(groups.map((g) => [g.kind, g.count]), [["corps.short-name", 3], ["other.exit-code", 1]], "sorted by count");
assert.deepEqual(groups[0]!.members, [[".a", 2], [".b", 1]]);
assert.equal(groups[0]!.sessions, 2);
assert.equal(groups[0]!.sample.text, "newest", "sample = most recent");
const md = renderErrorReport(groups, { window: "近 7d", scope: "全部成员", files: 2, all: false });
assert.match(md, /corps 相关 3 \/ 全部 4/);
assert.match(md, /`corps.short-name` \| 3 \| 2 \| \.a×2 \.b×1/);
assert.doesNotMatch(md, /other.exit-code/, "non-corps hidden without --all");
assert.match(renderErrorReport(groups, { window: "w", scope: "s", files: 1, all: true }), /other.exit-code/);
assert.match(renderErrorReport([], { window: "w", scope: "s", files: 0, all: false }), /没有 corps 相关的报错/);

// 参数。
assert.equal(parseErrorArgs(["--since", "12h"]).sinceMs, 12 * 3_600_000);
assert.equal(parseErrorArgs(["--member", ".x", "--all", "--json"]).member, ".x");
assert.throws(() => parseErrorArgs(["--since", "7 days"]), /认不出/);
assert.throws(() => parseErrorArgs(["bogus"]), /认不出参数/, "unknown args fail loudly, not read as a name");

// 短名全集从工具面本身取 (私有字段): SDK 升级改了字段名时这里先红。
const reg = Object.keys((createCorpsServer({ face: "all", aliases: true }) as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
for (const n of ["chat_reply", "room", "room_read", "delegate"]) assert.ok(reg.includes(n), `tool surface lists ${n}`);

console.log("tool-errors checks passed");
