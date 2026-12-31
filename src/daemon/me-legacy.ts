// .me 独占 (人 z 2026-12-31 硬要求): 同一个人任一时刻只许一个 me 身份 / 会话, 多余的自动退役, 不等人手工 /kill。
// 留谁的判据在 shared/me-legacy.ts `extraMeTargets` (现行编码优先, 其次 stamp 最新)。
// 启动时 + 周期性把多余的 me 整个退役: 注册表记录、mirror 绑定、活着的 pane 一并清掉。
// 以前只 drop 注册表记录 (「transcript / 账本 / mirror-attachments 都不动」), 绑定还在 → settleAll / 查名册时按 slot 名 `me` 把它
// 重新登记成 worker, 裸名 `.me` 与 peek_peer("me") 反而被旧会话占着 (2026-12-31 实测)。transcript / 账本仍不动 (历史照读)。
// z 已授权杀多余分身: 多余的 pane 空闲 / 正忙都退; 只有它手上还有未关 duty 才跳过并 warn (退了 duty 就成孤账), 下一轮周期再试。
// 被保留的那个一个字节都不动 (身份 / 记忆 / 会话原样)。
import { extraMeTargets, isMeTarget, type MeCandidate } from "../shared/me-legacy.js";

export interface RetireDeps {
  /** 注册表 + 聊天花名册里的全部 target (含只剩绑定、没有注册记录的)。 */
  targets: readonly string[];
  /** 每个 target 的新旧戳 (max(创建, 最近 transcript 写入)); 只在没有现行编码的重复 me 之间比新旧时用。 */
  stampOf: (target: string) => number;
  /** 这个 me 跨 room 手上有没有未关 duty (要扫账本, 所以排在 alive / busy 之后)。没有注册记录 = 没有。 */
  holdsOpenDuty: (target: string) => boolean;
  /** 动手前备份注册表 (有东西要 drop 才调, 至多一次)。 */
  backup: () => void;
  /** 杀 pane + 摘 mirror 绑定 (MirrorBridge.killPane): 不摘的话下一次落名会把记录原样复活。 */
  release: (target: string) => Promise<void>;
  drop: (target: string) => void;
  warn: (o: { target: string; why: string }, msg: string) => void;
}

/** 返回实际退役的 target。幂等: 退役后没有多余的, 再跑是空操作。 */
export const retireLegacyMe = async (d: RetireDeps): Promise<string[]> => {
  // 只给 me target 算戳: stampOf 要读 transcript 尾, 名册上千个 target 每 10 分钟全读一遍曾一口气堵事件循环 ~1.8s。
  const cands: MeCandidate[] = [...new Set(d.targets)].filter(isMeTarget).map((target) => ({ target, stamp: d.stampOf(target) }));
  const verdicts = extraMeTargets(cands).map((target) => ({ target, ...(d.holdsOpenDuty(target) ? { why: "open duty" } : {}) }));
  verdicts.filter((v) => v.why).forEach((v) => d.warn({ target: v.target, why: v.why! }, "extra me retire skipped"));
  const ok = verdicts.filter((v) => !v.why).map((v) => v.target);
  if (!ok.length) return [];
  d.backup();
  for (const t of ok) { await d.release(t); d.drop(t); }
  return ok;
};
