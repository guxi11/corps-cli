// 工具原文出门脱敏 (补全): /api/steps · monitor extraInputs (/api/turn 遗留路由已下线) · /api/transcript (页 + 取全文) · /detail 的工具页。
// 只脱敏出门副本, store 里的原记录不动。运行: npx tsx tests/redact-egress.test.ts
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { chatRouteTable, createChatRoutes, type SimpleHandler, type TranscriptReader } from "../src/shared/chat-http.js";
import type { DetailRecord, DetailStore, ToolDetailRecord, TurnDetailRecord } from "../src/shared/detail-store.js";
import { renderDetailPage } from "../src/shared/detail-render.js";
import { redactedStore, redactTl } from "../src/shared/redact.js";
import { pickSessions } from "../src/shared/transcript-view.js";

const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.abcDEF123_-xyz";
const SK = "sk-abcdefghijklmnopqrstuvwx";
const GH = "ghp_abcdefghijklmnopqrstuvwxyz0123";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SECRETS = [JWT, SK, GH, "hunter2-pass", "s3cr3t-value", "abc123tok", "cookie-val-9"];
const leaks = (label: string, text: string): void => { for (const s of SECRETS) assert.ok(!text.includes(s), `${label}: 不含 ${s}`); };

const T = "chat:wrR";
const cmd = `export API_TOKEN=abc123tok; curl -H 'Cookie: sid=cookie-val-9' -H "Authorization: Bearer ${JWT}" ${SK} && git show ${SHA}`;
const rec = {
  kind: "turn", id: "t", createdAt: 1, updatedAt: 3, closed: true, target: T, sessionId: "s1", channel: T, userQuery: "q", items: [
    { t: "tool_use", toolUseId: "b1", toolName: "Bash", toolInput: { command: cmd, description: "dump", password: "hunter2-pass" }, ts: 1 },
    { t: "tool_result", toolUseId: "b1", body: `DB_PASSWORD=s3cr3t-value\nGH=${GH}\nok ${SHA}`, ts: 2 },
    { t: "tool_use", toolUseId: "d1", toolName: "Task", toolInput: { description: "x", prompt: "use token=abc123tok", subagent_type: "general-purpose" }, ts: 3 },
  ],
} as unknown as TurnDetailRecord;
const appr = { kind: "approval", id: "ap", createdAt: 1, toolName: "Bash", toolInput: { command: "TOKEN=abc123tok ls" }, cwd: "/w", sessionId: "s1", transcriptTail: "DB_PASSWORD=s3cr3t-value\nok" } as unknown as DetailRecord;
const store = { get: (id: string) => (id === "t" ? rec : id === "ap" ? appr : undefined), list: () => [rec as DetailRecord, appr] } as unknown as DetailStore;

const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r) + "\n").join("");
const file = Buffer.from(jl([
  { type: "user", timestamp: new Date(1000).toISOString(), message: { content: "hi" } },
  { type: "assistant", timestamp: new Date(2000).toISOString(), message: { content: [{ type: "tool_use", id: "x1", name: "Bash", input: { command: cmd } }] } },
  { type: "user", timestamp: new Date(3000).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "x1", content: `DB_PASSWORD=s3cr3t-value\nGH=${GH}\nsha ${SHA}` }] } },
]));
const reader: TranscriptReader = {
  sessions: (t) => (t === T ? pickSessions(["aaaa1111"], { bound: true }) : []),
  open: () => ({ size: file.length, read: (s, e) => file.subarray(s, e) }),
};
const routes = createChatRoutes(store, undefined, undefined, undefined, undefined, undefined, reader, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
const get = (handler: SimpleHandler, query: string): Promise<any> => new Promise((resolve) => {
  const res = { statusCode: 200, setHeader() {}, end: (body: string) => resolve({ status: res.statusCode, ...JSON.parse(body) }) } as unknown as ServerResponse & { statusCode: number };
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});

// ── /api/steps: 参数摘要 (target / full) 与 dispatch 目标 ──
const st = await get(routes.steps, "id=t&turn=t");
assert.equal(st.ok, true);
const stTxt = JSON.stringify(st);
leaks("/api/steps", stTxt);
assert.ok(stTxt.includes("***"), "/api/steps 留下遮罩");
assert.ok(stTxt.includes(SHA), "/api/steps: git sha 原样保留");
assert.ok(st.steps[0].full.includes("git show"), "/api/steps: 无关命令内容保留");

// ── /api/turn (遗留 HTML 路由) 已下线: 前端只走 /api/steps + /api/tool ──
assert.equal((routes as unknown as Record<string, unknown>).turn, undefined, "ChatRoutes 不再有 turn");
assert.ok(!Object.keys(chatRouteTable(routes)).includes("GET /api/turn"), "路由表不再挂 /api/turn");

// ── monitor 判决: extraInputs 由 store 的 room_read / read_channel / wizard_roster 回包拼成, 读的是 redactedStore 出口 ──
{
  const mon = { kind: "turn", id: "m1", createdAt: 1, updatedAt: 2, closed: true, target: "chat:wrR#monitor", items: [
    { t: "tool_use", toolUseId: "r1", toolName: "mcp__corps__room_read", toolInput: { query: "API_TOKEN=abc123tok", note: "password: hunter2-pass" }, ts: 1 },
    { t: "tool_result", toolUseId: "r1", body: `DB_PASSWORD=s3cr3t-value\nok ${SHA}`, ts: 2 },
  ] } as unknown as TurnDetailRecord;
  const red = redactedStore({ get: () => mon, list: () => [mon] } as unknown as DetailStore).list()[0] as TurnDetailRecord;
  const it = red.items.filter((x) => x.t === "tool_use")[0] as { toolInput: unknown };
  leaks("monitor extraInputs.args", JSON.stringify(it.toolInput));
  leaks("monitor extraInputs.text", JSON.stringify(red.items));
  assert.ok(JSON.stringify(red.items).includes(SHA), "monitor: git sha 保留");
}

// ── /api/transcript: 页内的 tool / result 项 + 取全文 ──
const pg = await get(routes.transcript, `id=t&role=${encodeURIComponent(T)}`);
assert.equal(pg.available, true);
leaks("/api/transcript page", JSON.stringify(pg));
const toolItem = pg.items.find((i: any) => i.k === "tool");
assert.ok(toolItem && toolItem.text.includes("***") && toolItem.text.includes("git show"), "transcript 的 tool 项: 遮罩 + 无关内容保留");
const resItem = pg.items.find((i: any) => i.k === "result");
assert.ok(resItem.text.includes(SHA), "transcript 的 result 项: git sha 保留");
for (const it of pg.items.filter((i: any) => i.k === "tool" || i.k === "result")) {
  const full = await get(routes.transcript, `id=t&role=${encodeURIComponent(T)}&at=${it.at}&i=${it.i}`);
  leaks("/api/transcript at", JSON.stringify(full));
}
assert.equal(redactTl({ k: "text", text: "TOKEN=abc123tok" }).text, "TOKEN=abc123tok", "非工具项 (对话文本) 不动");

// ── /detail 的工具页 (renderDetailPage) ──
const toolRec = { kind: "tool", id: "tt", createdAt: 1, toolName: "Bash", toolInput: { command: cmd }, toolResult: `GH=${GH}`, cwd: "/w", sessionId: "s1" } as unknown as ToolDetailRecord;
const page = renderDetailPage(toolRec);
leaks("/detail 工具页", page);
assert.ok(page.includes("***") && page.includes("git show") && page.includes("abcdef0123456789abcdef01234567"), "/detail: 遮罩 + 无关内容 / sha (高亮会拆 span) 保留");

// ── 审批卡内联展开读的 approval 记录 (入参落库时只键级脱敏, 命令行里的 TOKEN=… 这里补) ──
const ap = redactedStore(store).get("ap") as unknown as { toolInput: { command: string }; transcriptTail: string };
assert.deepEqual([ap.toolInput.command, ap.transcriptTail], ["TOKEN=*** ls", "DB_PASSWORD=***\nok"], "approval 记录出门脱敏");

// ── store 视图: 副本被遮, 原记录不动, 重复读命中记忆 ──
const view = redactedStore(store);
assert.notEqual(view.get("t"), rec, "出门的是副本");
assert.equal(view.get("t"), view.get("t"), "未变的轮命中记忆 (同一份副本)");
assert.equal((rec.items[0] as { toolInput: { password: string } }).toolInput.password, "hunter2-pass", "不改动存储里的原记录");
assert.ok(JSON.stringify(rec).includes(SK), "原记录仍带原文");

console.log("redact-egress: /api/steps · monitor extraInputs · /api/transcript · /detail 工具页 出门均已脱敏");
