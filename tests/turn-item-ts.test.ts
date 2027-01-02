// turn 步骤的时刻 = transcript 行自带的落盘时刻, 不是 tail 读到它的时刻。
// 回归: tail 总比 CLI 晚读到一行 (轮询 + 批量), 按读到的时刻记, 写下气泡的那次 chat_reply 就晚于账本行本身,
// chat detail 按时刻把过程块插进消息流时, 它落到自己写下的气泡下面 (z 2027-01-02 截图)。
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { startMirrorTail } from "../src/daemon/mirror-bridge.js";
import type { RenderItem } from "../src/daemon/session/transcript.js";
import { initDetailPersistence } from "../src/daemon/detail.js";
import { bindCliBackends } from "../src/shared/cli-backends.js";
import type { TurnItem } from "../src/shared/detail-store.js";
import { procWindowsOf } from "../src/shared/turn-digest.js";

const root = mkdtempSync(join(tmpdir(), "corps-turn-item-ts-"));
try {
  const transcript = join(root, "session.jsonl");
  writeFileSync(transcript, "");
  bindCliBackends({ defaultCli: "claude", projectsDirOverride: root });
  initDetailPersistence(join(root, "state"));   // 认得已见过的 tool_use, 回包不走「孤儿补调用」
  const items: RenderItem[] = [];
  const tail = startMirrorTail({
    jsonlPath: transcript, sessionId: "s", target: "user:test#ts", log: pino({ level: "silent" }),
    includeUser: false, includeTools: true, includeToolResults: true,
    toolResultMaxChars: 100, toolUseInlineMaxChars: 100,
    isOwnInject: () => false, detailUrlFor: () => "",
    onItem: (item) => { items.push(item); },
  });
  // 真实一轮的时刻 (见 ~/.corps 里 6192af87.3 那一行): 话 27.251 → chat_reply 28.890 → 账本行 29.142 → 回包 29.159; tail 29.24x 才读到。
  const T = Date.parse("2027-01-02T01:26:27.251Z");
  const at = (ms: number) => new Date(T + ms).toISOString();
  const rowAt = T + 1891;
  const lines = [
    { type: "assistant", timestamp: at(0), message: { role: "assistant", id: "m1", stop_reason: "tool_use", content: [{ type: "text", text: "正在交代结果" }] } },
    { type: "assistant", timestamp: at(1639), message: { role: "assistant", id: "m1", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu1", name: "mcp__corps__chat_reply", input: { re: "6192af87.1", text: "没有自动降级" } }] } },
    { type: "user", timestamp: at(1908), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: [{ type: "text", text: '{"ok":true,"id":"6192af87.3"}' }] }] } },
  ];
  // 一次性写完再读: 模拟 tail 晚到、三行同一批读到。
  appendFileSync(transcript, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  tail.drain();
  tail.stop();

  const tsOf = (k: RenderItem["kind"]) => items.filter((i) => i.kind === k).map((i) => ("ts" in i ? i.ts : undefined));
  assert.deepEqual(tsOf("text"), [T], "text 带它那一行的时刻");
  assert.deepEqual(tsOf("tool_use"), [T + 1639], "tool_use 带它那一行的时刻");
  assert.deepEqual(tsOf("tool_result"), [T + 1908], "tool_result 带它那一行的时刻");

  // brief presenter 按这些时刻记 turn item (缺了才退回 Date.now): 过程段整个早于它写下的那一行。
  const turn: TurnItem[] = items.flatMap((i): TurnItem[] =>
    i.kind === "text" ? [{ t: "text", body: i.body, ts: i.ts! }]
      : i.kind === "tool_use" ? i.calls.map((c) => ({ t: "tool_use" as const, toolUseId: c.toolUseId, toolName: c.name, toolInput: c.input, ts: i.ts! }))
        : i.kind === "tool_result" ? [{ t: "tool_result", toolUseId: i.toolUseId, body: i.full, ts: i.ts! }] : []);
  const [w] = procWindowsOf(turn);
  assert.ok(w, "说了话再发话 = 一段过程");
  assert.ok(w.from < rowAt && w.to! < rowAt, `过程段 [${w.from}, ${w.to}] 必须早于它写下的气泡 ${rowAt}`);

  // 没有 timestamp 的行 (老后端 / 归一化丢了) 不带 ts, 由记账处退回读到的时刻。
  const n0 = items.length;
  const tail2 = startMirrorTail({
    jsonlPath: transcript, sessionId: "s", target: "user:test#ts", log: pino({ level: "silent" }),
    includeUser: false, includeTools: true, includeToolResults: true,
    toolResultMaxChars: 100, toolUseInlineMaxChars: 100,
    isOwnInject: () => false, detailUrlFor: () => "",
    onItem: (item) => { items.push(item); },
  });
  appendFileSync(transcript, JSON.stringify({ type: "assistant", message: { role: "assistant", id: "m2", stop_reason: "end_turn", content: [{ type: "text", text: "收尾" }] } }) + "\n");
  tail2.drain();
  tail2.stop();
  const late = items.slice(n0).find((i) => i.kind === "text");
  assert.ok(late && !("ts" in late && late.ts !== undefined), "读不出时刻就不带 ts");
  console.log("turn-item-ts ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
