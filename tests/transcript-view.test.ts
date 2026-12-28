// 完整上下文历史的读模型 (shared/transcript-view.ts): 行折叠 / 翻页 / 取全文 / 旧会话选择。
//   ① foldUserText: reminder 折成标签、pasted 壳剥掉、slash 命令留名
//   ② itemsOfLine: user / assistant / tool_use / tool_result / thinking / compact / 噪声行
//   ③ pageBefore: 从尾往前翻, 游标衔接无重无漏, 跨 chunk 的大文件, 半截尾行, 噪声行不占额度
//   ④ itemAt: 凭 (行偏移, 块序号) 取全文
//   ⑤ pickSessions / resolveSid: 新→旧、当前、fork 来源、前缀唯一命中
import assert from "node:assert/strict";
import { foldUserText, itemAt, itemsOfLine, pageBefore, pickSessions, resolveSid, toolSummary, type ByteSource, type TlItem } from "../src/shared/transcript-view.js";

const srcOf = (text: string, normalize?: ByteSource["normalize"]): ByteSource => {
  const b = Buffer.from(text);
  return { size: b.length, read: (s, e) => b.subarray(s, e), ...(normalize ? { normalize } : {}) };
};
const row = (o: object) => JSON.stringify(o) + "\n";
const ts = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString();
const user = (n: number, content: unknown) => row({ type: "user", timestamp: ts(n), message: { role: "user", content } });
const asst = (n: number, content: unknown) => row({ type: "assistant", timestamp: ts(n), message: { role: "assistant", content } });

// ① 折叠
{
  const charter = '<system-reminder corps="charter">\n# 你是 corps 的一名成员\n…很长…\n</system-reminder>';
  const f = foldUserText(`${charter}\n你好`);
  assert.equal(f.text, "你好");
  assert.deepEqual(f.tags, ["charter"]);
  assert.ok(!foldUserText(charter).text, "纯 reminder = 正文空, 只剩标签");
  assert.equal(foldUserText('<pasted_content id="ab">\nhi\n</pasted_content id="ab">').text, "hi");
  assert.equal(foldUserText("<command-message>clear</command-message> <command-name>/clear</command-name>").text, "/clear");
  assert.equal(foldUserText("<command-name>/model</command-name><command-args>opus</command-args>").text, "/model opus");
  assert.match(foldUserText("<task-notification><summary>后台跑完</summary><status>completed</status></task-notification>").text, /后台跑完/);
  assert.equal(foldUserText("正文里提到 <system-reminder> 字面量").text, "正文里提到 <system-reminder> 字面量", "行中提及不是注入");
}

// ② 行 → 项
{
  const long = "字".repeat(3000);
  const u = itemsOfLine(user(1, long).trim(), 0);
  assert.equal(u[0]!.k, "user");
  assert.equal(u[0]!.text.length, 1500);
  assert.equal(u[0]!.more, 3000);

  const a = itemsOfLine(asst(2, [
    { type: "thinking", thinking: "想" }, { type: "text", text: "回答" },
    { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la", description: "d" } },
  ]).trim(), 10);
  assert.deepEqual(a.map((x) => [x.k, x.i]), [["think", 0], ["text", 1], ["tool", 2]]);
  assert.equal(a[2]!.text, "ls -la  +1");
  assert.equal(a[2]!.name, "Bash");
  assert.equal(a[0]!.at, 10);

  const r = itemsOfLine(user(3, [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ok" }], is_error: true }]).trim(), 0);
  assert.deepEqual([r[0]!.k, r[0]!.text, r[0]!.err, r[0]!.id], ["result", "ok", true, "t1"]);

  assert.equal(itemsOfLine(row({ type: "system", subtype: "compact_boundary", timestamp: ts(4) }).trim(), 0)[0]!.k, "cut");
  assert.deepEqual(itemsOfLine(row({ type: "api-request-blob", message: { content: [{ type: "text", text: "x" }] } }).trim(), 0), [], "噪声行");
  assert.deepEqual(itemsOfLine(row({ type: "user", isMeta: true, message: { content: "meta" } }).trim(), 0), [], "isMeta 不进时间线");
  assert.deepEqual(itemsOfLine(row({ type: "user", isSidechain: true, message: { content: "side" } }).trim(), 0), []);
  assert.deepEqual(itemsOfLine("{not json", 0), []);
  assert.equal(toolSummary({ file_path: "/a/b.ts", old_string: "x", new_string: "y" }), "/a/b.ts  +2");
  assert.equal(toolSummary({ a: 1 }), '{"a":1}');

  // 后端适配: normalize 把别家形状翻成 claude 形状
  const cb = itemsOfLine(JSON.stringify({ type: "message", role: "user", text: "hi" }), 0, (raw) => {
    const r = raw as { type?: string; text?: string };
    return r.type === "message" ? { type: "user", message: { content: r.text } } : null;
  });
  assert.equal(cb[0]!.text, "hi");
}

// ③ 翻页
{
  const N = 250;
  const lines = Array.from({ length: N }, (_, i) =>
    i % 5 === 4 ? row({ type: "api-request-blob", pad: "z".repeat(50) })      // 噪声行
    : i % 2 ? asst(i, [{ type: "text", text: "a" + i }]) : user(i, "u" + i));
  const src = srcOf(lines.join(""));
  const seen: string[] = [];
  let before: number | undefined, pages = 0;
  for (;;) {
    const p = pageBefore(src, before, 20);
    assert.ok(p.items.length <= 20 + 1, "按行取整, 一行只一块 → 不超额");
    seen.unshift(...p.items.map((x) => x.text));
    pages++;
    if (!p.prev) break;
    assert.ok(before === undefined || p.prev < before, "游标严格前移");
    before = p.prev;
  }
  const want = lines.map((l) => JSON.parse(l)).filter((r) => r.type !== "api-request-blob").map((r) => r.message.content[0]?.text ?? r.message.content);
  assert.deepEqual(seen, want, "多页拼回去 = 全量时间线 (无重无漏, 噪声行不占额度)");
  assert.ok(pages > 5);
  assert.equal(pageBefore(src, undefined, 20).size, src.size);
}
{
  // 跨 chunk: 单行 300KB (> 256KB 一块) 夹在中间
  const big = "x".repeat(300 * 1024);
  const src = srcOf(user(1, "first") + asst(2, [{ type: "text", text: big }]) + user(3, "last"));
  const p1 = pageBefore(src, undefined, 1);
  assert.deepEqual(p1.items.map((x) => x.text), ["last"]);
  const p2 = pageBefore(src, p1.prev, 1);
  assert.equal(p2.items[0]!.more, big.length, "跨块的大行被完整读到 (截断后带 more)");
  const p3 = pageBefore(src, p2.prev, 5);
  assert.deepEqual(p3.items.map((x) => x.text), ["first"]);
  assert.equal(p3.prev, 0, "到头");
}
{
  // 半截尾行 (正在写) 不炸、不丢前面的; 空文件
  const src = srcOf(user(1, "a") + user(2, "b") + '{"type":"user","message":{"con');
  assert.deepEqual(pageBefore(src, undefined, 10).items.map((x) => x.text), ["a", "b"]);
  const e = pageBefore(srcOf(""));
  assert.deepEqual([e.items.length, e.prev, e.size], [0, 0, 0]);
  // tool_result 补工具名 (同页)
  const p = pageBefore(srcOf(asst(1, [{ type: "tool_use", id: "k", name: "Read", input: { file_path: "/x" } }]) + user(2, [{ type: "tool_result", tool_use_id: "k", content: "body" }])), undefined, 10);
  assert.equal(p.items.find((x) => x.k === "result")!.name, "Read");
}

// ④ 取全文
{
  const long = "长".repeat(4000);
  const text = user(1, "短") + asst(2, [{ type: "text", text: "t" }, { type: "tool_use", id: "i", name: "Edit", input: { file_path: "/f", new_string: long } }]) + user(3, [{ type: "tool_result", tool_use_id: "i", content: long }]);
  const src = srcOf(text);
  const items: TlItem[] = pageBefore(src, undefined, 50).items;
  const res = items.find((x) => x.k === "result")!;
  assert.equal(res.more, 4000);
  assert.equal(itemAt(src, res.at, res.i)!.text.length, 4000, "result 全文");
  const tool = items.find((x) => x.k === "tool")!;
  assert.match(itemAt(src, tool.at, tool.i)!.text, /"new_string": "长{4000}"/, "tool 全文 = 入参 pretty JSON");
  assert.equal(itemAt(src, 999999, 0), undefined);
  assert.equal(itemAt(src, tool.at, 99), undefined);
}

// ⑤ 会话选择
{
  const picks = pickSessions(["aaaa1111", "bbbb2222", "cccc3333"], { bound: true, ancestor: "ffff9999" });
  assert.deepEqual(picks.map((p) => [p.sid, p.age, p.current, !!p.fork]), [
    ["cccc3333", 0, true, false], ["bbbb2222", 1, false, false], ["aaaa1111", 2, false, false], ["ffff9999", -1, false, true]]);
  assert.equal(pickSessions(["a1b2c3d4"], { bound: false })[0]!.current, false, "无活绑定 = 最近一个但不是「当前」");
  assert.equal(pickSessions(["a1b2c3d4"], { bound: true, ancestor: "a1b2c3d4" }).length, 1, "ancestor 已在轨迹里不重复");
  assert.equal(resolveSid(picks, "")!.sid, "cccc3333", "缺省 = 最新");
  assert.equal(resolveSid(picks, "BBBB22")!.sid, "bbbb2222", "前缀 (大小写不敏感)");
  assert.equal(resolveSid(picks, "dddd4444"), undefined, "不在候选里 = 不放行");
  assert.equal(resolveSid(picks, "../../etc/passwd"), undefined, "非 sid 形态 = 不放行");
  assert.equal(resolveSid(pickSessions(["abcdef01", "abcdef02"], { bound: true }), "abcdef"), undefined, "前缀撞车 = 不猜");
  assert.deepEqual(pickSessions([], { bound: false }), []);
}
console.log("transcript-view ok");
