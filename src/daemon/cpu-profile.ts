// 按需 CPU 采样: 给「daemon 事件循环为什么卡」留一个不用重启就能取证的口子。
// 为什么进程内用 inspector.Session 而不是 `node --cpu-prof`: daemon 由 launchd/systemd 拉起, 想采样要改 unit
// 再重启, 而卡顿偏偏要在「正在卡」的那个进程里看; Session 在同进程里开关 Profiler, 不开口、不留常驻开销。
// 同一次调用顺带记每个 10s 窗口的事件循环 p99 / max 与平均 CPU 占比 —— 改前改后用同一把尺子比较。
// 纯函数 (summarizeProfile) 与副作用 (profileFor) 分开: 前者给单测, 后者只在 POST /debug/cpu-profile 里用。
import { Session } from "node:inspector";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmuxSpawnCount } from "./spawn-tmux.js";

export interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
}
export interface CpuProfile {
  nodes: ProfileNode[];
  samples: number[];
  timeDeltas: number[];
}
export interface TopFrame { fn: string; where: string; selfMs: number; pct: number }

const where = (f: ProfileNode["callFrame"]): string => {
  const u = f.url.replace(/^file:\/\//, "").replace(/^.*\/(dist|src)\//, "$1/");
  return u ? `${u}:${f.lineNumber + 1}` : "(native)";
};

/** 自耗时排行 (纯): 每个采样的时间片 (timeDeltas) 记给它落在的那个函数, 同函数合并, 大的在前。 */
export const summarizeProfile = (p: CpuProfile, top = 25): TopFrame[] => {
  const byId = new Map(p.nodes.map((n) => [n.id, n] as const));
  const acc = p.samples.reduce((m, id, i) => {
    const n = byId.get(id);
    if (!n) return m;
    const key = `${n.callFrame.functionName || "(anonymous)"}\u0000${where(n.callFrame)}`;
    return m.set(key, (m.get(key) ?? 0) + (p.timeDeltas[i] ?? 0));
  }, new Map<string, number>());
  const total = [...acc.values()].reduce((a, b) => a + b, 0) || 1;
  return [...acc.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([k, us]) => {
      const [fn, w] = k.split("\u0000");
      return { fn: fn!, where: w!, selfMs: Math.round(us / 1000), pct: Math.round((us / total) * 1000) / 10 };
    });
};

/** 一次采样的体检表 (纯): 窗口 p99 的中位数 / p90 / 最大, 与 CPU 占一核的百分比。 */
export interface LagReport { tmuxSpawnsPerSec: number; windows: number; p99Median: number; p99P90: number; p99Max: number; maxMs: number; cpuPct: number }
export const lagReport = (windows: readonly { p99: number; max: number }[], cpuMs: number, wallMs: number, spawns = 0): LagReport => {
  const sorted = windows.map((w) => w.p99).sort((a, b) => a - b);
  const at = (q: number): number => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]! : 0;
  return {
    tmuxSpawnsPerSec: wallMs > 0 ? Math.round((spawns / wallMs) * 10_000) / 10 : 0,
    windows: windows.length,
    p99Median: at(0.5),
    p99P90: at(0.9),
    p99Max: sorted.length ? sorted[sorted.length - 1]! : 0,
    maxMs: windows.reduce((m, w) => Math.max(m, w.max), 0),
    cpuPct: wallMs > 0 ? Math.round((cpuMs / wallMs) * 1000) / 10 : 0,
  };
};

const post = (s: Session, method: string, params?: object): Promise<unknown> =>
  new Promise((res, rej) => s.post(method, params ?? {}, (e, r) => (e ? rej(e) : res(r))));

export interface ProfileRun { report: LagReport; top: TopFrame[]; file: string }

/** 采 sec 秒 (副作用): 开 Profiler + 事件循环直方图, 收口写 .cpuprofile 到 dir, 返回摘要。 */
export const profileFor = async (sec: number, dir: string, windowMs = 10_000): Promise<ProfileRun> => {
  const s = new Session();
  s.connect();
  const h = monitorEventLoopDelay({ resolution: 20 });
  const windows: { p99: number; max: number }[] = [];
  const cut = (): void => {
    windows.push({ p99: Math.max(0, Math.round(h.percentile(99) / 1e6) - 20), max: Math.max(0, Math.round(h.max / 1e6) - 20) });
    h.reset();
  };
  const cpu0 = process.cpuUsage();
  const t0 = Date.now();
  const spawns0 = tmuxSpawnCount();
  try {
    await post(s, "Profiler.enable");
    await post(s, "Profiler.setSamplingInterval", { interval: 1000 });
    await post(s, "Profiler.start");
    h.enable();
    const tick = setInterval(cut, windowMs);
    await new Promise((r) => setTimeout(r, sec * 1000));
    clearInterval(tick);
    const { profile } = (await post(s, "Profiler.stop")) as { profile: CpuProfile };
    const cpu = process.cpuUsage(cpu0);
    const wall = Date.now() - t0;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `daemon-${new Date(t0).toISOString().replace(/[:.]/g, "-")}.cpuprofile`);
    writeFileSync(file, JSON.stringify(profile));
    return { report: lagReport(windows, (cpu.user + cpu.system) / 1000, wall, tmuxSpawnCount() - spawns0), top: summarizeProfile(profile), file };
  } finally {
    h.disable();
    s.disconnect();
  }
};
