// 单元测试: 无头驱动的纯核心 (判驱动 / 熔断 / 环境 / stream-json) — 运行: npx tsx tests/headless-policy.test.ts
import assert from "node:assert/strict";
import { ConfigSchema } from "../src/shared/config.js";
import {
  billingWarning, headlessEnv, HEADLESS_IO_ARGS, initFactsOf, initializeLine, interruptLine, isHeadlessPane, judgeBreaker, judgeDriver, parseLine, userLine, type DriverFacts, type HeadlessKnobs,
} from "../src/shared/headless.js";

// 配置缺省: 关着、只切派生成员、只认 claude、订阅计费。
const dflt = ConfigSchema.parse({}).wrc.headless;
assert.equal(dflt.enabled, false, "default off");
assert.equal(dflt.scope, "spawned");
assert.deepEqual(dflt.backends, ["claude"]);
assert.equal(dflt.billing, "subscription");
assert.equal(dflt.idleMin, 30);

const on: HeadlessKnobs = { ...dflt, enabled: true };
const child: DriverFacts = { target: "chat:wrA#fix", name: "fix", backend: "claude", steward: false, defaultSession: false, spawned: true, pinnedTmux: false };

// 判驱动: 每条否决都回 tmux 并说明是哪条。
assert.equal(judgeDriver(dflt, child).driver, "tmux", "enabled=false");
assert.equal(judgeDriver(on, child).driver, "headless", "spawned child, scope=spawned");
assert.equal(judgeDriver(on, { ...child, backend: "codebuddy" }).driver, "tmux", "backend not listed");
assert.equal(judgeDriver(on, { ...child, pinnedTmux: true }).driver, "tmux", "pinned (breaker / takeover)");
assert.equal(judgeDriver(on, { ...child, steward: true }).driver, "tmux", "steward is watched");
assert.equal(judgeDriver(on, { ...child, defaultSession: true }).driver, "tmux", "chat default session is watched");
assert.equal(judgeDriver(on, { ...child, spawned: false }).driver, "tmux", "human-opened slot under scope=spawned");
assert.equal(judgeDriver({ ...on, scope: "unattended" }, { ...child, spawned: false }).driver, "headless", "unattended takes non-spawned slots");
assert.equal(judgeDriver({ ...on, scope: "unattended" }, { ...child, steward: true }).driver, "tmux", "unattended still keeps stewards");
assert.equal(judgeDriver({ ...on, scope: "all" }, { ...child, steward: true }).driver, "headless", "all includes stewards");
// allow / deny: 按名 (带不带点都认) 或 target 前缀; deny 优先; allow 越过 scope 但不越过开关 / 后端 / 钉住。
assert.equal(judgeDriver({ ...on, deny: [".fix"] }, child).driver, "tmux");
assert.equal(judgeDriver({ ...on, deny: ["chat:wrA"] }, child).driver, "tmux", "target prefix");
assert.equal(judgeDriver({ ...on, allow: ["fix"] }, { ...child, steward: true }).driver, "headless", "allow beats scope");
assert.equal(judgeDriver({ ...on, allow: ["fix"], deny: ["fix"] }, child).driver, "tmux", "deny beats allow");
assert.equal(judgeDriver({ ...dflt, allow: ["fix"] }, child).driver, "tmux", "allow does not beat enabled=false");
assert.equal(judgeDriver({ ...on, allow: ["fix"] }, { ...child, pinnedTmux: true }).driver, "tmux", "allow does not beat a pin");
assert.equal(judgeDriver({ ...on, allow: [""] }, { ...child, spawned: false }).driver, "tmux", "empty allow entry matches nothing");

// 熔断: 窗口内数到上限即跳; 过期的不算; 0 = 关。
assert.deepEqual(judgeBreaker([0, 1, 2], 3, 3, 600_000), { tripped: true, recent: [0, 1, 2] });
assert.equal(judgeBreaker([0, 1], 3, 3, 600_000).tripped, false);
assert.deepEqual(judgeBreaker([0, 700_000, 700_001], 700_002, 3, 600_000), { tripped: false, recent: [700_000, 700_001] });
assert.equal(judgeBreaker([0, 1, 2, 3], 4, 0, 600_000).tripped, false, "0 disables");

// 环境: 订阅模式剥 API key; 两种模式都剥 tmux 变量 (relay 不能冒充 daemon 所在 pane); extra 覆盖。
const base = { PATH: "/bin", ANTHROPIC_API_KEY: "sk-x", TMUX: "/tmp/t,1,0", TMUX_PANE: "%3", HOME: "/h", GONE: undefined };
const sub = headlessEnv(base, { CORPS_MANAGED: "1" }, "subscription");
assert.equal(sub.ANTHROPIC_API_KEY, undefined);
assert.equal(sub.TMUX, undefined);
assert.equal(sub.TMUX_PANE, undefined);
assert.equal(sub.CORPS_MANAGED, "1");
assert.equal(sub.PATH, "/bin");
assert.equal("GONE" in sub, false);
assert.equal(headlessEnv(base, {}, "api").ANTHROPIC_API_KEY, "sk-x", "api billing keeps the key");
assert.equal(headlessEnv(base, {}, "api").TMUX_PANE, undefined);

// pane id: 只认 hl: 前缀, tmux 的 %N 不是。
assert.equal(isHeadlessPane("hl:abcd"), true);
assert.equal(isHeadlessPane("%12"), false);
assert.equal(isHeadlessPane(""), false);
assert.equal(isHeadlessPane(undefined), false);

// 启动尾巴带 replay (收下证据) 与 stream-json 双向。
for (const a of ["-p", "--replay-user-messages", "--verbose"]) assert.ok(HEADLESS_IO_ARGS.includes(a as never), a);

// 编码: 一行一条 JSON, 带 uuid。
const u = JSON.parse(userLine("你好\n第二行", "u-1"));
assert.equal(u.type, "user");
assert.equal(u.uuid, "u-1");
assert.deepEqual(u.message.content, [{ type: "text", text: "你好\n第二行" }]);
assert.ok(userLine("x", "u").endsWith("\n") && userLine("a\nb", "u").split("\n").length === 2, "one line per message");
assert.deepEqual(JSON.parse(interruptLine("r-1")), { type: "control_request", request_id: "r-1", request: { subtype: "interrupt" } });

// 解码: 实测 claude 2.1.347 的几种行。
assert.deepEqual(parseLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", apiKeySource: "none", model: "claude-haiku-5-5" })),
  { kind: "init", sessionId: "s1", apiKeySource: "none", model: "claude-haiku-5-5" });
assert.deepEqual(parseLine(JSON.stringify({ type: "user", isReplay: true, uuid: "u-1", session_id: "s1", message: {} })), { kind: "ack", uuid: "u-1", sessionId: "s1" });
assert.equal(parseLine(JSON.stringify({ type: "user", uuid: "u-2", message: {} })).kind, "other", "tool_result user rows are not acks");
assert.deepEqual(parseLine(JSON.stringify({ type: "result", subtype: "error_during_execution", session_id: "s1", is_error: true })),
  { kind: "result", sessionId: "s1", subtype: "error_during_execution", isError: true });
assert.deepEqual(parseLine(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "r-1" } })), { kind: "control", requestId: "r-1", ok: true });
assert.deepEqual(parseLine(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: "r-2" } })), { kind: "control", requestId: "r-2", ok: false });
assert.deepEqual(parseLine("not json"), { kind: "garbage" });
assert.deepEqual(parseLine("null"), { kind: "garbage" });
assert.deepEqual(parseLine(JSON.stringify({ type: "rate_limit_event" })), { kind: "other", type: "rate_limit_event" });

// 启动探测: 编码 / 应答解析 (实测 2.1.347 的字段) / 订阅自检。
assert.deepEqual(JSON.parse(initializeLine("i-1")), { type: "control_request", request_id: "i-1", request: { subtype: "initialize" } });
const initResp = { type: "control_response", response: { subtype: "success", request_id: "i-1", response: {
  claude_code_version: "2.1.347", current_permission_mode: "default", account: { apiProvider: "firstParty", subscriptionType: "Claude Max" }, capabilities: ["ui_surface_v1"] } } };
const ev = parseLine(JSON.stringify(initResp));
assert.equal(ev.kind, "control");
const facts = initFactsOf(ev.kind === "control" ? ev.payload : undefined);
assert.deepEqual(facts, { version: "2.1.347", permissionMode: "default", apiProvider: "firstParty", subscription: "Claude Max" });
assert.deepEqual(initFactsOf(undefined), { version: "", permissionMode: "", apiProvider: "", subscription: "" });
assert.deepEqual(initFactsOf({ account: "x" }), { version: "", permissionMode: "", apiProvider: "", subscription: "" });
assert.equal(billingWarning("subscription", facts), undefined);
assert.match(billingWarning("subscription", { ...facts, subscription: "" }) ?? "", /subscription=无/);
assert.match(billingWarning("subscription", { ...facts, apiProvider: "bedrock" }) ?? "", /bedrock/);
assert.equal(billingWarning("api", { ...facts, subscription: "" }), undefined, "api billing does not care");

console.log("headless-policy: ok");
