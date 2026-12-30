// perceptron 判决兜底的 daemon 外壳 (判定在 shared/monitor-fallback.ts, 这里只接线: 读账本 / 探 pane / 换新 / 转 host)。
//
// 谁调: index.ts 把 `scan` 挂在 room-hub 已有的 30s 踢泵节拍上 (不新开常驻定时器), `preflight` 挂在唤醒投递前 (paste 口)。
// 「换新」= `sleepPane` 回收这个 monitor 的 pane (绑定与会话身份保留) + 写一条 `sys:monitor-recheck` trigger 叫它重判:
//   泵贴 trigger 时 injectText 发现 pane 没了就 `--resume` 起新 CLI, 新 CLI 重新 tools/list, 工具表重来一遍。
// 「转 host」= daemon 代写一条 perceive 判决 (by daemon) 把那句人话交给本 room 的 host, 走 room-hub 的 write 口, 账本去重
//   (判过的 awaitingVerdict 不再返回它, 所以不会重复转)。
// 「换过新」只记在内存: daemon 重启后同一句悬空人话最多多换一次新, 之后照旧转 host。
// 宁漏勿错杀: 换新只动空闲的 pane (正忙的等下一拍); 同一 monitor 近期换新次数有熔断; 判不出的 (没有 tools/list 记录) 不当「缺」。
import type { Logger } from "pino";
import { monitorsOf, whoKey, type MsgRow, type RoomState, type Who } from "../shared/room.js";
import { awaitingVerdict, judgeFallback, probeOf, recheckText, type MonitorFallbackCfg, type MonitorProbe } from "../shared/monitor-fallback.js";
import { createSpawnBreaker, type SpawnBreaker } from "./spawn-breaker.js";

export interface MonitorFallbackDeps {
  log?: Logger;
  now?: () => number;
  cfg: () => MonitorFallbackCfg;
  rooms: () => readonly RoomState[];
  /** monitor 的 uid → 它会话的 target。 */
  targetOf: (uid: string) => string | undefined;
  /** target 当前有活 attach 的 pane id; 睡着 / 没有 = undefined。 */
  paneOf: (target: string) => string | undefined;
  /** 最近发给这个 pane 的 tools/list (mcp-http 记的); 没记录 = undefined。 */
  served: (pane: string) => { face: ReadonlySet<string> | undefined } | undefined;
  isBusy: (target: string) => Promise<boolean>;
  recycle: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 写一条 trigger 叫 monitor 重判; true = 落账。re = 要重判的人话 id。 */
  nudge: (room: string, monitor: Who, text: string, re?: string) => boolean;
  /** 代写判决把人话交给本 room 的 host; true = 已写。 */
  handToHost: (room: string, row: MsgRow, why: string) => boolean;
  kick: () => void;
  breaker?: SpawnBreaker;
}

export interface MonitorFallbackStats { checked: number; probed: number; renewed: number; toHost: number; deferred: number; refused: number }

const DEFAULT_BREAKER = { maxAttempts: 3, windowMs: 30 * 60_000 };

export const createMonitorFallback = (deps: MonitorFallbackDeps) => {
  const now = (): number => deps.now?.() ?? Date.now();
  const breaker = deps.breaker ?? createSpawnBreaker(() => DEFAULT_BREAKER);
  /** room|msg → 换新时刻 (内存)。 */
  const renewed = new Map<string, number>();

  const probeOfTarget = (target: string): { pane: string | undefined; probe: MonitorProbe } => {
    const pane = deps.paneOf(target);
    return { pane, probe: pane ? probeOf(deps.served(pane)) : "unknown" };
  };

  /** 回收一个缺工具的 / 超时的 monitor pane (空闲才动, 带熔断)。 */
  type Recycle = "ok" | "busy" | "refused" | "failed";
  const recycleIdle = async (target: string, why: string): Promise<Recycle> => {
    if (await deps.isBusy(target)) return "busy";
    const v = breaker.gate("monitor-renew:" + target, now());
    if (!v.allow) {
      if (v.first) deps.log?.warn({ mod: "monitor-fallback", target, attempts: v.attempts, retryAt: v.retryAt }, "monitor 换新: 近期已换过多次, 暂停回收 (仍会按 afterMin 转 host)");
      return "refused";
    }
    const r = await deps.recycle(target);
    if (!r.ok) deps.log?.warn({ mod: "monitor-fallback", target, why, reason: r.reason }, "monitor 换新: 回收 pane 失败");
    else deps.log?.warn({ mod: "monitor-fallback", target, why }, "monitor 换新: 已回收 pane, 下次唤醒 --resume 重拿工具表");
    return r.ok ? "ok" : "failed";
  };

  /** 唤醒投递前: monitor 的 pane 手里没有 room_activate 就先回收, 让这次投递落到新 pane 上。 */
  const preflight = async (target: string): Promise<void> => {
    if (!deps.cfg().probe) return;
    const { pane, probe } = probeOfTarget(target);
    if (pane && probe === "missing") await recycleIdle(target, "preflight: tools/list 里没有 room_activate");
  };

  const scan = async (): Promise<MonitorFallbackStats> => {
    const cfg = deps.cfg();
    const stats: MonitorFallbackStats = { checked: 0, probed: 0, renewed: 0, toHost: 0, deferred: 0, refused: 0 };
    const t = now();
    const live = new Set<string>();
    const probedTargets = new Set<string>();
    for (const s of deps.rooms()) {
      const monitor = monitorsOf(s)[0];
      if (!monitor) continue;
      const target = deps.targetOf(monitor.id);
      if (!target) continue;
      const { pane, probe } = probeOfTarget(target);
      // A 自检 (不等人话): 一个 monitor 每拍只查一次, 缺 room_activate 的空闲 pane 立刻回收。
      if (cfg.probe && pane && probe === "missing" && !probedTargets.has(target)) {
        probedTargets.add(target);
        stats.probed++;
        if ((await recycleIdle(target, "probe: tools/list 里没有 room_activate")) === "ok") stats.renewed++;
      }
      const row = awaitingVerdict(s, t);
      if (!row) continue;
      stats.checked++;
      const key = s.id + "|" + row.id;
      live.add(key);
      const after = probeOfTarget(target);   // 上面可能刚回收过: 重读 pane 状态
      const delivered = (s.members.get(whoKey(monitor))?.seen ?? 0) >= row.seq;
      const renewedAt = renewed.get(key);
      let action = judgeFallback({ now: t, row, ...(renewedAt !== undefined ? { renewedAt } : {}), delivered, paneGone: !after.pane, probe: after.probe }, cfg);
      // 一直忙着换不了新: 已经过了「换新 + 等」的总时限就不再等它了。
      if (action === "renew" && cfg.afterMin > 0 && t - row.at >= (cfg.reactMin + cfg.afterMin) * 60_000 && after.pane && (await deps.isBusy(target))) action = "host";
      if (action === "wait") continue;
      if (action === "renew") {
        const r = after.pane ? await recycleIdle(target, "timeout/无 pane: " + row.id + " 无判决") : "ok";
        if (r === "busy") stats.deferred++;
        // 缺工具又正忙: 不记「换过」, 等它闲下来真回收 (总时限到了上面改走 host); 其余 (含熔断 / 回收失败) 记下, 之后按 afterMin 转 host。
        if (r === "busy" && after.probe === "missing") continue;
        renewed.set(key, t);
        if (r === "ok") stats.renewed++;
        // 补投一条 trigger: 新 pane / 忙完的 pane 重判这一句 (只写一次)。
        if (renewedAt === undefined && deps.nudge(s.id, monitor, recheckText(row.id), row.id)) deps.kick();
        continue;
      }
      // host
      const why = "perceptron 未在 " + (cfg.reactMin + cfg.afterMin) + " 分钟内判决 (换新后仍无), 交 host";
      if (deps.handToHost(s.id, row, why)) {
        stats.toHost++;
        renewed.delete(key);
        deps.log?.warn({ mod: "monitor-fallback", room: s.id, msg: row.id, monitor: target }, "monitor 判决兜底: 转 host");
        deps.kick();
      }
    }
    for (const k of [...renewed.keys()]) if (!live.has(k)) renewed.delete(k);   // 判过 / 老了的清掉
    return stats;
  };

  return { scan, preflight };
};
