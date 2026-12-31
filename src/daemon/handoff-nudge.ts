// 交接提醒 (人 z 2026-12-31: 宪章不讲「何时交接」, 由 daemon 在越线的时机随注入带上)。
// 纯函数: 节流判定 + 文案; 状态 (每个 sid 一份) 与读 transcript 留在 index.ts 的边界处。

export interface HandoffSeen { readonly ctx: number; readonly probes: number }
export interface HandoffVerdict { readonly fire: boolean; readonly first: boolean; readonly next: HandoffSeen }

const STEP_CTX = 50_000;
const STEP_PROBES = 40;

/** 越线后的节流: 首次越线必提 (带完整指引); 之后每涨 50k 上下文或又过 40 次注入再提一次短句 —— 以前每段会话
 *  只提一次 (12-07: 单会话 cacheRead 最高 66M, 提一次等于没提)。 */
export const judgeHandoff = (ctx: number, line: number, prev: HandoffSeen | undefined): HandoffVerdict => {
  if (ctx < line) return { fire: false, first: false, next: prev ?? { ctx, probes: 0 } };
  if (!prev) return { fire: true, first: true, next: { ctx, probes: 0 } };
  if (ctx - prev.ctx < STEP_CTX && prev.probes < STEP_PROBES) return { fire: false, first: false, next: { ctx: prev.ctx, probes: prev.probes + 1 } };
  return { fire: true, first: false, next: { ctx, probes: 0 } };
};

const k = (n: number): string => `${Math.round(n / 1000)}k`;
const REMEMBER_FIRST = "必须让下一个成员开局就知道的规矩先 `wizard_remember`, 没有就不记";

/** 首次越线给完整指引 (交接 ≠ 压缩 / 何时交 / 离不开怎么办 / 缓存账); 之后只给一句短的。 */
export const handoffNudgeText = (ctx: number, first: boolean): string => first
  ? `你的上下文已到 ${k(ctx)}: 交接不是压缩, 别等快满 —— 大 ctx 每轮都在付钱, 缓存一冷还要整段重写。手上这摊活告一段落、或往后的活不再依赖前面的大段材料, 就 \`handoff({brief})\` 压成简报重开 (${REMEMBER_FIRST}); 还在一件离不开这些材料的活中间, 做完这一段再交。`
  : `你的上下文已到 ${k(ctx)}: 该判断要不要 \`handoff\` 了 —— 手上这摊活告一段落、或往后的活不再依赖前面的大段材料, 就交接 (${REMEMBER_FIRST}); 还在一件离不开它们的活中间, 做完这一段再交`;
