// 会话停在 CLI 报错上: 报错分类 (原文取自本机真实 transcript) + 尾部判停 (最新对话记录是报错行才算; 报错 / 贴进去的话不算活动)
// + peers.sessionStall 读真 jsonl。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockedStall, classifyCliError, stallOfRows, type StallRow } from "../src/shared/cli-stall.js";
import { sessionStall } from "../src/daemon/peers.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../src/daemon/room-hub.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

// 分类: 额度 / 登录先于 transient (原文常带 API Error 前缀); 认不出 = fatal
{
  const cases: Array<[string, ReturnType<typeof classifyCliError>]> = [
    ["You've hit your 5-hour limit · resets 3pm (Asia/Shanghai)", "quota"],
    ["You've hit your weekly limit · resets 11:10pm (Asia/Shanghai)", "quota"],
    ["You've hit your Fable limit · resets 2pm (Asia/Shanghai)", "quota"],
    ["API Error: 429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}", "quota"],
    ["Credit balance is too low", "quota"],
    ["Login expired · Please run /login", "auth"],
    ["API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\"}}", "auth"],
    ["Invalid API key · Please run /login", "auth"],
    ["API Error: Connection closed mid-response", "transient"],
    ["API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}", "transient"],
    ["API Error: 500 Internal server error", "transient"],
    ["API Error: Request timed out.", "transient"],
    ["API Error: read ECONNRESET", "transient"],
    ["There's an issue with the selected model (deepseek-flash[1m]). It may not exist or you may not have access to it.", "fatal"],
    ["Prompt is too long", "fatal"],
  ];
  for (const [text, want] of cases) assert.equal(classifyCliError(text), want, text);
  assert.equal(blockedStall(undefined), false);
  assert.equal(blockedStall({ kind: "transient", at: 1, activeAt: 0, text: "" }), false, "可重试的不算停催");
  assert.equal(blockedStall({ kind: "quota", at: 1, activeAt: 0, text: "" }), true);
  assert.equal(blockedStall({ kind: "fatal", at: 1, activeAt: 0, text: "" }), true);
}

const T = (min: number): string => new Date(Date.UTC(2027, 0, 1, 0, min)).toISOString();
const ms = (min: number): number => Date.parse(T(min));
const asst = (min: number, text: string, extra: Partial<StallRow> = {}): StallRow => ({ type: "assistant", timestamp: T(min), message: { content: [{ type: "text", text }] }, ...extra });
const err = (min: number, text: string): StallRow => asst(min, text, { isApiErrorMessage: true });
const user = (min: number, content: unknown): StallRow => ({ type: "user", timestamp: T(min), message: { content } });
const toolResult = (min: number): StallRow => user(min, [{ type: "tool_result", tool_use_id: "t", content: "ok" }]);

// 判停: 最新对话记录是报错行 → 停; activeAt = 报错前最后一次真活动
{
  const st = stallOfRows([user(0, "干活"), asst(1, "开始"), toolResult(2), err(3, "API Error: Connection closed mid-response")]);
  assert.ok(st);
  assert.equal(st!.kind, "transient");
  assert.equal(st!.at, ms(3));
  assert.equal(st!.activeAt, ms(2), "工具结果算真活动");
  assert.equal(st!.text, "API Error: Connection closed mid-response");
}
// 报错后贴进去的提醒 / 人敲的 continue 再撞额度: 仍是停, 活动不前移 (贴话与报错行都不算活动)
{
  const st = stallOfRows([asst(0, "做了一半"), err(5, "You've hit your 5-hour limit · resets 3pm"), user(10, "[corps] 你这一轮被唤醒处理的 x 还没交代"), err(10, "You've hit your 5-hour limit · resets 3pm")]);
  assert.equal(st?.kind, "quota");
  assert.equal(st?.at, ms(10), "at = 最新那条报错");
  assert.equal(st?.activeAt, ms(0), "活动停在报错前的模型输出");
}
// 元数据行 / sidechain / meta 不影响判定; 报错之后有新的模型输出 / 新 user 行 = 没停
{
  const meta: StallRow[] = [{ type: "system", timestamp: T(6) }, { type: "file-history-snapshot" }, { type: "user", isMeta: true, timestamp: T(7), message: { content: "caveat" } }, asst(8, "子代理说话", { isSidechain: true })];
  assert.equal(stallOfRows([asst(0, "a"), err(5, "Login expired · Please run /login"), ...meta])?.kind, "auth", "报错之后只有元数据 / sidechain / meta → 仍停");
  assert.equal(stallOfRows([err(5, "API Error: Overloaded"), asst(6, "接着做")]), undefined, "报错后模型又说话了 (CLI 自己续跑 / 重试成功) → 没停");
  assert.equal(stallOfRows([err(5, "API Error: Overloaded"), user(6, "新的活")]), undefined, "报错后来了新 user 行 (CLI 正在跑这一轮) → 不当停");
  assert.equal(stallOfRows([asst(0, "done")]), undefined);
  assert.equal(stallOfRows([]), undefined);
  assert.equal(stallOfRows([err(5, "API Error: Overloaded")])?.activeAt, 0, "窗口里没有真活动 → 0 (调用方回落账本口径)");
}

// peers.sessionStall 读真 jsonl (原样 Claude Code 行: isApiErrorMessage 在顶层)
{
  const dir = mkdtempSync(join(tmpdir(), "cli-stall-"));
  const f = join(dir, "s.jsonl");
  const lines = [
    { type: "user", timestamp: T(0), message: { role: "user", content: "干活" } },
    { type: "assistant", timestamp: T(1), message: { role: "assistant", content: [{ type: "text", text: "开始" }], stop_reason: "end_turn" } },
    { type: "assistant", timestamp: T(2), isApiErrorMessage: true, message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "You've hit your 5-hour limit · resets 3pm (Asia/Shanghai)" }], stop_reason: "stop_sequence" } },
    { type: "system", subtype: "informational", timestamp: T(3), content: "Usage limit reached · set to continue automatically at 3pm" },
  ];
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const st = sessionStall(f);
  assert.equal(st?.kind, "quota");
  assert.equal(st?.activeAt, ms(1));
  const g = join(dir, "ok.jsonl");
  writeFileSync(g, lines.slice(0, 2).map((l) => JSON.stringify(l)).join("\n") + "\n");
  assert.equal(sessionStall(g), undefined, "正常收尾 → 没停");
  assert.equal(sessionStall(join(dir, "missing.jsonl")), undefined, "读不到 → 没停");
}

// hub 轮末兜底 (以报错收尾的轮不走 Stop hook, 只剩 onIdle): 停在额度 / 登录上的不贴「还没交代」, 也不告状; 解除后照常提醒
{
  const store = openRoomStore(mkdtempSync(join(tmpdir(), "cli-stall-hub-")));
  const A = uid(1);
  const pasted: string[] = [];
  let blocked = true;
  const hub = createRoomHub({
    store, now: () => 10_000, stopGraceMs: 0,
    wizardOf: (u) => (u === A ? { target: "chat:wrS", name: "a" } : undefined),
    nameOf: (w: Who) => (w.kind === "wizard" ? ".a" : w.id),
    roomLabel: (r) => r, mirror: async () => true, idle: async () => true, interrupt: async () => undefined,
    paste: async (_t, text): Promise<PasteResult> => { pasted.push(text); return "ok"; },
    blockedStall: (t) => t === "chat:wrS" && blocked,
  });
  const room = "chat:wrS";
  store.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(room, [{ op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON }]);
  const h = hub.append(room, { author: { kind: "human", id: "T1" }, kind: "say", origin: "inbound", text: "做件事" });
  assert.ok(h.ok);
  await hub.pump();
  const n0 = pasted.length;
  await hub.onIdle(A);
  assert.equal(pasted.length, n0, "停在额度上 → 轮末不贴提醒");
  assert.equal(store.get(room)!.msgs.filter((m) => m.sys === "undelivered").length, 0, "也不告状");
  blocked = false;
  await hub.pump(); // 没有新行: 不重投
  const h2 = hub.append(room, { author: { kind: "human", id: "T1" }, kind: "say", origin: "inbound", text: "再来一句" });
  assert.ok(h2.ok);
  await hub.pump();
  const n1 = pasted.length;
  await hub.onIdle(A);
  assert.equal(pasted.length, n1 + 1, "解除后照常提醒");
  assert.match(pasted.at(-1)!, /还没交代/);
}

console.log("cli-stall ok");
