// 命令面简化 (2026-12-29): 派活只剩 chat_ask / spawn 两个动词, 摘牌的旧名 (delegate / spawn_wizard /
// clone_wizard / notify / route_candidates) 只挂在 tools/call 上 (缓存了旧工具表的 pane 仍调得通), 不进 tools/list。
// 验: ① 纯整形 delegateRoute / spawnText; ② 工具表不列旧名; ③ 新旧写法打到 daemon 的请求体一致 (= 落出同样的账本行)。
// 运行: npx tsx tests/tool-aliases.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delegateRoute, spawnText } from "../src/mcp/args.js";

// ── 纯函数 ──
assert.deepEqual(delegateRoute({ task: "修 bug", to: "fix", for: "m.1", room: "adhoc:x" }),
  { ok: true, tool: "chat_ask", path: "/room/ask", body: { to: ["fix"], text: "修 bug", kind: "task", for: "m.1", room: "adhoc:x" } }, "带 to → chat_ask");
const sp = delegateRoute({ task: "写一个测试。然后跑", description: "", planId: "p1" });
assert.ok(sp.ok && sp.tool === "spawn" && sp.path === "/wizard/clone");
assert.deepEqual(sp.ok && sp.body, { inherit: false, description: "写一个测试。然后跑", task: "写一个测试。然后跑", tier: "standard", planId: "p1" }, "不带 to → 白板 spawn, 缺 tier 给 standard, 缺 description 取正文");
const lead = delegateRoute({ task: "大活", lead: true, name: "boss", description: "统筹" });
assert.ok(lead.ok && lead.body.tier === "hard" && lead.body.lead === true && lead.body.name === "boss" && lead.body.description === "统筹", "lead 缺 tier 给 hard");
assert.equal((delegateRoute({ task: "x", tier: "light", spawn: true, force: true }) as { body: Record<string, unknown> }).body.tier, "light", "显式 tier 优先; spawn / force 不再有意义, 静默忽略");
assert.ok(!delegateRoute({ taskFile: "a.md" }).ok, "taskFile 不再支持");
assert.ok(!delegateRoute({ task: "x", dryRun: true }).ok, "dryRun 不再支持");
assert.ok(!delegateRoute({}).ok, "没正文拒");

assert.deepEqual(spawnText({ text: "a" }), { ok: true, text: "a" });
assert.deepEqual(spawnText({ task: "a" }), { ok: true, text: "a" }, "task 旧名静默收");
assert.deepEqual(spawnText({ text: "a", task: "a" }), { ok: true, text: "a" }, "同值不算冲突");
assert.ok(!spawnText({ text: "a", task: "b" }).ok, "不同值 → 拒");
assert.deepEqual(spawnText({}), { ok: true }, "都不给 = 就位待命");

// ── 端到端: 假 daemon 记下收到的请求 ──
const root = mkdtempSync(join(tmpdir(), "tool-aliases-"));
const sock = join(root, "d.sock");
process.env.CORPS_DAEMON_SOCK = sock;
const seen: { path: string; body: Record<string, unknown> }[] = [];
const fake: Server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    seen.push({ path: req.url ?? "", body: JSON.parse(raw || "{}") as Record<string, unknown> });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/wizard/route"
      ? { ok: true, text: "候选: 无" }
      : { ok: true, room: "chat:x", id: "r.1", seq: 1, name: "bob", cwd: "/w", inherited: false, rooms: [{ room: "chat:x", id: "r.1" }] }));
  });
});
await new Promise<void>((r) => fake.listen(sock, r));

const RETIRED = ["delegate", "spawn_wizard", "clone_wizard", "notify", "route_candidates"];
try {
  const { createCorpsServer } = await import("../src/mcp/tools.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const connect = async (aliases: boolean) => {
    const server = createCorpsServer({ aliases });
    const client = new Client({ name: "probe", version: "0" }, { capabilities: {} });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(t1), client.connect(t2)]);
    return client;
  };

  // ② tools/list: 默认 (stdio) 与 aliases:true 都不列旧名 —— 后者只在 http 入口的 tools/call 请求上建
  const plain = await connect(false);
  const listed = (await plain.listTools()).tools.map((t) => t.name);
  assert.ok(listed.includes("spawn") && listed.includes("chat_say") && listed.includes("chat_ask"));
  for (const n of RETIRED) assert.ok(!listed.includes(n), `tools/list 不列 ${n}`);
  const r0 = await plain.callTool({ name: "delegate", arguments: { task: "x" } }) as { isError?: boolean };
  assert.ok(r0.isError, "不挂别名的 server 调旧名报错 (stdio 进程即会话, 列表与调用同源)");

  const client = await connect(true);
  const call = async (name: string, args: Record<string, unknown>) => {
    const before = seen.length;
    const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { error: !!r.isError, text: r.content[0]!.text, req: seen.length > before ? seen.at(-1)! : undefined };
  };
  const same = async (oldCall: [string, Record<string, unknown>], newCall: [string, Record<string, unknown>], why: string) => {
    const a = await call(...oldCall);
    const b = await call(...newCall);
    assert.ok(!a.error && !b.error, why + ": " + a.text + " / " + b.text);
    assert.deepEqual(a.req, b.req, why + ": 新旧写法打到 daemon 的请求一致");
    return b;
  };

  // ③ 新旧写法一致
  let r = await same(["spawn_wizard", { description: "d", task: "活", tier: "light", cwd: "/w" }], ["spawn", { description: "d", text: "活", tier: "light", cwd: "/w" }], "spawn_wizard → spawn");
  assert.equal(r.req!.path, "/wizard/clone");
  assert.equal(r.req!.body.inherit, false);
  assert.match(r.text, /已起了 \.bob/, "said 照旧");
  r = await same(["clone_wizard", { description: "d", task: "活", from: "alice" }], ["spawn", { description: "d", text: "活", from: "alice" }], "clone_wizard → spawn({from})");
  assert.equal(r.req!.body.inherit, true);
  assert.equal(r.req!.body.from, "alice");
  await same(["spawn", { description: "d", task: "活" }], ["spawn", { description: "d", text: "活" }], "spawn 的 task 旧名静默收");
  r = await same(["notify", { room: "chat:x", markdown: "收工" }], ["chat_say", { room: ["chat:x"], text: "收工" }], "notify → chat_say(room 数组)");
  assert.equal(r.req!.path, "/room/notify");
  assert.deepEqual([r.req!.body.room, r.req!.body.markdown], [["chat:x"], "收工"]);
  await same(["notify", { room: ["a", "b"], markdown: "m" }], ["chat_say", { room: ["a", "b"], text: "m" }], "notify 多 room");
  r = await same(["delegate", { task: "修", to: "fix" }], ["chat_ask", { to: "fix", text: "修", kind: "task" }], "delegate({to}) → chat_ask");
  assert.equal(r.req!.path, "/room/ask");
  r = await same(["delegate", { task: "修", description: "d", tier: "light" }], ["spawn", { description: "d", text: "修", tier: "light" }], "delegate 无 to → spawn");
  r = await call("route_candidates", { task: "x" });
  assert.ok(!r.error && r.req!.path === "/wizard/route", "route_candidates 别名仍可调");

  // chat_say 单 room 仍走 /room/say; 数组带 to / interrupt 拒
  r = await call("chat_say", { room: "chat:x", text: "hi" });
  assert.equal(r.req!.path, "/room/say");
  r = await call("chat_say", { room: ["a", "b"], text: "hi", to: "bob" });
  assert.ok(r.error && !r.req, "一组 room 不能点名");
  // spawn: from 与 cwd 同给拒; text / task 冲突拒
  r = await call("spawn", { description: "d", from: "alice", cwd: "/x" });
  assert.ok(r.error && !r.req, "fork 不能换目录");
  r = await call("spawn", { description: "d", text: "a", task: "b" });
  assert.ok(r.error && !r.req);
} finally {
  fake.close();
  rmSync(root, { recursive: true, force: true });
}
console.log("tool-aliases ok");
