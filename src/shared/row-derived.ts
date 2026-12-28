// 账本行的「由正文算出来的展示串」(题 / 交代摘要 / 一行摘要) 按行对象记忆化。
// 为什么: rolepage 的看板 / room 列表每次请求 (前端定时轮询) 都对每条 duty 的整段正文跑一遍正则与切句,
// 一份 done 回复动辄几 KB; CPU profile 里这一项占 web 路由耗时的大头 (stripMdMarks 自耗 ~1.6s / 60s)。
// 行是只读的 (fold 出来就不再变), 且 ledger 缓存会把同一批 MsgRow 对象跨请求留着, 所以 WeakMap 按对象记即可 ——
// room 重折出新对象就自然重算, 没有失效问题; 行被回收时条目随之回收, 不涨内存。
import type { MsgRow } from "./room.js";
import { rowText } from "./room.js";
import { closeBrief, dutyTitle, type CloseBrief } from "./duty-title.js";
import { clipLine, stripMdMarks } from "./std.js";

const memo = <R>(f: (row: MsgRow) => R): ((row: MsgRow) => R) => {
  const seen = new WeakMap<MsgRow, R>();
  return (row) => {
    if (seen.has(row)) return seen.get(row)!;
    const v = f(row);
    seen.set(row, v);
    return v;
  };
};

/** 派活正文的题 (第一句话)。 */
export const titleOfRow: (row: MsgRow) => string = memo((row) => dutyTitle(rowText(row)));
/** 关账回复的交代摘要。返回的对象是共享的, 调用方只读。 */
export const briefOfRow: (row: MsgRow) => CloseBrief = memo((row) => closeBrief(rowText(row)));
/** 正文去 markdown 记号后的头 HEAD 个字符 —— 与 `stripMdMarks(rowText(row)).slice(0, HEAD)` 逐字相同, 但长正文只清洗开头那截:
 *  预览 / 一行摘要 / 首问都只要头几十个字, 不必为它把几 KB 的回复整段过正则。
 *  清洗后的头不够长 (正文开头全是记号 / 空白) 就退回整段, 所以结果恒等。 */
export const HEAD = 256;
export const headOfRow: (row: MsgRow) => string = memo((row) => {
  const t = rowText(row);
  const h = t.length > HEAD * 4 ? stripMdMarks(t.slice(0, HEAD * 4)) : undefined;
  return (h && h.length > HEAD + 1 ? h : stripMdMarks(t)).slice(0, HEAD);
});
/** 一行摘要: 头 60 字; 无正文是空串, 由调用方补占位。 */
export const lineOfRow: (row: MsgRow) => string = memo((row) => clipLine(headOfRow(row), 60));
