// shared/cli-bg-tasks.ts: 从 transcript 折出没收到完成通知的后台任务, bg-lost 正文与账本去重。
import assert from "node:assert/strict";
import { bgLostText, openBgTasks, reportedBgIds } from "../src/shared/cli-bg-tasks.ts";

const ts = (min: number): string => new Date(Date.UTC(2027, 0, 1, 0, min)).toISOString();
const J = (o: unknown): string => JSON.stringify(o);
const use = (id: string, name: string, input: unknown, min: number): string =>
  J({ type: "assistant", timestamp: ts(min), message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, r: unknown, min: number): string =>
  J({ type: "user", timestamp: ts(min), toolUseResult: r, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const notif = (taskId: string) => `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>`;

const raw = [
  "{\"partial line from a tail read", // 尾读的残缺首行丢掉
  use("u1", "Bash", { command: "npm test", description: "全量单测", run_in_background: true }, 1),
  result("u1", { stdout: "", backgroundTaskId: "b1", backgroundOutputPath: "/tmp/b1.output" }, 1),
  use("u2", "Agent", { description: "查资料", run_in_background: true }, 2),
  result("u2", { isAsync: true, status: "async_launched", agentId: "a2", description: "查资料", outputFile: "/tmp/a2.output" }, 2),
  use("u3", "Monitor", { command: "until [ -s x ]; do sleep 3; done", description: "等 x" }, 3),
  result("u3", { taskId: "m3", timeoutMs: 420000, persistent: false }, 3),
  use("u4", "Bash", { command: "sleep 999" }, 4),
  result("u4", { stdout: "", backgroundTaskId: "b4", backgroundOutputPath: "/tmp/b4.output", timedOutAfterMs: 120000 }, 4),
  use("u5", "Bash", { command: "make" }, 5),
  result("u5", { stdout: "done" }, 5), // 前台命令不是后台任务
  // b1 的完成通知: 新版排队行 + 附件 (重复无害)
  J({ type: "queue-operation", operation: "enqueue", timestamp: ts(6), content: notif("b1") }),
  J({ type: "attachment", timestamp: ts(6), attachment: { type: "queued_command", prompt: notif("b1") } }),
  // a2 的完成通知: 老版本 user 纯文本
  J({ type: "user", timestamp: ts(7), message: { role: "user", content: `${notif("a2")}\n` } }),
  // tool_result 里引用的通知原文不是通知 (grep 过 transcript 的会话)
  J({ type: "user", timestamp: ts(8), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "u9", content: notif("b4") }] } }),
  // TaskStop 停掉 m3
  use("u6", "TaskStop", { task_id: "m3" }, 9),
].join("\n");

const open = openBgTasks(raw);
assert.deepEqual(open.map((t) => t.id), ["b4"], "收到通知的 (b1 排队行 / a2 老格式) 与 TaskStop 掉的 (m3) 都关了; tool_result 里引用的通知不算");
assert.equal(open[0]!.kind, "bash");
assert.equal(open[0]!.label, "sleep 999", "没有 description 用命令");
assert.equal(open[0]!.outputFile, "/tmp/b4.output");
assert.equal(open[0]!.at, Date.parse(ts(4)));

const all = openBgTasks(raw.split("\n").slice(0, 8).join("\n"));
assert.deepEqual(all.map((t) => [t.id, t.kind, t.label]), [["b1", "bash", "全量单测"], ["a2", "agent", "查资料"], ["m3", "monitor", "等 x"]], "三种起法都认");
assert.deepEqual(openBgTasks(""), []);
assert.deepEqual(openBgTasks("not json\n{}"), []);

const now = Date.parse(ts(64));
const text = bgLostText("8721cc26.1", all, now, (p) => (p === "/tmp/b1.output" ? { size: 120, mtimeMs: Date.parse(ts(62)) } : undefined));
assert.match(text, /不会再来了/);
assert.match(text, /^- bash b1 · 全量单测 · 起于 63 分钟前 · 输出 \/tmp\/b1\.output \(120 字节, 最后写入 2 分钟前\)$/m);
assert.match(text, /^- agent a2 · 查资料 · 起于 62 分钟前 · 输出 \/tmp\/a2\.output \(文件已不在\)$/m);
assert.match(text, /^- monitor m3 · 等 x · 起于 61 分钟前$/m);
assert.match(text, /8721cc26\.1/);
assert.deepEqual([...reportedBgIds([text, "无关的行\n- 不是清单"])].sort(), ["a2", "b1", "m3"], "正文清单能读回 id (账本去重)");

console.log("cli-bg-tasks ok");
