// perceptron (monitor) 的判决兜底 —— 纯判定。
//
// 绑定 room 里没点名的人话只唤醒 monitor、不开 duty、不给 host (room.ts toMonitor); monitor 不判 (工具面缺 room_activate /
// pane 死了 / 卡住), 这句人话就静默悬空 (2026-12-30: 飞书两条人话 "push" / "这几个不留了" 8:13 起丢了一上午)。
// 兜底两级, 都由 daemon 在 room-hub 30s 的节拍上跑 (daemon/monitor-fallback.ts):
//   换新 (renew)  —— 回收这个 monitor 的 pane (下一次唤醒 --resume 起新 CLI, 重新拿一遍工具表), 并补投一条 trigger 叫它重判;
//   转 host       —— 换新后仍无判决: daemon 代写一条 perceive 判决把这句人话交给本 room 的 host。
// 触发有两路: A 自检 (daemon 记着发给这个 pane 的 tools/list, 里面没有 room_activate → 不等任何超时立刻换新);
// B 超时 (人话落账后 reactMin 分钟没判决 → 换新; 换新后再过 afterMin 分钟 → 转 host)。
// 「判过」= 有判决 (含空判决 = 判不回应, 由 /room/activate 落成 to:[] 的 perceive) 或已被 assign 开了账。
import { isBoundRoom, wasActivated, type MsgRow, type RoomState } from "./room.js";
import { SYSTEM_HEAD } from "./brand-ids.js";

export interface MonitorFallbackCfg {
  /** 人话落账后多少分钟 monitor 还没判决 → 换新; 0 = 关这一级 (A 自检另由 probe 管)。 */
  reactMin: number;
  /** 换新后再多少分钟仍没判决 → 转 host; 0 = 关这一级。 */
  afterMin: number;
  /** A 自检: 发给 monitor pane 的 tools/list 里没有 room_activate 就立刻换新 (不等 reactMin)。 */
  probe: boolean;
}
export const MONITOR_FALLBACK_DEFAULTS: MonitorFallbackCfg = { reactMin: 1, afterMin: 3, probe: true };
/** 比这更老的未判人话不再兜底 (历史账不翻出来唤醒 host)。 */
export const MONITOR_FALLBACK_MAX_AGE_MS = 2 * 3600_000;
export const SYS_MONITOR_RECHECK = "monitor-recheck";

/** 这句人话判过了没有: 有判决 (含空判决) 或已开出 assign 账 / 旧 activate trigger。 */
export const wasJudged = (s: RoomState, msgId: string): boolean => wasActivated(s, msgId) || s.verdicts.has(msgId);

/** 本 room 里还在等 monitor 的那一行: 最后一条人话 (judgeActivate 只收它), 带 monitor 标记、没判过、没老到不翻。 */
export const awaitingVerdict = (s: RoomState, now: number, maxAgeMs = MONITOR_FALLBACK_MAX_AGE_MS): MsgRow | undefined => {
  if (!isBoundRoom(s.id)) return undefined;
  const last = [...s.msgs].reverse().find((m) => m.author.kind === "human" && m.kind === "say");
  return last && last.monitor === true && !wasJudged(s, last.id) && now - last.at <= maxAgeMs ? last : undefined;
};

/** monitor 的 pane 手里有没有 room_activate: ok = 发出去的 tools/list 里有; missing = 发了但没有 (或发的是默认面); unknown = 没记录 (daemon 重启过 / 还没 list)。 */
export type MonitorProbe = "ok" | "missing" | "unknown";
export const probeOf = (served: { face: ReadonlySet<string> | undefined } | undefined, tool = "room_activate"): MonitorProbe =>
  !served ? "unknown" : served.face?.has(tool) ? "ok" : "missing";

export interface FallbackInput {
  now: number;
  /** 等判决的那一行 (落账时刻)。 */
  row: Pick<MsgRow, "at">;
  /** 已换新过的时刻 (daemon 内存; 没换过 = undefined)。 */
  renewedAt?: number;
  /** monitor 已经读过这一行 (游标越过了它)。 */
  delivered: boolean;
  /** monitor 现在没有活 pane。 */
  paneGone: boolean;
  probe: MonitorProbe;
}
export type FallbackAction = "wait" | "renew" | "host";

/** 这一拍对这句悬空人话做什么 (纯)。 */
export const judgeFallback = (i: FallbackInput, cfg: MonitorFallbackCfg): FallbackAction => {
  const reactMs = cfg.reactMin * 60_000, afterMs = cfg.afterMin * 60_000;
  const renewed = i.renewedAt !== undefined;
  const missing = cfg.probe && i.probe === "missing";
  if (!renewed) {
    if (missing) return "renew";                                         // A: 工具面缺 room_activate, 不等
    if (i.delivered && i.paneGone && cfg.reactMin > 0) return "renew";   // 读了却没 pane = 死在半路, 不等
    if (cfg.reactMin > 0) return i.now - i.row.at >= reactMs ? "renew" : "wait";
    return cfg.afterMin > 0 && i.now - i.row.at >= afterMs ? "host" : "wait"; // 关了换新这一级: 直接按 afterMin 数
  }
  if (missing) return "host";                                            // 换过新还缺: 再等也不会有
  return cfg.afterMin > 0 && i.now - (i.renewedAt as number) >= afterMs ? "host" : "wait";
};

/** daemon 写进 trigger 行的话: 叫 monitor 重判一句已经落账的人话。 */
export const recheckText = (msgId: string): string =>
  SYSTEM_HEAD + "人话 " + msgId + " 还没有你的判决 (你的会话被换新过): 读一下本 room 账本, 然后对它 room_activate (re=" + msgId + ", to 写应回应者或 host; 不用回应就 to 留空)。";
