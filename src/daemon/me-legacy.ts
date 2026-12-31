// .me 全局唯一 (人 z 2026-12-31 硬要求): 同一个人任一时刻只许一个 me 身份 / 会话, 现行编码 (`user:~…#me`) 是唯一保留的。
// 启动时 + 周期性把旧编码遗留的 me (shared/me-legacy.ts 判「谁是旧的」) 整个退役: 注册表记录、mirror 绑定、活着的 pane 一并清掉。
// 以前只 drop 注册表记录 (「transcript / 账本 / mirror-attachments 都不动」), 绑定还在 → settleAll / 查名册时按 slot 名 `me` 把它
// 重新登记成 worker, 裸名 `.me` 与 peek_peer("me") 反而被旧会话占着 (2026-12-31 实测)。transcript / 账本仍不动 (历史照读)。
// drop 前逐条再核: 手上有未关 duty 或 pane 正忙就跳过并 warn, 下一轮周期再试 —— 不替人打断正在做的事。
import { legacyMeTargets } from "../shared/me-legacy.js";

export interface RetireDeps {
  /** 注册表 + 聊天花名册里的全部 target (含只剩绑定、没有注册记录的)。 */
  targets: readonly string[];
  /** 这个 me 此刻 pane 是否活着 (冷 attach 不算)。 */
  alive: (target: string) => Promise<boolean>;
  /** 活着的 pane 此刻是否在一轮之中。 */
  busy: (target: string) => Promise<boolean>;
  /** 这个 me 跨 room 手上有没有未关 duty (要扫账本, 所以排在 alive / busy 之后)。没有注册记录 = 没有。 */
  holdsOpenDuty: (target: string) => boolean;
  /** 动手前备份注册表 (有东西要 drop 才调, 至多一次)。 */
  backup: () => void;
  /** 杀 pane + 摘 mirror 绑定 (MirrorBridge.killPane): 不摘的话下一次落名会把记录原样复活。 */
  release: (target: string) => Promise<void>;
  drop: (target: string) => void;
  warn: (o: { target: string; why: string }, msg: string) => void;
}

/** 返回实际退役的 target。幂等: 退役后没有候选, 再跑是空操作。 */
export const retireLegacyMe = async (d: RetireDeps): Promise<string[]> => {
  const verdicts = await legacyMeTargets([...new Set(d.targets)]).reduce<Promise<{ target: string; why?: string }[]>>(async (accP, target) => {
    const acc = await accP;
    const why = d.holdsOpenDuty(target) ? "open duty" : (await d.alive(target)) && (await d.busy(target)) ? "busy" : undefined;
    return [...acc, { target, ...(why ? { why } : {}) }];
  }, Promise.resolve([]));
  verdicts.filter((v) => v.why).forEach((v) => d.warn({ target: v.target, why: v.why! }, "legacy me retire skipped"));
  const ok = verdicts.filter((v) => !v.why).map((v) => v.target);
  if (!ok.length) return [];
  d.backup();
  for (const t of ok) { await d.release(t); d.drop(t); }
  return ok;
};
