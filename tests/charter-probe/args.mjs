// run.mjs 的参数校验 (纯函数, 单独成文件好让 tests/charter.test.ts 直接测, 不必起 run.mjs 的真模型流程)。
// --runs: 每格跑几遍, 必须是 ≥1 的整数 —— 0 遍会得到「0/0」空格还被写进结果表, 小数 / 非数字更是笔误, 一律报错, 不静默取整。
export const parseRuns = (v) => {
  const s = String(v).trim();
  if (!/^\d+$/.test(s) || Number(s) < 1) throw new Error(`--runs 要给 ≥1 的整数, 收到 ${JSON.stringify(v)}`);
  return Number(s);
};
