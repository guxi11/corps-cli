// /api/tool 纯数据 + 前端渲染: 前端 (web/chat.js 的 tbBodyHTML) 按 data 画出的 HTML 必须与服务端
// 遗留渲染 (shared/detail-render.ts 的 renderToolBody) 一字不差 —— DOM/CSS 契约不变 (.vt/.diff/.codeview …)。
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

for (const [name, rec] of cases) {
  const server = renderToolBody(rec, "u1");
  const data = toolBodyData(rec, "u1");
  assert.ok(server !== undefined && data !== undefined, name + ": 工具调用认得出来");
  assert.equal(tbBodyHTML(data), server, name + ": 前端 data 渲染与服务端 HTML 一致");
  assert.ok(!JSON.stringify(data).includes("<span"), name + ": data 是纯数据 (不含 HTML 标签)");
}
// 过渡期兼容: 只有 html 的老回包直接透传; 有 data 时优先 data。
const probe = mk("Bash", { command: "ls" }, "x");
assert.equal(toolBodyFromResp({ data: toolBodyData(probe, "u1") }), renderToolBody(probe, "u1"));
assert.equal(toolBodyFromResp({ html: "<p>old</p>" }), "<p>old</p>");
console.log("tool-body-render: 前端按 data 渲染与服务端 HTML 逐例一致 (" + cases.length + " 例)");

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
