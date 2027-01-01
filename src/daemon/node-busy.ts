// 节点侧忙闲上报 (阶段 2 步骤 6 续, 契约附录 A.7): 链路 up 时每拍 (5s) 探一遍本机已入座成员的忙闲,
// 新连接 / 有变化 / 满一个心跳 (60s) 就发一帧 `busy` 全量快照。不落盘、不进上行队列 —— 丢了下一帧补上。
// 中枢回 unknown-type (老中枢) = 10 分钟后再试, 不刷日志。判定在 shared/node-busy.ts (busyDue)。
import type { Logger } from "pino";
import { busyDue, type BusyReport, type BusySent, type BusySnapshot } from "../shared/node-busy.js";
import type { LinkStatus } from "./node-link-client.js";

export interface BusyReporterDeps {
  link: { status: () => LinkStatus; request: (f: Record<string, unknown>, timeoutMs: number) => Promise<{ ok: true; frame: Record<string, unknown> } | { ok: false; reason: string }> };
  /** 本机在这个中枢入座的成员 uid (node-seats.json)。 */
  seatedUids: (hubId: string) => string[];
  /** 探一个本地成员的忙闲 (探不出来由实现回 busy: true)。 */
  probe: (uid: string) => Promise<BusyReport>;
  log: Logger;
  now?: () => number;
  tickMs?: number;
}

const TICK_MS = 5_000;
const REQ_TIMEOUT_MS = 10_000;
const OLD_HUB_PAUSE_MS = 10 * 60_000;

export const createBusyReporter = (deps: BusyReporterDeps) => {
  const now = deps.now ?? Date.now;
  let last: BusySent | undefined;
  let pausedUntil = 0;
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  /** 一拍: 链路 up 且有入座成员才探; 该报就发一帧。返回这一拍有没有报出去 (测试用)。 */
  const tick = async (): Promise<boolean> => {
    const st = deps.link.status();
    if (st.state !== "up" || !st.hubId || now() < pausedUntil) return false;
    const uids = deps.seatedUids(st.hubId);
    if (!uids.length) return false;
    const snap: BusySnapshot = Object.fromEntries(await Promise.all(uids.map(async (u) => [u, await deps.probe(u)] as const)));
    if (!busyDue(last, snap, st.since, now())) return false;
    const r = await deps.link.request({ type: "busy", uids: snap }, REQ_TIMEOUT_MS);
    if (!r.ok) return false; // 断链 / 超时: 不记 last, 下一拍重报
    if (r.frame.type === "error" && r.frame.code === "unknown-type") {
      pausedUntil = now() + OLD_HUB_PAUSE_MS;
      deps.log.info("node busy: 中枢不认 busy 帧 (老版本), 10 分钟后再试");
      return false;
    }
    if (r.frame.type !== "ack") return false;
    last = { upSince: st.since, at: now(), uids: snap };
    return true;
  };

  const loop = (): void => {
    if (running) return;
    running = true;
    void tick()
      .catch((e: unknown) => deps.log.warn({ err: (e as Error).message }, "node busy: 上报失败"))
      .finally(() => { running = false; });
  };

  return {
    tick,
    start: (): void => { if (!timer) { timer = setInterval(loop, deps.tickMs ?? TICK_MS); timer.unref?.(); } },
    stop: (): void => { if (timer) { clearInterval(timer); timer = undefined; } },
  };
};
