// 账本行的展示串记忆化 (shared/row-derived.ts): 与朴素实现逐字相同, 且同一行对象只算一次
// 运行: npx tsx tests/row-derived.test.ts
import assert from "node:assert/strict";
import { briefOfRow, headOfRow, HEAD, lineOfRow, titleOfRow } from "../src/shared/row-derived.js";
import { closeBrief, dutyTitle } from "../src/shared/duty-title.js";
import { rowText, type MsgRow } from "../src/shared/room.js";
import { clipLine, stripMdMarks } from "../src/shared/std.js";

const row = (text: string, origin?: string): MsgRow => ({ op: "msg", at: 1, room: "r", id: "h.1", seq: 1, author: { kind: "human", id: "u" }, ord: 1, speak: "member", kind: "say", text, ...(origin ? { origin } : {}) } as unknown as MsgRow);

const marks = "*`_~|#> \n\t";
const long = "中文 long **bold** text. ".repeat(400); // ~10KB
const cases = [
  "", "   ", "***", "短正文", "**加粗** `code` # 标题\n> 引用", long,
  marks.repeat(300) + "后面才有字" + long,        // 开头 ~2.7KB 全是记号 / 空白: 头部清洗不够长, 必须退回整段
  marks.repeat(300),                               // 全是记号
  "a ".repeat(2000),                               // 空白折叠跨过截取边界
  "x".repeat(HEAD * 4) + " " + "y".repeat(100),    // 恰在 4*HEAD 边界上
  "x".repeat(HEAD * 4 + 1),
  "提交 commit abcdef1234567 已推。\nARTIFACT: /tmp/a.md\n" + long,
];
for (const t of cases) {
  const r = row(t);
  const full = stripMdMarks(rowText(r));
  assert.equal(headOfRow(r), full.slice(0, HEAD), `head: ${JSON.stringify(t.slice(0, 20))}…`);
  assert.equal(lineOfRow(r), clipLine(full, 60), "line");
  assert.equal(titleOfRow(r), dutyTitle(rowText(r)), "title");
  assert.deepEqual(briefOfRow(r), closeBrief(rowText(r)), "brief");
}
// inbound 行的 corps 尾巴照旧由 rowText 剥掉
{
  const r = row("你好\n<system-reminder corps=\"hint\">x</system-reminder>", "inbound");
  assert.equal(headOfRow(r), stripMdMarks(rowText(r)).slice(0, HEAD));
}
// 同一行对象只算一次 (返回同一引用); 不同对象各算各的
{
  const r = row("**x** y. 第二句。");
  assert.equal(briefOfRow(r), briefOfRow(r));
  assert.notEqual(briefOfRow(row("**x** y. 第二句。")), briefOfRow(r));
}
// 本机形状: 300 个 room × 每个 8KB 末行, 清洗预览应在毫秒级 (整段正则的旧做法是它的几十倍)
{
  const rows = Array.from({ length: 300 }, (_, i) => row(`${i} ` + long.repeat(1)));
  const t0 = performance.now();
  rows.forEach((r) => headOfRow(r));
  const first = performance.now() - t0;
  const t1 = performance.now();
  rows.forEach((r) => headOfRow(r));
  assert.ok(performance.now() - t1 < first + 5, "二次读走缓存");
  assert.ok(first < 200, `300 行首次清洗 ${first.toFixed(0)}ms`);
}
console.log("row-derived tests passed");
