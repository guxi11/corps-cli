// 常数时间字符串比较: 口令 / 码的 hash 比较都走它 (`===` 在第一个不同字节就返回, 泄露前缀长度)。
// 只依赖 node 内建模块, 原住 shared/external.ts, 网页登录码 / 入网码也要用, 搬到这里 (external.ts 再导出)。
import { timingSafeEqual } from "node:crypto";

/** 常数时间比较 (长度不同也走一次 timingSafeEqual, 不靠提前返回泄露长度)。 */
export const secureEqual = (a: string, b: string): boolean => {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) { timingSafeEqual(ba, ba); return false; }
  return timingSafeEqual(ba, bb);
};
