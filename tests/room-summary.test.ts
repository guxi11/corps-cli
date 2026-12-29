// room 一句话摘要: 输入裁剪 / 输出清洗 / 刷新判据 / 缓存与失败回退 (模型调用注入, 不起进程)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanSummary, createRoomSummaries, summaryDue, summaryInput, SUMMARY_MAX } from "../src/daemon/room-summary.js";
import type { MsgRow, RoomState, Who } from "../src/shared/room.js";

const h: Who = { kind: "human", id: "U1" }, w: Who = { kind: "wizard", id: "w1" }, d: Who = { kind: "daemon", id: "corps" };
const row = (seq: number, author: Who, text: string, kind: MsgRow["kind"] = "say"): MsgRow => ({ seq, author, text, kind, id: "r." + seq, op: "msg" } as unknown as MsgRow);
const state = (msgs: MsgRow[]): RoomState => ({ id: "r", title: "配置", msgs } as unknown as RoomState);
const nameOf = (x: Who) => (x.id === "U1" ? "张三" : "alice");

// 输入: 只留人 / 成员的话, daemon / system / trigger 不算; 取尾部 14 条
const input = summaryInput(state([row(1, h, "查一下配置"), row(2, d, "系统通知"), row(3, w, "好的"), row(4, w, "x", "trigger"), ...Array.from({ length: 20 }, (_, i) => row(10 + i, w, "第" + i + "句"))]), nameOf);
assert.equal(input.split("\n").length, 14);
assert.ok(!input.includes("系统通知") && input.endsWith("alice: 第19句"));
assert.equal(summaryInput(state([row(1, d, "只有系统")]), nameOf), "");

// 清洗
assert.equal(cleanSummary("「排查配置同步」。\n多余的行"), "排查配置同步");
assert.equal(cleanSummary("摘要：修复登录\n"), "修复登录");
assert.equal(cleanSummary("   \n"), "");
assert.ok(cleanSummary("很".repeat(60)).length <= SUMMARY_MAX + 1);

// 刷新判据
const e = { text: "x", seq: 3, at: 1000 };
assert.equal(summaryDue(undefined, 5, undefined, 0, 600, 300), true, "没有摘要 → 要");
assert.equal(summaryDue(e, 3, undefined, 99999, 600, 300), false, "账本没动 → 不要");
assert.equal(summaryDue(e, 5, undefined, 1500, 600, 300), false, "动了但没满 refresh → 不要");
assert.equal(summaryDue(e, 5, undefined, 1700, 600, 300), true, "动了且满 refresh → 要");
assert.equal(summaryDue(undefined, 5, 1000, 1100, 600, 300), false, "刚失败过 → 等 retry");

// 缓存: 生成成功后 get 命中; 失败回落空串且不抛; 同一 room 排队期间不重复生成
const dir = mkdtempSync(join(tmpdir(), "rsum-"));
let calls = 0, fail = false, t = 1_000_000;
const sums = createRoomSummaries({
  stateOf: () => state([row(1, h, "查一下配置"), row(2, w, "查完了")]), nameOf,
  generate: async () => { calls++; if (fail) throw new Error("boom"); return "「配置同步排查」"; },
  file: join(dir, "s.json"), now: () => t, refreshMs: 600_000, retryMs: 300_000,
});
assert.equal(sums.get("r"), "");
sums.warm(["r"]); sums.warm(["r"]);
await new Promise((r) => setTimeout(r, 30));
assert.equal(sums.get("r"), "配置同步排查"); assert.equal(calls, 1);
sums.warm(["r"]); await new Promise((r) => setTimeout(r, 30));
assert.equal(calls, 1, "账本没动不重生成");
const bad = createRoomSummaries({ stateOf: () => state([row(1, h, "hi there")]), nameOf, generate: async () => { throw new Error("boom"); }, file: join(dir, "b.json"), now: () => t });
bad.warm(["r"]); await new Promise((r) => setTimeout(r, 30));
assert.equal(bad.get("r"), "", "失败 = 空串 (前端回落标题)");
void fail;
console.log("room-summary ok");
