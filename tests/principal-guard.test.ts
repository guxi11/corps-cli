// 按人降权: daemon/principal-guard.ts (纯判定) + /approve 手闸接线。
// 运行: CORPS_HOME=$(mktemp -d) npx tsx tests/principal-guard.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { WSClient } from "@wecom/aibot-node-sdk";
import { ConfigSchema } from "../src/shared/config.js";
import { daemonRequest } from "../src/shared/daemon-client.js";
import { makeApproveHandler } from "../src/daemon/approval.js";
import { principalGuard, tierOf } from "../src/daemon/principal-guard.js";
import { planSet } from "../src/daemon/config-api.js";

// 隔离状态目录: 否则本机 ~/.corps/secrets.json 的 transports.accounts.* 会叠进 loadConfig, 让 planSet 的校验误报
process.env.CORPS_HOME ??= mkdtempSync(join(tmpdir(), "pg-home-"));

let failed = 0;
const t = (name: string, fn: () => void | Promise<void>): Promise<void> =>
  Promise.resolve().then(fn).then(() => console.log(`ok    ${name}`), (e) => { failed++; console.error(`FAIL  ${name}: ${(e as Error).message}`); });

const policy = (o: Record<string, unknown> = {}) => ConfigSchema.shape.chatPolicy.parse({ c: o }).c as Parameters<typeof tierOf>[0];
const ro = policy({ principals: { zhangsan: { tier: "readonly" }, "feishu:ou_x": { tier: "readonly" }, lisi: { tier: "full" } } });
const g = (p: typeof ro, speaker: string | undefined, toolName: string, toolInput: unknown = {}) =>
  principalGuard({ policy: p, speaker, chat: "c", toolName, toolInput });

// ── 纯判定 ──
await t("缺省 (没配) = full, 什么都不拦", () => {
  assert.equal(g(policy(), "user:zhangsan", "Edit"), undefined);
  assert.equal(g(policy(), undefined, "Bash", { command: "rm -rf x" }), undefined);
});
await t("键 zhangsan 与 user:zhangsan 两种写法都认, 命名空间 id 原样", () => {
  assert.equal(tierOf(ro, "user:zhangsan").tier, "readonly");
  assert.equal(tierOf(ro, "zhangsan").tier, "readonly");
  assert.equal(tierOf(ro, "user:feishu:ou_x").tier, "readonly");
  assert.equal(tierOf(ro, "user:lisi").tier, "full");
});
await t("readonly: 写 / 删 / 执行类拒, reason 写明是谁与哪个键", () => {
  for (const [n, i] of [["Edit", {}], ["Write", {}], ["MultiEdit", {}], ["NotebookEdit", {}], ["Agent", {}], ["Task", {}], ["Bash", { command: "rm -rf x" }], ["Bash", { command: "npm test" }], ["Bash", { command: "echo x > f" }], ["mcp__github__create_issue", {}], ["mcp__corps__config_set", {}], ["mcp__corps__set_workspace", {}]] as const) {
    const r = g(ro, "user:zhangsan", n, i);
    assert.ok(r, `${n} ${JSON.stringify(i)} 应拒`);
    assert.match(r.reason, /user:zhangsan/);
    assert.match(r.reason, /chatPolicy\.c\.principals/);
  }
});
await t("readonly: 读与协作照常", () => {
  for (const [n, i] of [["Read", {}], ["Grep", {}], ["Glob", {}], ["Bash", { command: "cat a | head" }], ["Bash", { command: "git status" }], ["WebFetch", {}], ["WebSearch", {}], ["mcp__corps__chat_reply", {}], ["mcp__corps__delegate", {}], ["ToolSearch", {}]] as const)
    assert.equal(g(ro, "user:zhangsan", n, i), undefined, `${n} ${JSON.stringify(i)} 应放行`);
});
await t("REPL (CodeBuddy): 写文件拒, 只读 + corps 调用放行", () => {
  assert.ok(g(ro, "user:zhangsan", "REPL", { code: 'await Edit({file_path:"a"})' }));
  assert.equal(g(ro, "user:zhangsan", "REPL", { code: 'await Read({file_path:"a"}); await mcp.corps.chat_reply({})' }), undefined);
});
await t("full 的人不受限", () => assert.equal(g(ro, "user:lisi", "Edit"), undefined));
await t("没单独配档的人 / 认不出说话人: 吃 principalTier, 不放宽", () => {
  const strict = policy({ principalTier: "readonly", principals: { lisi: { tier: "full" } } });
  assert.match(g(strict, "user:wangwu", "Edit")!.reason, /缺省档是 readonly/);
  assert.match(g(strict, undefined, "Edit")!.reason, /认不出说话人/);
  assert.equal(g(strict, "user:lisi", "Edit"), undefined);
  assert.equal(g(ro, undefined, "Edit"), undefined, "缺省 full 的群里认不出说话人 = 放行 (没配 = 行为不变)");
});
await t("schema: tier 缺省 full, 非法值拒", () => {
  assert.equal(policy({ principals: { a: {} } }).principals!.a!.tier, "full");
  assert.throws(() => policy({ principals: { a: { tier: "root" } } }));
});

// ── 放权项: 改档位本身要人点卡 (wizard 不能给自己 / 别人偷偷升档) ──
await t("config_set 改 principals / principalTier = card 门控, 改 stewardBudget 仍是直改", () => {
  const c = ConfigSchema.parse({ chatPolicy: { "chat:wr1": { principals: { zhangsan: { tier: "readonly" } } } } });
  const gateOf = (path: string, value: unknown) => { const r = planSet(c, "/dev/null", { path, value, dryRun: true }); assert.ok("gate" in r, JSON.stringify(r)); return (r as { gate: string }).gate; };
  assert.equal(gateOf("chatPolicy.chat:wr1.principals.zhangsan.tier", "full"), "card");
  assert.equal(gateOf("chatPolicy.chat:wr1.principalTier", "readonly"), "card");
  assert.equal(gateOf("chatPolicy.chat:wr1.stewardBudget", 2), "free");
});

// ── /approve 接线 ──
class Client extends EventEmitter {
  isConnected = true;
  async sendMessage(): Promise<unknown> { return {}; }
  async updateTemplateCard(): Promise<void> {}
}
const cfg = ConfigSchema.parse({
  bot: { botId: "test", secret: "test" }, defaultChat: "user:tester",
  approval: { mode: "skip_all", matcher: ".*", batchCoalesceMs: 0, longPollSec: 3 },
  chatPolicy: { "chat:wr1": { principals: { zhangsan: { tier: "readonly" } } }, "chat:wr2": { principalTier: "readonly" } },
});
let asker: { who: string; chat: string } | undefined;
let target = "chat:wr1";
const handler = makeApproveHandler({ cfg, log: pino({ level: "silent" }), client: new Client() as unknown as WSClient, getMirrorTarget: () => target, askerOf: () => asker });
const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
const root = mkdtempSync(join(tmpdir(), "corps-principal-"));
const sock = join(root, "d.sock");
await new Promise<void>((resolve) => server.listen(sock, resolve));
const approve = async (body: Record<string, unknown>) =>
  (await daemonRequest("POST", "/approve", { socketPath: sock, body: { session_id: "s1", cwd: root, ...body }, timeoutMs: 5000 })).json as { decision: string; reason?: string };
try {
  await t("接线: readonly 说话人的 Edit 被拒, 即便 skip_all", async () => {
    asker = { who: "user:zhangsan", chat: "chat:wr1" };
    const r = await approve({ tool_name: "Edit", tool_input: { file_path: "a" } });
    assert.equal(r.decision, "deny");
    assert.match(r.reason ?? "", /user:zhangsan/);
  });
  await t("接线: readonly 说话人读文件照常放行", async () => {
    assert.equal((await approve({ tool_name: "Read", tool_input: { file_path: "a" } })).decision, "allow");
  });
  await t("接线: 别的说话人 (群缺省 full) 的 Edit 放行", async () => {
    asker = { who: "user:lisi", chat: "chat:wr1" };
    assert.equal((await approve({ tool_name: "Edit", tool_input: { file_path: "a" } })).decision, "allow");
  });
  await t("接线: 认不出说话人, 群缺省 readonly → 拒; 群缺省 full → 放行", async () => {
    asker = undefined; target = "chat:wr2";
    assert.equal((await approve({ tool_name: "Edit", tool_input: { file_path: "a" } })).decision, "deny");
    target = "chat:wr1";
    assert.equal((await approve({ tool_name: "Edit", tool_input: { file_path: "a" } })).decision, "allow");
  });
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
if (failed) { console.error(`${failed} failed`); process.exit(1); }
