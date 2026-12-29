// 真 startMirror + 假 tmux (tests/support/fake-tmux.ts, 按格式 / 子命令分答) 对两条此前没有测试的逻辑:
//   · paneAliveFor: pane 在但前台是 shell (CLI 被杀 / 退出) = 冷会话, room 泵据此直接 --resume 重生, 而不是永远「目标忙」
//   · usageOnPane: 只在「会话闲 + 输入框是空的」时才在 pane 里发 /usage; 忙 / 输入框有草稿 → ok:false 且一个键都不发
// 运行: npx tsx tests/pane-status.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pino from "pino";
import { installFakeTmux } from "./support/fake-tmux.js";
import { ConfigSchema } from "../src/shared/config.js";
import { bindCliBackends } from "../src/shared/cli-backends.js";

const tmux = installFakeTmux();
const { loadMirrorStore } = await import("../src/daemon/mirror-store.js");
const { startMirror } = await import("../src/daemon/mirror-bridge.js");
const approvalFlows = await import("../src/daemon/approval.js");
const { NO_IDENTITY } = await import("../src/daemon/session/types.js");
const { FakeWecomClient } = await import("./support/fake-wecom-client.js");

const root = mkdtempSync(join(tmpdir(), "pane-status-"));
const cfg = ConfigSchema.parse({ bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(root, "state") }, wrc: { allowFrom: ["user:tester"], cwd: root } });
bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
const noTransport = { of: () => undefined, byId: () => undefined, send: async () => ({ ok: true }), sendCard: async () => ({ ok: true }) };
const bridge = startMirror({ cfg, log: pino({ level: "silent" }), client: new FakeWecomClient().asClient(), transports: noTransport as never, store: loadMirrorStore(join(root, "store.json")), approvalFlows, identity: NO_IDENTITY } as never);
const sessionId = "sid-pane-status";
const jsonlPath = join(root, ".claude", "projects", root.replace(/[/.]/g, "-"), `${sessionId}.jsonl`);
mkdirSync(dirname(jsonlPath), { recursive: true });
writeFileSync(jsonlPath, "");
assert.ok(bridge.attach({ sessionId, jsonlPath, target: "user:tester", tmuxPane: "%live", tmuxSession: "s", cwd: root }).ok);

// ── paneAliveFor ──
tmux.screen({ paneId: "%live", command: "claude\n" });
assert.equal(await bridge.paneAliveFor("user:tester"), true, "前台是 CLI: 活");
for (const shell of ["zsh", "bash", "-bash", "fish", "sh"]) {
  tmux.screen({ command: `${shell}\n` });
  assert.equal(await bridge.paneAliveFor("user:tester"), false, `前台是 ${shell}: CLI 已退出, 算冷会话`);
}
tmux.screen({ command: "node\n" });
assert.equal(await bridge.paneAliveFor("user:tester"), true, "前台是 node (CLI 的宿主进程名): 活");
tmux.screen({ paneId: "" });
assert.equal(await bridge.paneAliveFor("user:tester"), false, "pane 不在 (#{pane_id} 空答): 否");
tmux.screen({ paneId: "%live" });
assert.equal(await bridge.paneAliveFor("user:nobody"), false, "没有绑定: 否");

// ── isBusy: session log 优先, pane 截屏只作兜底 ──
tmux.screen({ capture: "● previous answer\n\n────────────────────────────\n❯ \n────────────────────────────\n  ? for shortcuts\n" });
const toolUse = { parentUuid: "u0", isSidechain: false, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "sleep 10" } }] }, timestamp: new Date().toISOString() };
const toolResult = { parentUuid: "u0", isSidechain: false, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] }, timestamp: new Date().toISOString() };
writeFileSync(jsonlPath, JSON.stringify(toolUse) + "\n");
assert.equal(await bridge.isBusy("user:tester"), true, "transcript 悬着 tool_use: 工具在跑 = 忙 (即使 pane 截屏没有任何 spinner)");
writeFileSync(jsonlPath, JSON.stringify(toolUse) + "\n" + JSON.stringify(toolResult) + "\n");
assert.equal(await bridge.isBusy("user:tester"), false, "tool_result 已落盘: 不忙");
tmux.screen({ command: "zsh\n" });
writeFileSync(jsonlPath, JSON.stringify(toolUse) + "\n");
assert.equal(await bridge.isBusy("user:tester"), false, "前台是 shell: 旧进程留下的悬空调用不算忙");
tmux.screen({ command: "claude\n" });
writeFileSync(jsonlPath, "");
tmux.screen({ capture: "● previous answer\n\n────────────────────────────\n❯ \n────────────────────────────\n  ? for shortcuts\n✻ Working… (12m 31s · esc to interrupt)\n" });
assert.equal(await bridge.isBusy("user:tester"), true, "pane 兜底: spinner 脚注也判忙");

// ── usageOnPane ──
const sendKeys = (): string[][] => tmux.calls().filter((c) => c[0] === "send-keys");
const composer = (body: string) => `● previous answer\n\n────────────────────────────\n❯ ${body}\n────────────────────────────\n  ? for shortcuts`;
tmux.screen({ command: "claude\n" });

tmux.screen({ capture: `${composer("")}\n✻ Working… (12m 31s · esc to interrupt)\n` });
const busy = await bridge.usageOnPane("user:tester");
assert.deepEqual(busy, { ok: false, reason: "当前会话正忙" }, "忙: 不碰输入框");
assert.deepEqual(sendKeys(), [], "忙时一个键都不发");

tmux.screen({ capture: composer("half-typed draft") });
const draft = await bridge.usageOnPane("user:tester");
assert.equal(draft.ok, false);
assert.match((draft as { reason: string }).reason, /输入框里有未提交的内容/, "输入框有草稿: 不吞人没发出的话");
assert.deepEqual(sendKeys(), [], "有草稿时不发 /usage, 也不 C-u 清掉它");

assert.deepEqual(await bridge.usageOnPane("user:nobody"), { ok: false, reason: "当前聊天没有绑定会话" });

bridge.shutdown();
tmux.dispose();
console.log("pane-status: paneAliveFor (shell 前台 = 冷) · usageOnPane (忙 / 草稿 → ok:false 且不发键) 全过");
process.exit(0);
