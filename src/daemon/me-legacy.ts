// 启动时一次性退役旧编码遗留的 me 注册记录 (shared/me-legacy.ts 判「谁是旧的」)。
// 只改注册表: transcript / 账本 / mirror-attachments 都不动。drop 前逐条再核: 有存活 pane 或手上有未关 duty 就跳过并 warn。
import { legacyMeTargets } from "../shared/me-legacy.js";

export interface RetireDeps {
  /** 注册表里全部 target。 */
  targets: readonly string[];
  /** 这个 me 此刻 pane 是否活着 (冷 attach 不算)。 */
  alive: (target: string) => Promise<boolean>;
  /** 这个 me 跨 room 手上有没有未关 duty (要扫账本, 所以排在 alive 之后)。 */
  holdsOpenDuty: (target: string) => boolean;
  /** 动手前备份注册表 (有东西要 drop 才调, 至多一次)。 */
  backup: () => void;
  drop: (target: string) => void;
  warn: (o: { target: string; why: string }, msg: string) => void;
}

/** 返回实际 drop 掉的 target。幂等: drop 后没有候选, 再跑是空操作。 */
export const retireLegacyMe = async (d: RetireDeps): Promise<string[]> => {
  const verdicts = await legacyMeTargets(d.targets).reduce<Promise<{ target: string; why?: string }[]>>(async (accP, target) => {
    const acc = await accP;
    const why = (await d.alive(target)) ? "pane alive" : d.holdsOpenDuty(target) ? "open duty" : undefined;
    return [...acc, { target, ...(why ? { why } : {}) }];
  }, Promise.resolve([]));
  verdicts.filter((v) => v.why).forEach((v) => d.warn({ target: v.target, why: v.why! }, "legacy me retire skipped"));
  const ok = verdicts.filter((v) => !v.why).map((v) => v.target);
  if (!ok.length) return [];
  d.backup();
  ok.forEach(d.drop);
  return ok;
};
