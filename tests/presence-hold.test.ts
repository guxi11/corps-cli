// TTY 在场检测: 人坐在 pane 前就先别把审批卡推手机 (approval.presenceHoldSec)。
// 纯解析 / 判定 + holdWhilePresent 状态机 + 接进 makeApproveHandler 的端到端 (卡延迟 / 走开立刻推 / 掉线不推 / 关 = 立即)。
// 运行: CORPS_HOME=$(mktemp -d) npx tsx tests/presence-hold.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { WSClient } from "@wecom/aibot-node-sdk";
import { ConfigSchema } from "../src/shared/config.js";
import { daemonRequest } from "../src/shared/daemon-client.js";
import { installApprovalEventListener, makeApproveHandler } from "../src/daemon/approval.js";
import { holdWhilePresent, humanPresent, latestClientActivity, parsePaneView } from "../src/shared/tty-presence.js";

// ── ① 纯解析 / 判定 ──
{
  assert.deepEqual(parsePaneView("1 1 1 corps-main\n"), { attached: 1, windowActive: true, paneActive: true, session: "corps-main" });
  assert.equal(parsePaneView("garbage"), undefined);
  assert.equal(parsePaneView("1 2 1 s"), undefined, "window_active 只认 0 / 1");
  assert.equal(latestClientActivity("1700000000\n1700000100\n"), 1700000100, "多个 client 取最近");
  assert.equal(latestClientActivity(""), undefined, "没有 client");
  const v = parsePaneView("1 1 1 s");
  assert.equal(humanPresent(v, 1000, 1010, 15), true, "10s 前操作过 + attach + 当前 pane = 在场");
  assert.equal(humanPresent(v, 1000, 1016, 15), false, "attach 着但人走开 (活动过老) = 不在场");
  assert.equal(humanPresent(v, undefined, 1010, 15), false, "读不出活动 = 不在场");
  assert.equal(humanPresent(parsePaneView("0 1 1 s"), 1000, 1001, 15), false, "没 attach");
  assert.equal(humanPresent(parsePaneView("1 0 1 s"), 1000, 1001, 15), false, "window 不是当前");
  assert.equal(humanPresent(parsePaneView("1 1 0 s"), 1000, 1001, 15), false, "pane 不是当前");
  assert.equal(humanPresent(undefined, 1000, 1001, 15), false);
}

// ── ② holdWhilePresent 状态机 ──
{
  const run = async (o: { holdSec: number; present: () => boolean | Promise<boolean>; settled?: () => boolean }) => {
    const slept: number[] = [];
    const end = await holdWhilePresent({ holdSec: o.holdSec, present: async () => o.present(), settled: o.settled ?? (() => false), sleep: async (ms) => { slept.push(ms); } });
    return { end, ticks: slept.length };
  };
  assert.deepEqual(await run({ holdSec: 0, present: () => true }), { end: "off", ticks: 0 }, "0 = 关");
  assert.deepEqual(await run({ holdSec: 5, present: () => false }), { end: "away", ticks: 0 }, "起手不在场 = 一秒都不等");
  assert.deepEqual(await run({ holdSec: 3, present: () => true }), { end: "elapsed", ticks: 3 }, "一直在场 = 等满");
  let n = 0;
  assert.deepEqual(await run({ holdSec: 10, present: () => ++n <= 3 }), { end: "away", ticks: 3 }, "中途走开 = 立刻放行");
  let k = 0;
  assert.deepEqual(await run({ holdSec: 10, present: () => true, settled: () => ++k > 2 }), { end: "settled", ticks: 2 }, "请求被了结 = 立刻结束");
  assert.deepEqual(await run({ holdSec: 10, present: () => true, settled: () => true }), { end: "settled", ticks: 0 }, "进门前就了结");
  assert.deepEqual(await run({ holdSec: 4, present: () => { throw new Error("tmux down"); } }), { end: "away", ticks: 0 }, "探针出错 = 不在场, 不挡卡");
}

// ── ③ 接进审批 handler ──
const log = pino({ level: "silent" });
const mkCfg = (presenceHoldSec: number) => ConfigSchema.parse({
  bot: { botId: "test", secret: "test" }, defaultChat: "user:tester",
  approval: { mode: "all", matcher: ".*", batchCoalesceMs: 0, longPollSec: 5, fallbackOnError: "ask", presenceHoldSec },
});
assert.equal(ConfigSchema.parse({}).approval.presenceHoldSec, 15, "缺省 15s");
assert.throws(() => mkCfg(301), "上限 300");

class Client extends EventEmitter {
  isConnected = true;
  sent: Array<{ type: string }> = [];
  async sendMessage(_t: string, message: any): Promise<unknown> {
    this.sent.push({ type: message.msgtype });
    const card = message.template_card;
    if (!card) return {};
    const deny = card.button_list?.find((b: any) => b.key.includes("deny"));
    setImmediate(() => this.emit("event.template_card_event", {
      headers: { req_id: "click" },
      body: { from: { userid: "tester" }, event: { template_card_event: { event_key: deny.key, task_id: card.task_id } } },
    }));
    return {};
  }
  async updateTemplateCard(): Promise<void> {}
}

const root = mkdtempSync(join(tmpdir(), "corps-presence-"));
const boot = async (presenceHoldSec: number, probe: (sid: string, within: number) => Promise<boolean>, gate?: () => Promise<void>) => {
  const client = new Client();
  const cfg = mkCfg(presenceHoldSec);
  installApprovalEventListener(client as unknown as WSClient, log, cfg);
  const ticks: number[] = [];
  const handler = makeApproveHandler({
    cfg, log, client: client as unknown as WSClient, getMirrorTarget: () => "user:tester#presence",
    humanAtTerminal: probe,
    sleep: async (ms) => { ticks.push(ms); await gate?.(); },
  });
  const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
  const sock = join(root, Math.random().toString(36).slice(2) + ".sock");
  await new Promise<void>((r) => server.listen(sock, r));
  return { client, ticks, sock, close: () => new Promise<void>((r) => server.close(() => r())) };
};
const cards = (c: Client) => c.sent.filter((s) => s.type === "template_card").length;
let seq = 0;
const approve = async (sock: string) =>
  (await daemonRequest("POST", "/approve", { socketPath: sock, body: { session_id: "s" + ++seq, cwd: root, tool_name: "Bash", tool_input: { command: "ls" } }, timeoutMs: 8000 })).json as { decision: string };

try {
  // 人一直在 → 等满 3 个 tick 再出卡, 卡出来照常被点 (hook 一直挂着, 没丢)。
  { const probed: Array<[string, number]> = [];
    const t = await boot(3, async (sid, w) => { probed.push([sid, w]); return true; });
    assert.equal((await approve(t.sock)).decision, "deny", "延迟后卡照常出、被点");
    assert.equal(t.ticks.filter((x) => x === 1000).length, 3, "等满 3 个 1s tick");
    assert.equal(cards(t.client), 1);
    assert.equal(probed[0]![1], 3, "活动窗 = presenceHoldSec");
    await t.close(); }
  // 人走开 → 立刻推。
  { let n = 0;
    const t = await boot(10, async () => ++n <= 2);
    assert.equal((await approve(t.sock)).decision, "deny");
    assert.equal(t.ticks.filter((x) => x === 1000).length, 2, "第 3 次探针发现走开, 提前结束");
    assert.equal(cards(t.client), 1);
    await t.close(); }
  // 不在场 → 零延迟。
  { const t = await boot(10, async () => false);
    await approve(t.sock);
    assert.equal(t.ticks.length, 0, "不在场不等");
    assert.equal(cards(t.client), 1);
    await t.close(); }
  // 关 (0) → 不探针不等待。
  { let probed = 0;
    const t = await boot(0, async () => { probed++; return true; });
    await approve(t.sock);
    assert.equal(probed, 0, "0 = 关, 连 tmux 都不问");
    assert.equal(t.ticks.length, 0);
    assert.equal(cards(t.client), 1);
    await t.close(); }
  // 延迟期间 hook 掉线 (人在终端 Esc) → 卡不推。
  { let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let inHold!: () => void;
    const held = new Promise<void>((r) => { inHold = r; });
    const t = await boot(30, async () => true, async () => { inHold(); await gate; });
    const req = request({ socketPath: t.sock, path: "/approve", method: "POST", headers: { "content-type": "application/json" } });
    req.on("error", () => undefined);
    req.end(JSON.stringify({ session_id: "s-gone", cwd: root, tool_name: "Bash", tool_input: { command: "ls" } }));
    await held;
    req.destroy();                                   // hook 的 curl 被杀
    await new Promise((r) => setTimeout(r, 50));     // 让 server 侧看见 close
    release();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(cards(t.client), 0, "掉线的请求没人等, 不推一张死按钮");
    await t.close(); }
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log("presence-hold checks passed");
