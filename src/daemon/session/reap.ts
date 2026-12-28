import { sleep } from "../../shared/std.js";
import { activeBackends } from "../../shared/cli-backends.js";
import { isOurTmuxSession } from "../../shared/tmux-session.js";
import { idleSkipReason, idleThresholdMs, lastActiveOf, paneBornAt } from "../idle-reap.js";
import { runTmux } from "../spawn-tmux.js";
import { liveSessionPids } from "../corps-session.js";
import { psSnap } from "./pane-io.js";
import { queues, ORPHAN_GRACE_MS, RECENT_TALK_MS } from "./inject.js";
import type { MirrorDeps, AttachState } from "./types.js";
import type { Reaper } from "./views.js";
import type { SessionTable } from "./table.js";


export interface ReaperDeps extends MirrorDeps {
  seenAt: Map<string, number>;
  transcriptActiveAt: (target: string) => number;
  spawningPanes: Set<string>;
  detach: (a: AttachState, reason: string) => void;
  paneSnapshot: () => Promise<{ rows: string[][]; watchedBy: Map<string, boolean> } | undefined>;
  putDownPane: (pane: string, watchedBy: Map<string, boolean>) => Promise<string | undefined>;
  allTargets: () => string[];
  paneOf: (target: string) => string;
}
/** 回收: 空闲 pane / 超上限 pane / 生到一半的孤儿 (S20 里的 reap*)。只收 pane, 绑定与身份留着。 */
export const createReaper = (table: SessionTable, deps: ReaperDeps) => {
  const { cfg, log } = deps;
  const { byTarget } = table;
  const { seenAt, transcriptActiveAt, spawningPanes, detach, paneSnapshot, putDownPane, allTargets, paneOf } = deps;
  const reapIdle: Reaper["reapIdle"] = async (idleMs, skip, waiting) => {
    const now = Date.now();
    const reaped: string[] = [];
    const skipped: Record<string, string> = {};
    if (idleMs <= 0 && !((waiting?.ms ?? 0) > 0 && waiting?.targets.size)) return { reaped, skipped };
    const snap = await paneSnapshot();
    if (!snap) return { reaped, skipped };
    // pane 里 shell 的年龄 = 这个 pane 被本进程 (或更早) spawn / respawn 出来的时刻。resume
    // 出来的 pane 不会写新的 transcript 记录, 只信 transcript 会让刚重生的 pane 下一轮就被收。
    const ps = await psSnap();
    const bornAtOf = new Map(snap.rows.map(([id = "", , , pid = ""]) => [id, paneBornAt(now, ps.etimes.get(Number(pid)))] as const));
    for (const target of allTargets()) {
      const pane = paneOf(target);
      // 没活 pane 的绑定 (已经睡着的 / spawn-mode) 不是候选。
      if (!pane || !snap.watchedBy.has(pane)) continue;
      const a = byTarget.get(target);
      const sessionId = a?.sessionId || deps.store.get(target)?.sessionId || "";
      const lastActiveAt = lastActiveOf({ seenAt: seenAt.get(target), transcriptAt: transcriptActiveAt(target), paneBornAt: bornAtOf.get(pane) });
      // 「不欠活」(短档名单) 的成员走更短的阈值; 关着普通档时其余成员阈值为 0 = 不是候选, 不进 skipped (免得每轮刷一屏 disabled)。
      const limitMs = idleThresholdMs(idleMs, waiting?.ms ?? 0, !!waiting?.targets.has(target));
      if (limitMs <= 0) continue;
      const why = idleSkipReason({
        lastActiveAt,
        watched: !!snap.watchedBy.get(pane),
        inFlight: spawningPanes.has(pane) || (!!sessionId && queues.has(sessionId)),
        veto: skip?.(target, sessionId),
      }, now, limitMs);
      if (why) { if (why !== "recent") skipped[target] = why; continue; }
      const down = await putDownPane(pane, snap.watchedBy);
      if (down) { skipped[target] = down; continue; }
      if (a) detach(a, "idle reap");
      // 不碰 store —— 绑定 / 身份留着, 下一条 inbound 走 dead-pane `--resume` 复活。
      reaped.push(target);
      log.info({ target, sessionId, pane, idleMin: Math.round((now - lastActiveAt) / 60_000), thresholdMin: Math.round(limitMs / 60_000), shortTier: !!waiting?.targets.has(target) }, "mirror idle reap — pane killed, binding kept");
    }
    return { reaped, skipped };
  };
  const reapUnborn: Reaper["reapUnborn"] = async (names) => {
    const want = new Set(names.flatMap((n) => [n, `.${n}`]));
    if (!want.size) return [];
    const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{session_name}\t#{window_name}\t#{pane_pid}"]);
    if (snap.code !== 0) return [];
    // 「生到一半」只可能是上一个进程留下的: 本进程自己 spawn 的 pane (名字被 sweepUnborn
    // 腾出后同名重生、或 spawnTmux 等 TUI 就绪那十几秒里还没回 pane id 的) 一律不碰 ——
    // pane 的 shell 比本进程年轻就是本进程生的。拿不到年龄 = 认不出, 不收。
    const ps = await psSnap();
    const bornBeforeUs = (pid: string): boolean => (ps.etimes.get(Number(pid)) ?? 0) > process.uptime();
    const doomed = snap.stdout.split("\n").filter(Boolean).map((l) => l.split("\t"))
      .filter(([, session, win = "", pid = ""]) => isOurTmuxSession(cfg, session ?? "") && want.has(win) && bornBeforeUs(pid))
      .map(([pane = ""]) => pane);
    const killed: string[] = [];
    for (const pane of doomed) {
      // 绑定现查: 逐个收的 await 期间别人可能刚 attach 上。
      if (spawningPanes.has(pane) || allTargets().some((t) => paneOf(t) === pane)) continue;
      // 与 killPane 同款前戏: Esc 给可能已起来的 CLI 一个收束落盘的机会。
      await runTmux(["send-keys", "-t", pane, "Escape"]);
      await sleep(250);
      if ((await runTmux(["kill-pane", "-t", pane])).code === 0) killed.push(pane);
    }
    return killed;
  };
  const reapOverflow: Reaper["reapOverflow"] = async (max, skip, opts) => {
    const now = Date.now();
    const reaped: string[] = [];
    const skipped: Record<string, string> = {};
    const orphans: string[] = [];
    // 一次 list-panes 同时回答「活着吗」和「有人盯着吗」(见 paneSnapshot)。
    const snap = await paneSnapshot();
    if (!snap) return { reaped, orphans, skipped };
    const { rows, watchedBy } = snap;
    const putDown = (pane: string): Promise<string | undefined> => putDownPane(pane, watchedBy);
    const targets = allTargets();
    // 孤儿: 住在 daemon 自己的 tmux session 里、却没有任何绑定指着它的 pane —— 绑定
    // 丢了 pane id (restore 认不出 → 下一条消息另起新 pane, 旧 pane 不杀) 之后留下的。
    // 没有地址能再叫到它, 却不在下面 `live` 的账上, 攒多少都触不到上限; 所以不占
    // 名额、不等超限, 见到就收。刚起的 pane 在 attach 之前也长这样 (并发 spawn),
    // 用 window_activity 留一段宽限。只收会话 pane: pane 的进程树里有注册表登记且
    // 还活着的 CLI 进程才算 (pane_pid 是 shell, CLI 是它的子孙, 所以沿 ps 快照往下
    // 找)。不看注册表的 `tmux` 字段 —— codebuddy 的注册表没有它, 那条路对 codebuddy
    // 全盲。普通 pane (人自己开的 shell / ssh / 编辑器, 会话已退回 shell 的) 树里
    // 没有注册表 pid, 一律跳过 —— 认不出就不动。
    const regPids = new Set(activeBackends().flatMap((b) => [...liveSessionPids(b.homeDir)]));
    // store 里还指着它的绑定 (detach-only 回收 / 死 pane 保留的绑定): 这些 pane 不是孤儿,
    // 孤儿清扫不许收 —— 否则「只 detach 不 kill」的保护马上被自己拆掉。
    const storeBoundPanes = new Set(Object.values(deps.store.all()).map((r) => (r.tmuxPane ?? "").trim()).filter(Boolean));
    const ps = await psSnap();
    // 沿进程树找注册表 pid; 找到返回那个 pid (它的 etimes 供宽限判), 找不到返回 0。
    const hostedBy = (pid: number): number => {
      const seen = new Set<number>();
      const stack = [pid];
      while (stack.length) {
        const p = stack.pop() ?? 0;
        if (regPids.has(p)) return p;
        if (seen.has(p)) continue;
        seen.add(p);
        for (const k of ps.kids.get(p) ?? []) stack.push(k);
      }
      return 0;
    };
    for (const [pane = "", , session, pid] of rows) {
      // 绑定现查而非用开头的快照: 前面几轮 putDown 的 await 期间别人可能刚 attach 上。
      if (!isOurTmuxSession(cfg, session ?? "") || spawningPanes.has(pane) || storeBoundPanes.has(pane) || allTargets().some((t) => paneOf(t) === pane)) continue;
      const cliPid = hostedBy(Number(pid) || 0);
      if (!cliPid) continue;
      // 宽限按 CLI 进程年龄, 不按 window_activity: TUI 重绘会让它永远「刚动过」。
      // 拿不到年龄按刚生算 (跳过): 认不出就不收。
      if ((ps.etimes.get(cliPid) ?? 0) * 1000 < ORPHAN_GRACE_MS) continue;
      const why = await putDown(pane);
      if (why) { skipped[pane] = why; continue; }
      orphans.push(pane);
      log.info({ pane, cliPid, cliAgeHours: Math.round((ps.etimes.get(cliPid) ?? 0) / 3600) }, "mirror pane cap — orphan pane killed (no binding)");
    }
    const live = targets.filter((t) => watchedBy.has(paneOf(t)));
    let over = live.length - max;
    if (over <= 0) return { reaped, orphans, skipped };
    // 超了才 stat: 最久没动的先收。还没写过 transcript 的是刚起的 pane, 按"此刻"算。
    const mtimeOf = (target: string): number => transcriptActiveAt(target) || now;
    const oldestFirst = live.map((target) => ({ target, mtime: mtimeOf(target) })).sort((x, y) => x.mtime - y.mtime);
    for (const { target, mtime } of oldestFirst) {
      if (over <= 0) break;
      const a = byTarget.get(target);
      const sessionId = a?.sessionId || deps.store.get(target)?.sessionId || "";
      const veto = skip?.(target, sessionId);
      if (veto) { skipped[target] = veto; continue; }
      // 保护窗内有人说过话: 不 kill, 也不 detach (pane/CLI/绑定全留着), 不占回收名额 —— 宁可
      // 暂时超上限, 不把活会话换代码。曾经在这里 detach: pane 仍活着, 上限一个也没腾出来,
      // 却把内存绑定拆了 —— 而且 recent 不减 over, 一轮把所有 recent 都拆光。刚 attach、
      // 还没写 transcript 的新会话 (mtime 按此刻算, 必落这里) 被拆后 hasMirrorTarget 判无,
      // 下一条消息再起一个 pane、旧会话被换掉, 它调工具就 cannot resolve (2026-11-28 现场)。
      // 窗口长度: 缺省 24h (RECENT_TALK_MS); daemon 可按 `wrc.mirror.overflowKeep=cacheTtl` 换成各会话的 prompt cache TTL
      // (缓存凉了再留着 pane 只是白占内存, 唤醒时 --resume 的代价才 ~2.6s) —— 24h 的窗口让线上 1561 次超限一次都没收成。
      const keepMs = opts?.keepMs?.(target, a?.jsonlPath || deps.store.get(target)?.jsonlPath || "") ?? RECENT_TALK_MS;
      if (now - mtime < keepMs) {
        skipped[target] = `recent (<${keepMs >= 3_600_000 ? `${Math.round(keepMs / 3.6e6)}h` : `${Math.round(keepMs / 60_000)}min`}): kept attached`;
        log.info({ target, sessionId, idleMin: Math.round((now - mtime) / 60_000), keepMin: Math.round(keepMs / 60_000), max }, "mirror pane cap — recent target kept (over cap)");
        continue;
      }
      const pane = paneOf(target);
      const why = await putDown(pane);
      if (why) { skipped[target] = why; continue; }
      if (a) detach(a, "pane cap");
      // 不碰 store —— 绑定留着, 下一条 inbound 走 dead-pane `--resume` 复活。
      reaped.push(target);
      over -= 1;
      log.info({ target, sessionId, pane, idleHours: Math.round((now - mtime) / 3.6e6), max }, "mirror pane cap — pane killed, binding kept");
    }
    return { reaped, orphans, skipped };
  };
  return { reapIdle, reapUnborn, reapOverflow };
};
