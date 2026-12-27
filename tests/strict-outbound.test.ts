// room 口径 (契约 §5 F-1): 终句零语义 —— 一轮的散文终句对谁都不出站。群里的交付只有 room 的
// 镜像 (chat_say / chat_reply / send_file 触发的 hub.append → mirror), 终句只做三件事:
// 防重复终稿 / 记 turn store (rolepage 的正文) / 推进收口标记。
// 严格群的 speech / topOnly 出站门随 strict-gate 一起退役, 不再有「按群开/关终句投递」这回事。
//
// 断言方式 (步骤 4a 起): 对 daemon/session/presenter/brief.ts 导出的真 concludeBriefTurn 行为断言, 不再切源码。
// 工厂的出站口子 (sendStandalone / sendRaw / enqueueStandalone / sendStandaloneNow / finalizeStream / openStream / transportOf …)
// 换成会记账的替身 —— 有任何出站路径都会被抓到; 收口记录经真 detail store 观察 (别的仍开着的 turn 被扫掉 = 记了收口)。
// 运行: npx tsx tests/strict-outbound.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";

const { initDetailPersistence, recordTurnStart, getDetail } = await import("../daemon/detail.js");
const { createBriefPresenter } = await import("../daemon/session/presenter/brief.js");
const { NO_IDENTITY } = await import("../daemon/session/types.js");
const approvalFlows = await import("../daemon/approval.js");

initDetailPersistence(mkdtempSync(join(tmpdir(), "strict-outbound-")));

// 任何出站口子被调用都记账。
const sent: string[] = [];
const spy = (name: string) => (...a: unknown[]): never => { sent.push(`${name} ${String(a[1] ?? a[0])}`); return undefined as never; };
const noop = (): undefined => undefined;
const cfg = ConfigSchema.parse({ bot: { botId: "aibTEST", secret: "s" }, wrc: { allowFrom: ["user:tester"], mirror: { brief: true } } });
const { concludeBriefTurn } = createBriefPresenter({
  cfg, log: pino({ level: "silent" }), identity: NO_IDENTITY, approvalFlows,
  inject: spy("inject") as never, transportOf: spy("transportOf") as never, cards: { send: spy("cards.send") } as never,
  placeholderWindowOf: () => 0, touch: noop, STILL_WORKING: "", newTurnId: () => "t-new",
  scheduleFlush: spy("scheduleFlush"), finalizeStream: spy("finalizeStream") as never, openStream: spy("openStream") as never,
  chatTurnUrl: () => undefined, withLinkedTag: (_a, c) => c, sendStandalone: spy("sendStandalone"), sendRaw: spy("sendRaw"),
  enqueueStandalone: spy("enqueueStandalone"), recordToolEntry: spy("recordToolEntry"), sendStandaloneNow: spy("sendStandaloneNow"),
  handleDeferredItem: spy("handleDeferredItem"), tmuxPaneAlive: async () => true, idleVerdict: () => undefined,
} as never);
const conclude = concludeBriefTurn as (a: Record<string, unknown>, body: string) => void;

const TARGET = "chat:wrStrict#w1";
// 50 轮对话边界收口: 每轮都有正文, 不能有重复终稿抑制干扰
for (let i = 0; i < 50; i++) {
  // 一条漏收的旧 turn + 当前 turn: 收口会扫掉旧的 (= 记了收口), 当前 turn 本身不动
  recordTurnStart({ id: `stale${i}`, target: TARGET, sessionId: "s1" });
  recordTurnStart({ id: `t${i}`, target: TARGET, sessionId: "s1" });
  const a: Record<string, unknown> = {
    sessionId: "s1", target: TARGET, briefTurnId: `t${i}`, briefConcluded: false,
    queryEpoch: 0, activeEventId: undefined, briefBubble: { done: true },
  };
  conclude(a, "RESULT: 终句 " + i);
  assert.equal(a.briefConcluded, true, "收口标记推进 (第 " + i + " 轮)");
  assert.equal(a.lastConcludedBody, "RESULT: 终句 " + i, "终稿正文留在本轮状态里 (rolepage 用)");
  assert.equal((getDetail(`stale${i}`) as { closed?: boolean }).closed, true, "每轮都记收口 (turn store), 一条不漏 (第 " + i + " 轮)");
  assert.equal((getDetail(`t${i}`) as { closed?: boolean }).closed, false, "当前 turn 本身留给 closeBriefTurn 收");
}
assert.equal(sent.length, 0, "50 轮终句零出站 (实际: " + JSON.stringify(sent.slice(0, 3)) + ")");

// 空正文 / 已收口 / 没有 briefTurnId: 什么都不做 (不出站, 也不覆盖终稿)
{
  recordTurnStart({ id: "stale-x", target: TARGET, sessionId: "s1" });
  const done = { sessionId: "s1", target: TARGET, briefTurnId: "t0", briefConcluded: true, queryEpoch: 0 } as Record<string, unknown>;
  conclude(done, "RESULT: 第二次");
  assert.equal((getDetail("stale-x") as { closed?: boolean }).closed, false, "已收口的 turn 不再记一次");
  assert.equal(done.lastConcludedBody, undefined, "已收口不覆盖终稿");
  const none = { sessionId: "s1", target: TARGET, briefTurnId: undefined, briefConcluded: false, queryEpoch: 0 } as Record<string, unknown>;
  conclude(none, "RESULT: 无 turn");
  assert.equal(none.briefConcluded, false);
  const blank = { sessionId: "s1", target: TARGET, briefTurnId: "t1", briefConcluded: false, queryEpoch: 0 } as Record<string, unknown>;
  conclude(blank, "   ");
  assert.equal(blank.briefConcluded, false, "空正文什么都不做");
  assert.equal(sent.length, 0, "无 turn / 空正文的终句照样零出站");
}

console.log("strict-outbound: 50 轮终句零出站 / 收口记录照常 (终句零语义)");
process.exit(0);
