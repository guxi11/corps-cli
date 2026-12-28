// 「正在」进过程面板: 此刻的一轮 = 开着的优先于已收口的 (不论 createdAt 先后), 否则 liveOf 拿不到 turn, 面板永远「处理中…」。
import assert from "node:assert/strict";
import { activeLine, currentTurnByTarget } from "../src/shared/turn-digest.js";
import type { DetailRecord } from "../src/shared/detail-store.js";

const turn = (id: string, createdAt: number, closed: boolean, extra: object = {}) =>
  ({ kind: "turn", id, target: "t#a", createdAt, updatedAt: createdAt, closed, items: [], ...extra }) as unknown as DetailRecord;

// 回归: 长轮 T1 仍开着 (createdAt 早), 一条更晚的已收口轮 T2 不能压住它
const m = currentTurnByTarget([turn("T1", 100, false), turn("T2", 200, true)]);
assert.equal(m.get("t#a")?.id, "T1");
// 都收口 = 取最新; 都开着 = 取最新开着的
assert.equal(currentTurnByTarget([turn("A", 100, true), turn("B", 200, true)]).get("t#a")?.id, "B");
assert.equal(currentTurnByTarget([turn("A", 100, false), turn("B", 200, false)]).get("t#a")?.id, "B");
// 子 agent 的轮、无 target 的记录不算
assert.equal(currentTurnByTarget([turn("S", 300, false, { agent: { id: "x" } }), turn("N", 400, false, { target: "" })]).size, 0);
// 开着的轮即使还没有任何工具调用, 也有一行「处理中」(空 tool), 带得出 turn
assert.deepEqual(activeLine([], false), { tool: "", target: "", at: 0 });
assert.equal(activeLine([], true), undefined);
console.log("proc-live-turn ok");
