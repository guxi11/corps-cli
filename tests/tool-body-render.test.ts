// /api/tool 纯数据 + 前端渲染: 前端 (web/chat.js 的 tbBodyHTML) 按 data 画出平铺的 INPUT / OUTPUT (无 details 二级折叠、
// 无内部滚动框 / 限高), 各自按内容类型排版 (命令 / diff / 行号代码 / JSON / ANSI 终端文本)。服务端遗留 HTML (renderToolBody)
// 只作老前端的 html 兜底, 不再与前端逐字一致。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chatScript } from "../src/shared/chat-render.js";
import { renderToolBody, toolBodyData } from "../src/shared/detail-render.js";
import { escHtml } from "../src/shared/std.js";
import type { TurnDetailRecord, TurnItem } from "../src/shared/detail-store.js";

const js = chatScript().body;
const kitEnd = js.indexOf("})();\n") + "})();\n".length;
const WZ = new Function(js.slice(0, kitEnd) + "; return WZ;")() as {
  highlightCode: (s: string, lang?: string) => string;
  ansiToHtml: (s: string) => string;
  langFromPath: (p: string) => string | undefined;
};
assert.ok(WZ.highlightCode && WZ.ansiToHtml && WZ.langFromPath, "KIT 注入 shared 渲染函数 (高亮 / ANSI / 扩展名映射)");
const src = readFileSync(new URL("../src/web/chat.js", import.meta.url), "utf8");
const a = src.indexOf("  // ── 工具正文 (GET /api/tool)");
const b = src.indexOf("  // ── 工具正文的后处理", a);
assert.ok(a > 0 && b > a, "chat.js 的工具正文数据渲染段标记找不到了");
const { tbBodyHTML, toolBodyFromResp } = new Function("esc", "WZ", src.slice(a, b) + "; return { tbBodyHTML, toolBodyFromResp }; ")(
  escHtml, WZ,
) as { tbBodyHTML: (d: unknown) => string; toolBodyFromResp: (r: { data?: unknown; html?: string }) => string };

const mk = (toolName: string, toolInput: unknown, result: string | undefined, ts = 10): TurnDetailRecord => ({
  kind: "turn", id: "t", createdAt: 1, updatedAt: 2, closed: true, target: "u", items: [
    { t: "tool_use", toolUseId: "u1", toolName, toolInput, ts: 1 } as Extract<TurnItem, { t: "tool_use" }>,
    ...(result === undefined ? [] : [{ t: "tool_result", toolUseId: "u1", body: result, ts } as Extract<TurnItem, { t: "tool_result" }>]),
  ],
});
const shell = (result: unknown, stdout = "", stderr = "") => JSON.stringify({ result, stdout, stderr });
const cases: Array<[string, TurnDetailRecord]> = [
  ["bash", mk("Bash", { command: "echo 'hi $HOME' # c\nls -la", description: "看一下" }, "one\ntwo\n")],
  ["bash-nores", mk("Bash", { command: "sleep 5" }, undefined)],
  ["bash-ansi", mk("Bash", { command: "ls --color" }, "\x1b[31mred\x1b[0m normal\n")],
  ["bash-json-out", mk("Bash", { command: "cat x.json" }, '{"a":1,"b":[true,null,"x"]}')],
  ["read", mk("Read", { file_path: "/w/src/a.ts" }, "   1\tconst x = 1;\n   2\t// hi\n   3\t\n")],
  ["read-nores", mk("Read", { file_path: "/w/a.py" }, "")],
  ["edit", mk("Edit", { file_path: "/w/a.ts", old_string: "const a = 1;\nconst b = 2;\n", new_string: "const a = 1;\nconst c = 3;\nconst b = 2;\n" }, "ok\n")],
  ["multiedit", mk("MultiEdit", { file_path: "/w/a.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "x\ny", new_string: "z" }] }, "done")],
  ["write", mk("Write", { file_path: "/w/new.ts", content: "export const z = 1;\n" }, "")],
  ["write-res", mk("Write", { file_path: "/w/new.ts", content: "export const z = 1;\n" }, "created")],
  ["repl", mk("REPL", { description: "跑一下检查", code: "const r = await mcp_corps.delegate({ task: 'x' });" }, shell(JSON.stringify({ ok: true, name: "worker", decision: "spawn", event: "e1" })))],
  ["repl-nodesc", mk("REPL", { code: "const x = 1;" }, "ok")],
  ["unified-diff", mk("Bash", { command: "git diff" }, "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;\n")],
  ["input-string", mk("SomeTool", "just a string", "out")],
  ["input-null", mk("SomeTool", null, "out")],
  ["input-array", mk("SomeTool", [1, 2, { k: "v" }], "out")],
  ["deep-json", mk("SomeTool", { nested: { a: [1, { b: '{"x":1}' }] } }, JSON.stringify({ arr: Array.from({ length: 310 }, (_, i) => i) }))],
  ["err-result", mk("SomeTool", { a: 1 }, "tool failed: boom")],
  ["trailing-bs", mk("Bash", { command: "ls" }, "a\n\\ No newline at end of file\n")],
];

const has = (name: string, html: string, ...needles: string[]) => needles.forEach((n) => assert.ok(html.includes(n), `${name}: 应含 ${n}\n${html.slice(0, 600)}`));
const lacks = (name: string, html: string, ...needles: string[]) => needles.forEach((n) => assert.ok(!html.includes(n), `${name}: 不应含 ${n}`));
const out = new Map<string, string>();
for (const [name, rec] of cases) {
  const data = toolBodyData(rec, "u1");
  assert.ok(data !== undefined, name + ": 工具调用认得出来");
  const html = tbBodyHTML(data);
  out.set(name, html);
  assert.ok(!JSON.stringify(data).includes("<span"), name + ": data 是纯数据 (不含 HTML 标签)");
  // 共同: INPUT / OUTPUT 两段平铺; 没有二级折叠 (details / summary)、没有 RAW 开关、没有限高滚动框
  has(name, html, '<div class="tb">', ">Input<", ">Output<");
  lacks(name, html, "<details", "<summary", "px-raw", "max-height", "overflow");
}
const get = (n: string) => out.get(n)!;
has("bash", get("bash"), "tb-cmd", "看一下", "echo", "one\ntwo");
has("bash-nores", get("bash-nores"), "(尚未捕获)");
has("bash-ansi", get("bash-ansi"), "red", "normal");
lacks("bash-ansi", get("bash-ansi"), "\x1b");
has("bash-json-out", get("bash-json-out"), "tb-json", "&quot;a&quot;");
has("read", get("read"), "tb-read", 'class="tb-ln">1<', "const</span> x");
has("edit", get("edit"), "tb-diff", "tb-dr add", "tb-dr del".replace("del", "eq"), "/w/a.ts", "tb-add");
lacks("edit", get("edit"), "old_string", "new_string");   // 入参 = 它的 diff, 不再把 old/new 原样重复一遍
has("write", get("write"), "tb-diff", "tb-dr add");
has("repl", get("repl"), "tb-cmd", "跑一下检查", "mcp_corps");
has("unified-diff", get("unified-diff"), "tb-diff", "tb-dr del", "tb-dr add");
has("input-string", get("input-string"), "tb-str", "just a string");
has("input-null", get("input-null"), "(无参数)");
has("input-array", get("input-array"), "tb-json");
has("deep-json", get("deep-json"), "tb-kv", "tb-json", "tb-clip", "tb-more", "显示全部");   // 嵌套入参缩进 JSON; 310 项数组的输出超 TB_CLIP 行 → 就地裁剪 + 展开钮
has("err-result", get("err-result"), "tb-out", "tool failed: boom");
has("fail", tbBodyHTML({ toolName: "Bash", input: { command: "x" }, result: "Exit code 2\nboom" }), "tb-err");
// 多行 / 超长字符串入参单独成块, 短标量内联
const kv = tbBodyHTML({ toolName: "SomeTool", input: { n: 3, s: "短", text: "a\nb", j: '{"k":1}' }, result: "ok" });
has("kv", kv, 'class="tb-kv"', 'class="tb-kv blk"', "tb-num", "tb-str", "tb-json");
// 过渡期兼容: 只有 html 的老回包直接透传; 有 data 时优先 data。
const probe = mk("Bash", { command: "ls" }, "x");
assert.equal(toolBodyFromResp({ data: toolBodyData(probe, "u1") }), tbBodyHTML(toolBodyData(probe, "u1")));
assert.equal(toolBodyFromResp({ html: "<p>old</p>" }), "<p>old</p>");
console.log("tool-body-render: 前端按 data 平铺渲染 INPUT / OUTPUT (" + cases.length + " 例)");

// /api/tool 回包: data 纯数据 + 过渡期 html 兜底 (同一份渲染); 找不到调用仍 404。
const { createChatRoutes } = await import("../src/shared/chat-http.js");
const routeStore = { get: (id: string) => (id === "t" ? probe : undefined), list: () => [probe] } as unknown as import("../src/shared/detail-store.js").DetailStore;
const routes = createChatRoutes(routeStore, undefined, undefined, undefined, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
const call = (q: string): Promise<any> => new Promise((resolve) => {
  routes.tool({ headers: {} } as import("node:http").IncomingMessage, { setHeader() {}, end: (body: string) => resolve(JSON.parse(body)) } as unknown as import("node:http").ServerResponse, new URL("http://x/?" + q));
});
const okResp = await call("id=x&turn=t&use=u1");
assert.equal(okResp.ok, true);
assert.ok(okResp.data && okResp.data.toolName === "Bash", "/api/tool 回 data (纯数据)");
assert.ok(!JSON.stringify(okResp.data).includes("<span"), "/api/tool 的 data 不含 HTML");
assert.equal(okResp.html, renderToolBody(probe, "u1"), "过渡期 html 兜底与旧版一致");
const miss = await call("id=x&turn=t&use=nope");
assert.equal(miss.ok, false, "不认识的工具调用仍 404");
console.log("tool-body-render: /api/tool 回 data + html 兜底, 未知调用 404");
