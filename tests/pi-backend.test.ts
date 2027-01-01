import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_BACKEND_DEFAULTS } from "../src/shared/cli-backends.js";
import { bindPiStateDir, encodePiProjectDir, normalizePi, piFindSession, piSessionForPane, piSessionsIn, recordPiPaneSession } from "../src/shared/pi.js";
import { piApprovalRequest, piBlockOf } from "../src/shared/pi-approval.js";
import { agentCli } from "../src/daemon/session/cli/index.js";

// Shapes taken from a real pi 1.12.0 session (~/.pi/agent/sessions on the mac test node).
const pi = CLI_BACKEND_DEFAULTS.pi;
assert.equal(pi.bin, "pi");
assert.equal(pi.effortFlag, "--thinking");
assert.equal(pi.systemPromptFlag, "--append-system-prompt");
assert.equal(encodePiProjectDir("/Users/zyy"), "--Users-zyy--");
assert.equal(encodePiProjectDir("/Users/zyy/develop/Guxi11/pi-research"), "--Users-zyy-develop-Guxi11-pi-research--");

assert.equal(normalizePi({ type: "session", version: 3, id: "s", cwd: "/x" }), null, "header is metadata");
assert.equal(normalizePi({ type: "model_change", id: "a", parentId: null, provider: "deepseek", modelId: "deepseek-flash" }), null);
assert.equal(normalizePi({ type: "message", id: "a", message: { role: "system", content: "", sections: {} } }), null, "prompt snapshots are not turns");

const user = normalizePi({ type: "message", id: "u1", parentId: "p", timestamp: "2026-12-31T14:45:04.163Z", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
assert.deepEqual(user, { uuid: "u1", parentUuid: "p", timestamp: "2026-12-31T14:45:04.163Z", type: "user", message: { role: "user", content: "hi" } });

const final = normalizePi({ type: "message", id: "a1", parentId: "u1", message: {
  role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Hi!" }], model: "deepseek-flash", thinkingLevel: "high",
  usage: { input: 1213, output: 10, cacheRead: 384, cacheWrite: 0 }, stopReason: "stop", responseId: "r1",
} });
assert.equal(final?.message?.stop_reason, "end_turn", "stop = hard turn end");
assert.equal(final?.effort, "high");
assert.deepEqual(final?.message?.content, [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Hi!" }]);
assert.deepEqual(final?.message?.usage, { input_tokens: 1213, output_tokens: 10, cache_read_input_tokens: 384, cache_creation_input_tokens: 0 });

const call = normalizePi({ type: "message", id: "a2", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }], stopReason: "toolUse", usage: {} } });
assert.equal(call?.message?.stop_reason, "tool_use", "toolUse is not a turn end");
assert.deepEqual(call?.message?.content, [{ type: "tool_use", id: "c1", name: "bash", input: { command: "ls" } }]);
const errored = normalizePi({ type: "message", id: "a3", message: { role: "assistant", content: [], stopReason: "error", usage: {} } });
assert.equal(errored?.message?.stop_reason, undefined, "error may be retried");
assert.equal(errored?.softTurnEnd, true);

const result = normalizePi({ type: "message", id: "t1", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "out" }], isError: false } });
assert.deepEqual(result?.message?.content, [{ type: "tool_result", tool_use_id: "c1", content: "out" }]);
assert.equal(pi.normalizeTranscriptLine({ type: "message", id: "x", message: { role: "custom", content: "ext" } }), null);

// Session files: `<ts>_<sid>.jsonl`; a `--session <path>` file falls back to its header id.
const root = mkdtempSync(join(tmpdir(), "corps-pi-"));
try {
  const dir = join(root, "sessions", "--tmp-w--");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "2026-12-31T17-46-01-619Z_11111111-2222.jsonl"), "");
  writeFileSync(join(dir, "explicit.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "01a2cd35", cwd: "/tmp/w" })}\n`);
  assert.deepEqual(piSessionsIn(dir).map((s) => s.sessionId).sort(), ["01a2cd35", "11111111-2222"]);
  assert.deepEqual(piFindSession(join(root, "sessions"), "11111111-2222"), [join(dir, "2026-12-31T17-46-01-619Z_11111111-2222.jsonl")]);
  assert.deepEqual(piFindSession(join(root, "missing"), "x"), []);

  const state = join(root, "state");
  const s = { sessionId: "sid", jsonlPath: "/j.jsonl", cwd: "/w", pane: "%7", startedAt: 1, pid: 42, busy: true };
  recordPiPaneSession(s, state);
  assert.deepEqual(piSessionForPane("%7", state), s);
  assert.equal(piSessionForPane("%8", state), undefined);
  recordPiPaneSession({ ...s, pane: "hl:x" }, state);
  assert.equal(piSessionForPane("hl:x", state), undefined, "only real tmux panes are mapped");

  // Adapter: the extension's agent_start / agent_settled flag is the busy verdict, only for a live pid + the bound transcript.
  bindPiStateDir(state);
  const cli = agentCli(pi);
  assert.equal(cli.idleFromTranscript!("/j.jsonl", "%7"), undefined, "pid 42 is not this test's process: no verdict");
  recordPiPaneSession({ ...s, pid: process.pid }, state);
  assert.equal(cli.idleFromTranscript!("/j.jsonl", "%7"), false, "busy");
  recordPiPaneSession({ ...s, pid: process.pid, busy: false }, state);
  assert.equal(cli.idleFromTranscript!("/j.jsonl", "%7"), true, "settled");
  assert.equal(cli.idleFromTranscript!("/other.jsonl", "%7"), undefined, "another transcript on the pane says nothing");
  assert.deepEqual([...cli.commandPids!({ commands: new Map([[1, "pi"], [2, "pip"], [3, "/x/pi"]]) })].sort(), [1, 3]);
  const plan = await cli.headless({ cfg: { wrc: { cwd: "/w", extraArgs: [] } } as never, log: {} as never, jsonlPath: "/j.jsonl", sessionId: "sid", text: "t", finalText: "t", images: [] });
  assert.ok(plan.ok && plan.args.join(" ").startsWith("-p t --session /j.jsonl -e ") && plan.args.includes("--append-system-prompt"));
} finally {
  rmSync(root, { recursive: true, force: true });
}

// Approval: pi built-ins are renamed into the Claude vocabulary the danger rules know.
const ctx = { sessionId: "sid", transcriptPath: "/j.jsonl", cwd: "/w", toolUseId: "c1" };
assert.deepEqual(piApprovalRequest("bash", { command: "sudo -n true" }, ctx), {
  session_id: "sid", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "sudo -n true" },
  tool_use_id: "c1", cwd: "/w", transcript_path: "/j.jsonl", cli_backend: "pi",
});
assert.deepEqual(piApprovalRequest("write", { path: "/a", content: "x" }, ctx).tool_input, { file_path: "/a", content: "x" });
assert.equal(piApprovalRequest("find", { pattern: "*.ts" }, ctx).tool_name, "Glob");
assert.equal(piApprovalRequest("mcp__corps__chat_say", {}, ctx).tool_name, "mcp__corps__chat_say", "MCP names already match");
assert.equal(piBlockOf({ decision: "allow" }), undefined);
assert.deepEqual(piBlockOf({ decision: "deny", reason: "no" }), { block: true, reason: "corps: no" });
assert.deepEqual(piBlockOf({ decision: "ask", reason: "ws_disconnected" }), { block: true, reason: "corps: ws_disconnected" }, "pi has no native prompt to fall back to");

console.log("pi backend: passed");
