// 命令面二期 (2026-12-30): 默认 tools/list 只列最小集; 并进别的工具的旧名 (别名) 与删掉的旧参数 (隐藏参数)
// 只挂在 tools/call 上; 按角色挂载 (perceptron / 引导) 只列给那个 face。
// 验: ① 三种 tools/list (默认 / face / all) 恰好列什么; ② 隐藏参数不进 schema、call 照收; ③ 合并后的写法打到
// daemon 的路由与旧写法一致; ④ chat_reply 的分流 (replyDetour); ⑤ readonly 说话人的写判定跟着合并走。
// 运行: npx tsx tests/tool-surface.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replyDetour } from "../src/daemon/room-duty-cancel.js";
import { principalGuard } from "../src/daemon/principal-guard.js";
import { MONITOR_TOOLS } from "../src/daemon/wizard.js";
import { GUIDE_TOOLS } from "../src/daemon/onboarding.js";
import { room, say, uid, W } from "./room-fixture.js";

const DEFAULT = [
  "chat_ask", "chat_reply", "chat_say", "config", "handoff", "list_tasks", "peek_peer", "pending_items", "plan_create",
  "room", "room_leave", "room_read", "schedule_task", "set_model",
  "spawn", "stop_wizard", "wizard_remember", "wizard_roster", "wizard_whoami",
];
const ALIASES = [
  "delegate", "spawn_wizard", "clone_wizard", "notify", "route_candidates", "plan_get", "plan_list", "plan_update",
  "send_file", "room_open", "room_name", "room_invite", "room_join", "room_approve", "room_duty_cancel", "room_members", "room_search",
  "read_channel", "set_workspace", "cancel_task", "config_get", "config_set", "wizard_identity",
  // 摘牌 (人 2026-12-30): 无后继, 同一路由只挂 tools/call。
  "room_watch", "room_bind", "room_unbind", "user_name_set",
];
/** 删掉的参数: 不进 tools/list 的 schema。 */
const HIDDEN: Record<string, string[]> = {
  chat_ask: ["task", "kind", "planId"], spawn: ["task", "planId"], handoff: ["name", "focus", "timeoutSec"],
  stop_wizard: ["turn", "force"], set_model: ["scope"], pending_items: ["drop", "why"],
};

const root = mkdtempSync(join(tmpdir(), "tool-surface-"));
const sock = join(root, "d.sock");
process.env.CORPS_DAEMON_SOCK = sock;
const seen: { path: string; body: Record<string, unknown> }[] = [];
const fake: Server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    seen.push({ path: req.url ?? "", body: JSON.parse(raw || "{}") as Record<string, unknown> });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, text: "t", room: "adhoc:x", id: "r.1", seq: 1, name: "bob", tasks: [] }));
  });
});
await new Promise<void>((r) => fake.listen(sock, r));

try {
  const { createCorpsServer, ROLE_TOOLS } = await import("../src/mcp/tools.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const connect = async (opts: Parameters<typeof createCorpsServer>[0]) => {
    const server = createCorpsServer(opts);
    const client = new Client({ name: "probe", version: "0" }, { capabilities: {} });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(t1), client.connect(t2)]);
    return client;
  };
  const names = async (opts: Parameters<typeof createCorpsServer>[0]) => (await (await connect(opts)).listTools()).tools.map((t) => t.name).sort();

  // ① 默认面 = 最小集; 角色工具与别名都不列
  const def = await connect({});
  const tools = (await def.listTools()).tools;
  assert.deepEqual(tools.map((t) => t.name).sort(), [...DEFAULT].sort(), "默认 tools/list");
  for (const n of ROLE_TOOLS) assert.ok(!DEFAULT.includes(n), n + " 只按角色挂载");
  // face: 受限会话只看得见自己的白名单 (read_channel 在白名单里只为别名期, 不列)
  assert.deepEqual(await names({ face: MONITOR_TOOLS }), ["handoff", "room_activate", "room_read", "wizard_roster"], "perceptron");
  assert.deepEqual(await names({ face: GUIDE_TOOLS }), [...GUIDE_TOOLS].filter((n) => n !== "read_channel").sort(), "引导会话");
  assert.ok((await names({ face: GUIDE_TOOLS })).includes("onboard_bind"));
  // all (stdio): 角色工具也列, 别名不列
  const all = await names({ face: "all" });
  assert.deepEqual(all, [...DEFAULT, ...ROLE_TOOLS].sort(), "stdio 全量");

  // ② 隐藏参数不进 schema
  for (const [tool, params] of Object.entries(HIDDEN)) {
    const props = Object.keys((tools.find((t) => t.name === tool)!.inputSchema as { properties: Record<string, unknown> }).properties);
    for (const p of params) assert.ok(!props.includes(p), `${tool}.${p} 不该出现在 tools/list`);
  }
  // 默认面 (list 那份) 调旧名 / 旧参数都失败 —— 它们只在 tools/call 那份上
  const r0 = await def.callTool({ name: "send_file", arguments: { path: "/x" } }) as { isError?: boolean };
  assert.ok(r0.isError, "list 面没有别名");

  // ③ tools/call 面: 别名与旧参数都收, 合并后的写法打到同一条路由
  const callFace = await connect({ aliases: true });
  const listedOnCall = (await callFace.listTools()).tools.map((t) => t.name);
  for (const n of [...ALIASES, ...ROLE_TOOLS]) assert.ok(listedOnCall.includes(n), "call 面挂着 " + n);
  const call = async (name: string, args: Record<string, unknown>) => {
    const before = seen.length;
    const r = await callFace.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { error: !!r.isError, text: r.content[0]!.text, reqs: seen.slice(before) };
  };
  const same = async (oldCall: [string, Record<string, unknown>], newCall: [string, Record<string, unknown>], why: string) => {
    const a = await call(...oldCall);
    const b = await call(...newCall);
    assert.ok(!a.error && !b.error, why + ": " + a.text + " / " + b.text);
    assert.deepEqual(a.reqs.map((x) => [x.path, x.body]), b.reqs.map((x) => [x.path, x.body]), why + ": 新旧写法打到 daemon 的请求一致");
    return b;
  };
  await same(["send_file", { path: "/tmp/a.png", caption: "图", re: "m.1", room: "chat:x" }], ["chat_say", { file: "/tmp/a.png", text: "图", re: "m.1", room: "chat:x" }], "send_file → chat_say({file})");
  let r = await call("room_read", { query: "关键词", from: "bob" });
  assert.deepEqual(r.reqs.map((x) => x.path), ["/room/read"], "room_read 带 query 仍走 /room/read, 分流在 daemon");
  assert.equal(r.reqs[0]!.body.query, "关键词");
  assert.equal(r.reqs[0]!.body.from, "bob");
  await same(["cancel_task", { id: "t1" }], ["list_tasks", { cancel: "t1" }], "cancel_task → list_tasks({cancel})");
  await same(["room_open", { with: ["bob"], title: "T" }], ["room", { with: ["bob"], title: "T" }], "room_open → room (改名, 旧名别名)");
  await same(["room_name", { room: "adhoc:x", name: "T", auto: true }], ["room", { room: "adhoc:x", title: "T", auto: true }], "room_name auto → room({title, auto})");
  await same(["config_get", { path: "a.b" }], ["config", { path: "a.b" }], "config_get → config (读)");
  await same(["config_set", { path: "a.b", value: 1, dryRun: true }], ["config", { path: "a.b", value: 1, dryRun: true }], "config_set → config (改)");
  await same(["config_set", { path: "a.b", op: "unset" }], ["config", { path: "a.b", op: "unset" }], "unset 不带 value 也是改");
  await same(["wizard_identity", { description: "d" }], ["wizard_whoami", { description: "d" }], "wizard_identity → wizard_whoami");
  r = await call("wizard_whoami", {});
  assert.deepEqual(r.reqs.map((x) => x.path), ["/wizard/whoami"], "不带参数 = 读");
  await same(["room_name", { room: "adhoc:x", name: "T", notice: "N" }], ["room", { room: "adhoc:x", title: "T", notice: "N" }], "room_name → room_open({room, title})");
  await same(["room_invite", { room: "adhoc:x", who: "bob", history: "none" }], ["room", { room: "adhoc:x", with: ["bob"], history: "none" }], "room_invite → room_open({room, with})");
  r = await call("room", { room: "adhoc:x", with: ["me"], reason: "想进" });
  assert.deepEqual(r.reqs.map((x) => [x.path, x.body.who, x.body.reason]), [["/room/invite", "me", "想进"]], "申请加入 = 拉自己 (daemon 认出是自己转 join-req)");
  r = await call("room", { room: "adhoc:x", title: "T", with: ["a", "b"] });
  assert.deepEqual(r.reqs.map((x) => x.path), ["/room/name", "/room/invite", "/room/invite"], "改名 + 拉两人");
  r = await call("room", { room: "adhoc:x" });
  assert.ok(r.error && !r.reqs.length, "给了 room 没说改什么 → 拒");
  r = await call("room", { title: "T" });
  assert.ok(r.error && !r.reqs.length, "开新 room 要 with");
  r = await call("handoff", { brief: "简报", cwd: "/w" });
  assert.deepEqual(r.reqs.map((x) => x.path), ["/mirror/workspace", "/wizard/handoff-self"], "handoff({cwd}) = 先记工作区再交接");
  await same(["handoff", { name: "bob", focus: "f" }], ["handoff", { name: "bob", focus: "f" }], "替别人交接 (隐藏参数) 仍通");
  for (const [tool, params] of Object.entries(HIDDEN)) {
    const args: Record<string, unknown> = { ...Object.fromEntries(params.map((p) => [p, p === "timeoutSec" ? 30 : p === "force" ? true : p === "drop" ? ["x"] : p === "scope" ? "session" : p === "kind" ? "task" : "v"])) };
    if (tool === "chat_ask") { args.to = "bob"; delete args.task; args.text = "t"; }
    if (tool === "spawn") { args.description = "d"; delete args.task; }
    if (tool === "stop_wizard") args.name = "bob";
    if (tool === "handoff") args.name = "bob";
    const res = await call(tool, args);
    assert.ok(!res.error, `${tool} 的旧参数在 call 面照收: ${res.text}`);
  }
  r = await call("chat_say", { text: "x", file: "/a", to: "bob" });
  assert.ok(r.error && !r.reqs.length, "发文件不能点名");
  r = await call("chat_say", { text: "x", re: "m.1" });
  assert.ok(r.error && !r.reqs.length, "re 只配 file");
} finally {
  fake.close();
  rmSync(root, { recursive: true, force: true });
}

// ④ chat_reply 的分流
{
  const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), X = W(uid(9));
  const s = room("adhoc:s1", [A, B, C]);
  const d = say(s, { author: B, kind: "task", to: [C], text: "活" });
  assert.equal(replyDetour(s, [d.id], C, "canceled"), undefined, "处理人自己 canceled = 常规");
  assert.equal(replyDetour(s, [d.id], B, "canceled"), undefined, "提问方撤回 = 常规");
  assert.deepEqual(replyDetour(s, [d.id], A, "canceled"), { kind: "cancel" }, "第三方 (host) canceled = 代收 (judgeDutyCancel 再判)");
  assert.equal(replyDetour(s, [d.id], A, "done"), undefined, "第三方 done 不代收");
  assert.equal(replyDetour(s, [d.id, d.id], A, "canceled"), undefined, "多条不分流");
  const jr = say(s, { author: X, kind: "join-req", text: "想进" });
  assert.deepEqual(replyDetour(s, [jr.id], A, "done"), { kind: "approve", accept: true }, "host done = 放进来");
  assert.deepEqual(replyDetour(s, [jr.id], A, "canceled"), { kind: "approve", accept: false }, "host canceled = 拒");
  assert.equal(replyDetour(s, [jr.id], X, "canceled"), undefined, "申请人自己撤回 = 常规");
  assert.equal(replyDetour(s, [jr.id], A, "progress"), undefined);
}

// ⑤ readonly 说话人: 合并后的工具按参数判写
{
  const policy = { principals: { ro: { tier: "readonly" as const } } };
  const g = (toolName: string, toolInput: unknown) => principalGuard({ policy, speaker: "ro", chat: "chat:x", toolName, toolInput });
  assert.equal(g("mcp__corps__config", { path: "a" }), undefined, "config 读放行");
  assert.ok(g("mcp__corps__config", { path: "a", value: 1 }), "config 改拒");
  assert.ok(g("mcp__corps__config", { path: "a", op: "unset" }), "config unset 拒");
  assert.equal(g("mcp__corps__handoff", { brief: "b" }), undefined, "handoff 放行");
  assert.ok(g("mcp__corps__handoff", { brief: "b", cwd: "/w" }), "handoff 换目录拒");
  assert.ok(g("mcp__corps__config_set", {}), "旧名照拒");
  assert.ok(g("mcp__corps__set_workspace", {}), "旧名照拒");
}
console.log("tool-surface ok");
