// 单元 + 端到端: mcp/args.ts 的宽容整形 (chat_ask 的 task 别名 / chat_say 的 to 收字符串 / JSON 字符串数组)。
// 端到端: createCorpsServer() + InMemoryTransport 连一个假 daemon (unix socket), 看 daemon 实际收到的请求体与回给模型的 note。
// 运行: npx tsx tests/mcp-args.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askText, listArg, withNote } from "../src/mcp/args.js";

// ── 纯函数 ──
assert.deepEqual(listArg(undefined), undefined);
assert.deepEqual(listArg("fix"), { list: ["fix"], unpacked: false });
assert.deepEqual(listArg(["a", "b"]), { list: ["a", "b"], unpacked: false });
assert.deepEqual(listArg('["a","b"]'), { list: ["a", "b"], unpacked: true }, "JSON 字符串形式的数组先转成数组");
assert.deepEqual(listArg(' ["a519e283.367", "a519e283.368"] '), { list: ["a519e283.367", "a519e283.368"], unpacked: true });
assert.deepEqual(listArg(['["a","b"]', "c"]), { list: ["a", "b", "c"], unpacked: true }, "数组里混进 JSON 串也拆");
assert.deepEqual(listArg("[oops"), { list: ["[oops"], unpacked: false }, "不是合法 JSON → 原样当字符串");
assert.deepEqual(listArg("[1,2]"), { list: ["[1,2]"], unpacked: false }, "不是字符串数组 → 原样");
assert.deepEqual(listArg('[".workspace"]'), { list: [".workspace"], unpacked: true });

assert.deepEqual(askText({ text: "hi" }), { ok: true, text: "hi" });
const viaTask = askText({ task: "do it" });
assert.ok(viaTask.ok && viaTask.text === "do it" && /text/.test(viaTask.note ?? ""), "task 当 text 收, 带 note");
const both = askText({ text: "a", task: "b" });
assert.ok(!both.ok && /同时给了/.test(both.error), "两个都给 → 拒");
const none = askText({});
assert.ok(!none.ok && /缺正文/.test(none.error), "都不给 → 拒");
assert.ok(askText({ text: "" }).ok, "空串也是给了 text (daemon 的空消息闸再判)");
assert.deepEqual(withNote({ ok: true }, "n"), { ok: true, note: "n" });
assert.deepEqual(withNote({ ok: true }, undefined), { ok: true });
assert.equal(withNote("x", "n"), "x");

// ── 端到端 ──
const root = mkdtempSync(join(tmpdir(), "mcp-args-"));
const sock = join(root, "d.sock");
process.env.CORPS_DAEMON_SOCK = sock;
const seen: { path: string; body: Record<string, unknown> }[] = [];
const fake: Server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = JSON.parse(raw || "{}") as Record<string, unknown>;
    seen.push({ path: req.url ?? "", body });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, room: "chat:x", id: "r.1", seq: 1, name: "bob", names: ["bob"],
      ...(req.url === "/room/reply" && body.text === "need-reply" ? { note: "未关账: 已当作普通回复转给 .bob" } : {}) }));
  });
});
await new Promise<void>((r) => fake.listen(sock, r));

try {
  const { createCorpsServer } = await import("../src/mcp/tools.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  // tools/call 面 (http 入口按请求方法建的那一份): 旧参数 (task 等) 作隐藏参数照收。
  const server = createCorpsServer({ aliases: true });
  const client = new Client({ name: "probe", version: "0" }, { capabilities: {} });
  const [t1, t2] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(t1), client.connect(t2)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0]!.text;
    return { error: !!r.isError, text, json: r.isError ? undefined : JSON.parse(text) as Record<string, unknown> };
  };

  // chat_ask: task 别名
  let r = await call("chat_ask", { to: "bob", task: "写个测试" });
  assert.ok(!r.error, r.text);
  assert.equal(seen.at(-1)!.path, "/room/ask");
  assert.equal(seen.at(-1)!.body.text, "写个测试", "daemon 收到的是 text");
  assert.ok(!("task" in seen.at(-1)!.body), "别名不往 daemon 传");
  assert.deepEqual(seen.at(-1)!.body.to, ["bob"]);
  assert.match(String(r.json!.note), /text/, "回包带 note");
  assert.equal(r.json!.id, "r.1");

  // chat_ask: 正名不带 note
  r = await call("chat_ask", { to: ["bob"], text: "正名" });
  assert.equal(seen.at(-1)!.body.text, "正名");
  assert.ok(!("note" in r.json!), "正名没有 note");

  // chat_ask: 两个都给 / 都不给 → 错误, 且没打到 daemon
  const before = seen.length;
  r = await call("chat_ask", { to: "bob", text: "a", task: "b" });
  assert.ok(r.error && /text/.test(r.text));
  r = await call("chat_ask", { to: "bob" });
  assert.ok(r.error && /缺正文/.test(r.text));
  assert.equal(seen.length, before, "拒掉的调用不打 daemon");

  // chat_ask: to 是 JSON 字符串数组
  r = await call("chat_ask", { to: '["bob","amy"]', text: "x" });
  assert.deepEqual(seen.at(-1)!.body.to, ["bob", "amy"]);
  assert.match(String(r.json!.note), /to/);

  // chat_say: to 收字符串 / 数组 / JSON 字符串数组
  r = await call("chat_say", { text: "hi", to: "bob" });
  assert.ok(!r.error, r.text);
  assert.equal(seen.at(-1)!.path, "/room/say");
  assert.deepEqual(seen.at(-1)!.body.to, ["bob"], "字符串 to 变单元素数组");
  assert.ok(!("note" in r.json!));
  r = await call("chat_say", { text: "hi", to: ["bob", "amy"] });
  assert.deepEqual(seen.at(-1)!.body.to, ["bob", "amy"]);
  r = await call("chat_say", { text: "hi", to: '["bob","amy"]' });
  assert.deepEqual(seen.at(-1)!.body.to, ["bob", "amy"], "JSON 字符串形式的数组先转成数组");
  assert.match(String(r.json!.note), /JSON/);
  r = await call("chat_say", { text: "hi" });
  assert.ok(!("to" in seen.at(-1)!.body), "不给 to 就不传");

  // chat_reply: re 是 JSON 字符串数组
  r = await call("chat_reply", { re: '["a.1","a.2"]', text: "ok", status: "done" });
  assert.equal(seen.at(-1)!.path, "/room/reply");
  assert.deepEqual(seen.at(-1)!.body.re, ["a.1", "a.2"]);
  assert.match(String(r.json!.note), /re/);
  r = await call("chat_reply", { re: "a.1", text: "ok" });
  assert.deepEqual(seen.at(-1)!.body.re, ["a.1"]);
  assert.ok(!("note" in r.json!));

  // daemon 回包里的 note (judge 把「回别人给我的 need」降级) 过 present 后原样到模型
  r = await call("chat_reply", { re: "a.1", text: "need-reply", status: "done" });
  assert.equal(r.json!.note, "未关账: 已当作普通回复转给 .bob", "daemon 的 note 不被 pick 掉");
  r = await call("chat_say", { text: "no note" });
  assert.ok(!("note" in r.json!));

  // 冷唤醒门的确认参数: chat_ask (新开 / amend 改派) 与 plan_create 都把 force 原样交给 daemon; 不给就不带
  await call("chat_ask", { to: "bob", text: "冷的也要它", force: true });
  assert.equal(seen.at(-1)!.body.force, true, "chat_ask force → daemon");
  await call("chat_ask", { amend: "a.1", to: "bob", force: true });
  assert.equal(seen.at(-1)!.body.force, true, "amend 改派也带 force");
  await call("plan_create", { steps: [{ key: "a", text: "一步", to: "bob" }], force: true });
  assert.equal(seen.at(-1)!.path, "/room/steps");
  assert.equal(seen.at(-1)!.body.force, true, "plan_create force → daemon");
  await call("chat_ask", { to: "bob", text: "不确认" });
  assert.ok(!("force" in seen.at(-1)!.body), "没给 force 不往 daemon 传");

  // 工具面: task / to 的 schema 已放宽 (已装 CLI 缓存的老 schema 仍合法, 因为只放宽不收紧)
  const tools = (await client.listTools()).tools;
  const props = (n: string) => (tools.find((t) => t.name === n)!.inputSchema as { properties: Record<string, unknown>; required?: string[] });
  assert.ok("task" in props("chat_ask").properties, "chat_ask 声明 task 别名");
  assert.ok(!(props("chat_ask").required ?? []).includes("text"), "text 不再是 schema 级必填 (handler 里校验)");
  assert.ok(!(props("chat_say").required ?? []).includes("to"));
} finally {
  fake.close();
  rmSync(root, { recursive: true, force: true });
}
console.log("mcp-args ok");
