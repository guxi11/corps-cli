// /api/tool 脱敏: input / result 原文出门前过 shared/redact.ts, data 与 html 两路都不得带出凭据。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes } from "../src/shared/chat-http.js";
import type { DetailStore, TurnDetailRecord } from "../src/shared/detail-store.js";
import { redact, redactText, redactView } from "../src/shared/redact.js";

const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.abcDEF123_-xyz";
const SK = "sk-abcdefghijklmnopqrstuvwx";
const GH = "ghp_abcdefghijklmnopqrstuvwxyz0123";
const SECRETS = [JWT, SK, GH, "hunter2-pass", "s3cr3t-value", "abc123tok", "cookie-val-9"];

// ── 纯函数 ──
assert.equal(redactText("export API_TOKEN=abc123tok && ls"), "export API_TOKEN=*** && ls", "env 赋值式");
assert.equal(redactText('curl -H "Authorization: Bearer ' + JWT + '" x'), 'curl -H "Authorization: ***" x', "Authorization 头整段");
assert.ok(!redactText("see " + SK + " here").includes(SK) && redactText("see " + SK + " here").startsWith("see "), "夹在文本里的裸 sk- token");
assert.ok(!redactText(`DB_PASSWORD="hunter2-pass"`).includes("hunter2-pass"), "带引号的赋值");
assert.equal(redactText("commit 0123456789abcdef0123456789abcdef01234567"), "commit 0123456789abcdef0123456789abcdef01234567", "文本里的 40 位 hex (git sha) 不遮; 整串是 hex 才按 redact 规则遮")
assert.equal(redactText("git status && ls -la"), "git status && ls -la", "普通命令原样");
assert.equal(redactText("tokenizer: fast"), "tokenizer: ***", "键名含 token 的赋值一律遮 (宁可多遮)");
assert.deepEqual(redact({ password: "x", n: 1, cmd: "TOKEN=abc123tok" }), { password: "***", n: 1, cmd: "TOKEN=abc123tok" }, "redact (审批卡) 行为不变: 不动自由文本");
assert.deepEqual(redactView({ command: "TOKEN=abc123tok ls", env: { SECRET: "s3cr3t-value" }, list: [SK] }), { command: "TOKEN=*** ls", env: { SECRET: "***" }, list: ["***"] }, "redactView: 键级 + 自由文本 + 嵌套数组");

// ── 路由: data 与 html 两路 ──
const rec = {
  kind: "turn", id: "t", createdAt: 1, updatedAt: 2, closed: true, target: "u", items: [
    { t: "tool_use", toolUseId: "b1", toolName: "Bash", toolInput: { command: "export API_TOKEN=abc123tok; curl -H 'Cookie: sid=cookie-val-9' " + SK, password: "hunter2-pass" }, ts: 1 },
    { t: "tool_result", toolUseId: "b1", body: `PATH=/usr/bin\nDB_PASSWORD=s3cr3t-value\nGH=${GH}\nauth ${JWT}\nok`, ts: 2 },
    { t: "tool_use", toolUseId: "e1", toolName: "Edit", toolInput: { file_path: "/w/.env", old_string: "SECRET=s3cr3t-value", new_string: "SECRET=hunter2-pass" }, ts: 3 },
    { t: "tool_result", toolUseId: "e1", body: "updated", ts: 4 },
  ],
} as unknown as TurnDetailRecord;
const store = { get: (id: string) => (id === "t" ? rec : undefined), list: () => [rec] } as unknown as DetailStore;
const routes = createChatRoutes(store, undefined, undefined, undefined, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
const call = (q: string): Promise<any> => new Promise((resolve) => {
  routes.tool({ headers: {} } as IncomingMessage, { setHeader() {}, end: (body: string) => resolve(JSON.parse(body)) } as unknown as ServerResponse, new URL("http://x/?" + q));
});
for (const use of ["b1", "e1"]) {
  const r = await call("id=x&turn=t&use=" + use);
  assert.equal(r.ok, true);
  const dataTxt = JSON.stringify(r.data), htmlTxt = String(r.html);
  for (const sec of SECRETS) {
    assert.ok(!dataTxt.includes(sec), use + ": data 不含 " + sec);
    assert.ok(!htmlTxt.includes(sec), use + ": html 不含 " + sec);
  }
  assert.ok(dataTxt.includes("***") && htmlTxt.includes("***"), use + ": 两路都留下了遮罩");
}
const b = await call("id=x&turn=t&use=b1");
assert.ok(JSON.stringify(b.data.result).includes("PATH=/usr/bin") && b.data.result.endsWith("ok"), "无关内容原样保留");
assert.equal(rec.items[0]!.t === "tool_use" && (rec.items[0] as { toolInput: { password: string } }).toolInput.password, "hunter2-pass", "不改动存储里的原记录");
console.log("tool-redact: /api/tool 的 input / result 在 data 与 html 两路都已脱敏");
