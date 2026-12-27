import { BIRTH_WAIT_MS } from "./inject.js";

/** 出生窗口: newSession / cloneSession 起 pane 到 attach 之间 (store 里还没有绑定) 的在途状态。纯内存, 不认识绑定表。 */
export const createBirth = () => {
  // 正在出生、还没 attach 的会话 sid: 新会话 (spawn 时 jsonl 就预建了) 与认下了的分叉
  // 文件。同一个 cwd 下别的 target 的迁移 / 自愈 / 分叉跟随也在扫这个目录里「新出现的
  // jsonl」, 不挡住的话它会先一步把别人的新会话认走, 正主 attach 时反撞 "already bound"。
  const inFlightSids = new Set<string>();
  // 已 spawn、还没 attach 的 pane: 克隆要先说开场白、等分叉文件才能绑定, 这段里它在
  // tmux 里活着却不在任何绑定上 —— 孤儿清扫必须认得它, 不能只靠进程年龄宽限。
  const spawningPanes = new Set<string>();
  // 正在出生 (newSession / cloneSession 还没 attach) 的 target: 这段里 store 还没有绑定,
  // injectText 的「no mirror attached」不能算 gone —— gone 的语义是「重试也贴不进去」,
  // 而出生窗口只是还没生出来。room 泵会把 gone 写成一条进群的「没有会话 (已被结束)」诊断:
  // 新群引导的 guide 先落账人话再起 pane, 泵在这几百毫秒里探到 gone 就误报了 (2026-11-23 现场)。
  const birthInFlight = new Map<string, number>();
  // 等这个 target 出生落定的投递 (见 boundOrRestored): 最后一次 endBirth 时一起放行。
  const birthWaiters = new Map<string, Array<() => void>>();
  const beginBirth = (target: string): void => { birthInFlight.set(target, (birthInFlight.get(target) ?? 0) + 1); };
  const endBirth = (target: string): void => {
    const n = (birthInFlight.get(target) ?? 0) - 1;
    if (n > 0) { birthInFlight.set(target, n); return; }
    birthInFlight.delete(target);
    const waiters = birthWaiters.get(target) ?? [];
    birthWaiters.delete(target);
    for (const wake of waiters) wake();
  };
  const birthing = (target: string): boolean => (birthInFlight.get(target) ?? 0) > 0;
  /** 出生落定 (或等满 BIRTH_WAIT_MS) 才 resolve; 不在出生就立刻 resolve。永不 reject。 */
  const birthSettled = (target: string): Promise<void> => {
    if (!birthing(target)) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = (): void => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        const left = (birthWaiters.get(target) ?? []).filter((w) => w !== wake);
        if (left.length) birthWaiters.set(target, left); else birthWaiters.delete(target);
        resolve();
      }, BIRTH_WAIT_MS);
      birthWaiters.set(target, [...(birthWaiters.get(target) ?? []), wake]);
    });
  };
  return { inFlightSids, spawningPanes, beginBirth, endBirth, birthing, birthSettled };
};
