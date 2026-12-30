// 上下文窗口 (token)。transcript 里记的是 API 模型 id, 不带 `[1m]`, 所以按家族认:
// 本机 transcript 实测 Claude 5 家族 (opus / sonnet / fable) 与 opus-4-8 都跑到过 50 万以上,
// haiku-4-5 是 20 万。认不出的按 20 万 —— 宁可早提醒, 别等压缩了才说。
export const CONTEXT_WINDOWS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\[1m\]/i, 1_000_000],
  [/haiku/i, 200_000],
  [/(opus|sonnet|fable)[-\s]?(5|4[-.][6-9])/i, 1_000_000],
  // codebuddy 下的非 Claude 模型
  [/deepseek.*(v4\.1|flash)/i, 1_000_000],
  [/deepseek|gpt-4o|kimi|glm/i, 128_000],
];
export const contextWindowOf = (model: string): number =>
  CONTEXT_WINDOWS.find(([re]) => re.test(model))?.[1] ?? 200_000;
