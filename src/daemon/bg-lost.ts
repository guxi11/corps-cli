// 后台任务跨会话唤醒的接线 (设计 docs/design/bg-task-wake.md; 纯判定在 shared/cli-bg-tasks.ts)。
//
// 两件事:
//   · 重生补报 —— `--resume` 重生 (session/ensure-pane.ts, 一切重生只此一处) 记下「何时、哪份 transcript」;
//     过 settleMs 再看 (新版 CLI 会在重生后的第一轮自己补一条 status:"stopped" 的通知, 它补了就不重复说),
//     仍开着的就是通知永远不会来的那些: 对 holder 最近开的那条 duty 写一行 trigger sys:"bg-lost"。账本行 = 泵可靠投递、
//     reload 不丢、rolepage 可见 (notices 信箱投递失败即丢, 拿它补一条丢了的通知不成立)。
//   · 活任务不误催 —— 死叶子的 5 分钟早催落行前问 `waiting(uid)`: pane 活着且有 bgWaitMin 内起的未完成后台任务 =
//     CLI 会自己叫醒它, 这一拍不早催 (常规 remindMin / group / zombie 照旧)。
// 重生记录只在内存: daemon 在 settleMs 之内重启就漏报这一次, 退回死叶子催办 (它会把 holder 叫醒, 只是说不出丢了什么)。
import type { Logger } from "pino";
import { DAEMON, type Draft, type JudgeCtx, type RoomState, type Verdict, type Who } from "../shared/room.js";
import { bgLostText, bgLostTextsTo, dutyToNudge, lostAtRespawn, openBgTasks, reportedBgIds, SYS_BG_LOST, waitingOnBg, type OutputFacts } from "../shared/cli-bg-tasks.js";

/** 回看窗口: 起于重生前这么久之内的才算 (更早的早就不是它在等的了)。 */
export const BG_LOST_LOOKBACK_MS = 24 * 3600_000;
/** 重生后等多久再判: 给 CLI 自己补报 (重生后第一轮) 留出时间。 */
export const BG_LOST_SETTLE_MS = 2 * 60_000;

export interface BgLostDeps {
  log?: Pick<Logger, "info" | "warn">;
  now: () => number;
  /** hot: waitMin = 活任务挡早催的窗口 (0 = 不认); lost = 重生补报开关。 */
  cfg: () => { waitMin: number; lost: boolean };
  rooms: () => readonly string[];
  stateOf: (room: string) => RoomState | undefined;
  append: (room: string, d: Draft, extra?: Partial<JudgeCtx>) => Verdict;
  /** target → 成员 uid / 出生时刻; 不是成员 (裸会话) = undefined。 */
  memberOf: (target: string) => { uid: string; bornAt?: number } | undefined;
  /** uid → target; 远端成员 (transcript 在节点上) = undefined。 */
  targetOf: (uid: string) => string | undefined;
  /** 此刻绑定的 transcript (重生后可能已迁到 --resume 分叉出的新文件)。 */
  jsonlOf: (target: string) => string | undefined;
  /** transcript 尾部原文 (有界)。 */
  readTail: (jsonlPath: string) => string;
  statOf: (path: string) => OutputFacts | undefined;
  alive: (target: string) => Promise<boolean>;
  settleMs?: number;
}

export const createBgLostWatch = (p: BgLostDeps) => {
  const settleMs = p.settleMs ?? BG_LOST_SETTLE_MS;
  /** target → 最近一次重生 (before = 起新进程之前的时刻: 之前起的任务都属于旧进程)。 */
  const respawns = new Map<string, { before: number; oldJsonl: string }>();
  const states = (): RoomState[] => p.rooms().map(p.stateOf).filter((s): s is RoomState => !!s);
  /** 折此刻绑定的 transcript; 给了旧进程的 transcript 就先折它再接上现在的 —— 起的那几行在旧文件尾巴上一定读得到
   *  (--resume 分叉出的新文件以整段旧历史开头, 太长时尾读够不着), CLI 补报的通知只在新文件里。 */
  const tasksOf = (target: string, old?: string): ReturnType<typeof openBgTasks> => {
    const cur = p.jsonlOf(target);
    const raw = [old, cur && cur !== old ? cur : undefined].filter((x): x is string => !!x).map(p.readTail).join("\n");
    return raw ? openBgTasks(raw) : [];
  };

  const respawned = (target: string, oldJsonl: string, before: number): void => {
    if (!p.cfg().lost || !p.memberOf(target)) return;
    respawns.set(target, { before, oldJsonl });
  };

  const settle = (target: string, r: { before: number; oldJsonl: string }): number => {
    const who = p.memberOf(target);
    if (!who) return 0;
    const holder: Who = { kind: "wizard", id: who.uid };
    const all = states();
    const reported = reportedBgIds(bgLostTextsTo(all, holder));
    const lost = lostAtRespawn(tasksOf(target, r.oldJsonl), { before: r.before, floor: Math.max(r.before - BG_LOST_LOOKBACK_MS, who.bornAt ?? 0), reported });
    if (!lost.length) return 0;
    const duty = dutyToNudge(all, holder);
    if (!duty) { p.log?.info({ target, tasks: lost.map((t) => t.id) }, "bg-lost: 重生丢了后台任务, 但它名下没有开着的 duty, 不补行"); return 0; }
    // 不走唤醒预算 (同 overdue-remind): 预算用尽时 trigger 照写但 wake=[], 这条就静默丢了。
    const v = p.append(duty.room, {
      author: DAEMON, kind: "trigger", origin: "daemon", sys: SYS_BG_LOST, to: [holder], re: [duty.msg],
      text: bgLostText(duty.msg, lost, p.now(), p.statOf),
    }, { budget: Number.MAX_SAFE_INTEGER });
    if (!v.ok) { p.log?.warn({ target, room: duty.room, reason: v.reason }, "bg-lost: 写入被拒"); return 0; }
    p.log?.info({ target, room: duty.room, msg: duty.msg, tasks: lost.map((t) => t.id) }, "bg-lost: 补报重生丢掉的后台任务");
    return 1;
  };

  /** 看门狗节拍: 过了 settleMs 的重生记录逐个判掉 (一个 target 一次, 判完即删; 抛错也删 —— 宁漏报不刷屏)。 */
  const scan = (): number => {
    const now = p.now();
    let n = 0;
    for (const [target, r] of [...respawns]) {
      if (now - r.before < settleMs) continue;
      respawns.delete(target);
      try { n += settle(target, r); } catch (e) { p.log?.warn({ target, err: (e as Error).message }, "bg-lost: 判定失败"); }
    }
    return n;
  };

  /** 死叶子早催前问: 它是不是在等一个还活着的后台任务。 */
  const waiting = async (uid: string): Promise<boolean> => {
    const waitMs = p.cfg().waitMin * 60_000;
    const target = p.targetOf(uid);
    if (waitMs <= 0 || !target) return false;
    const reported = reportedBgIds(bgLostTextsTo(states(), { kind: "wizard", id: uid }));
    if (!waitingOnBg(tasksOf(target), { since: Math.max(p.now() - waitMs, p.memberOf(target)?.bornAt ?? 0), reported })) return false;
    try { return await p.alive(target); } catch { return false; }
  };

  return { respawned, scan, waiting, pending: (): number => respawns.size };
};
