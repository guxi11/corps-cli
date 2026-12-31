import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { installInboundRouter } from "../src/daemon/inbound.js";
import { renderSyncReport } from "../src/daemon/cfg-sync.js";
import { renderAccounts } from "../src/daemon/weixin-cmd.js";
import { SYSTEM_HEAD } from "../src/shared/brand-ids.js";

// Run the production reply closures with controlled transports, avoiding tmux
// or live sessions.
const inbound = readFileSync("src/daemon/inbound.ts", "utf8");
const transpile = (source: string): string => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const closure = (source: string, begin: string, end: string): string => {
  const start = source.indexOf(begin);
  const stop = source.indexOf(end, start);
  assert(start >= 0 && stop > start, `missing production closure ${begin}`);
  return source.slice(start, stop);
};
// /new 的 created 回执与 /clear 的 cleared 确认 (mirror 里的 pushProjectInfo / dispatch) 见 tests/inject-gate.test.ts 的行为用例。

const handlers = new Map<string, (...args: any[]) => Promise<void>>();
const replies: string[] = [];
const spawned: any[][] = [];
const cfg = ConfigSchema.parse({ bot: { botId: "test", secret: "test" }, wrc: { allowFrom: ["user:tester"] } });
const client = {
  on: (event: string, handler: any) => handlers.set(event, handler),
  replyStream: async (_frame: unknown, _id: string, text: string) => replies.push(text),
};
let sessionInfoStub: any = { cli: "claude", model: "opus", effort: "high", jsonlPath: "" };
const bridge = {
  hasMirrorTarget: () => true,
  status: () => ({ mirrors: [] }),
  getCwd: () => ({ runningCwd: "/repo/current", pendingCwd: "/repo/next", defaultCwd: "/repo/default" }),
  newSession: async (...args: any[]) => { spawned.push(args); return { ok: false, reason: "spawn denied" }; },
  chatRoster: () => [{ base: "user:tester", name: "team", self: true, targets: ["user:tester#worker"] }],
  sessionInfo: (who: string) => (who === "user:tester" ? sessionInfoStub : undefined),
  peers: async () => [{ target: "user:tester#worker", cwd: "/repo/current", cli: "codex", label: "👮", paneAlive: true, busy: false, self: true, summary: "done" }],
};
installInboundRouter(client as any, cfg, pino({ level: "silent" }), bridge as any,
  "/private/tmp/unused-slash-reply-test.jsonc", (() => {}) as any);
const run = async (command: string): Promise<string> => {
  const before = replies.length;
  await handlers.get("message.text")!({ headers: { req_id: command }, body: {
    msgid: command, chattype: "single", from: { userid: "tester" }, msgtype: "text", text: { content: command },
  } });
  assert.equal(replies.length, before + 1, `${command} has one result`);
  return replies.at(-1)!;
};
// /pwd 现在只回 runningCwd 一行 (老版带「📂 当前项目」多行回执)。
assert.equal(await run("/pwd"), "/repo/current");
// newSession(who, name, {silent, model}): CLI 后端由全局 defaultCli 决定, 不再是位置参数;
// 认不出的 token (如旧写法的 "codex") 一律当正文, 模型槽只吃别名/slug。
assert.equal(await run("/new gpt-6.1-sol"), "[corps] /new failed: spawn denied");
assert.equal(spawned[0]![2].model, "gpt-6.1-sol");
assert.equal(spawned[0]![2].silent, false);
// /name、/chats 已下线 (756ac5b / 101712f): 不再是命令, 按普通文本转发, 命名走 wizard_identity。
for (const command of ["/peers"]) {
  const text = await run(command);
  assert.match(text, /worker|done|会话/);
  assert.doesNotMatch(text, />|协作：|克隆：|起名：|寻址：|💡/);
}
assert.match(await run("/help"), /\/new/);
assert.match(await run("/help"), /\/model/);
// /model: daemon 自己答, 绝不注入 pane (spawned / 注入类调用都不该出现)。
const spawnedBefore = spawned.length;
assert.match(await run("/model"), /当前模型: opus · effort high · cli claude$/);
assert.match(await run("/model sonnet"), /当前模型: opus .*不切换.*set_model/);
sessionInfoStub = undefined;
assert.match(await run("/model"), /当前无活会话.*默认模型/);
assert.equal(spawned.length, spawnedBefore, "/model never spawns or injects");

const sessions = closure(inbound, "const renderSessionsList =", "// /peers —");
const renderSessions = new Function("SYSTEM_HEAD", transpile(`${sessions}\nreturn renderSessionsList;`))(SYSTEM_HEAD);
assert.equal(renderSessions([], ""), "[corps] 未发现正在运行的 Agent 会话");
assert.equal(renderSessions([{ cli: "codex", label: "👮", sessionId: "12345678abcdef", cwd: "/repo/current" }], "12345678abcdef"),
  "[corps] 正在运行的会话：\n👮 `12345678` current ⬅️ 当前");
const preview = renderSyncReport({ cwd: "/repo", roots: ["claude", "codex"], items: [{ key: "file", status: "copy", targets: ["codex"] }], applied: false } as any);
assert.match(preview, /预演模式,未写入。$/);
assert.doesNotMatch(preview, /执行同步|cfgsync apply/);
assert.equal(renderAccounts(cfg, []), "[corps] 还没有绑定微信。");
assert.doesNotMatch(renderAccounts(cfg, [{ chatId: "wx_test", state: "live", outbox: [] }] as any), /\/wx bind|\/wx unbind/);
console.log("Slash replies: concise results, preserved errors and actions, no random or instructional tips");
