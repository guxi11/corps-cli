// 回收「启动即没连上 corps MCP」的 pane: CLI 在跑, 它名下却没有 relay 子进程。
//
// 2026-12-28 .corps-5 的 claude 在 respawn 后启动那一刻连 corps MCP 超时 (CONNECT_TIMEOUT), Claude Code
// 不会再重试 —— 此后整个会话 chat_reply / delegate 全不可用, 而 daemon、socket、别的 pane 的 relay 都正常,
// 从外面看它只是「空闲」。relay 是 CLI 的子进程, 起不来 / 被 CLI 因超时杀掉后进程树里就没有它; 这是唯一稳定的外部痕迹。
// 处置与 legacy-panes 同一路: 空闲的就地 `sleepPane` (杀 pane、留绑定与身份), 下一条注入 `--resume` 起新 CLI + 新 relay;
// 忙的 (含停在审批卡上) 等下一拍。
//
// 「宁漏勿错杀」, 以下任一成立都不动:
//   · 判不出 (tmux / 进程快照 / 进程年龄问不出来; 非 Linux) —— 这一拍什么也不判;
//   · pane 的 argv 里没有 corps 的 `--mcp-config …session-mcp-sock.json` (不是 corps 按会话注入 MCP 的 CLI; codex 走 -c 覆盖, 不在此列);
//   · pane 进程树里**任何位置**有 relay.js / server.js (哪怕不是它自己的) —— 有就当它连着;
//   · CLI 还年轻 (< graceMs): relay 要等 CLI 把 MCP 拉起来, 刚启动的不算;
//   · 它在忙; · 这个成员近期已被本机制回收过 (熔断, 不形成「回收→重起→又没 relay」的风暴)。
// 再往后还有 mirror-bridge 的 respawn 熔断 (`wrc.spawnGuard`) 把着下一次重生。
// 纯函数 `isRelaylessCli` / `isRelayArgs` / `relaylessPanes` / `startAgeMs` 可单测, IO 全由 deps 注入。
import type { Logger } from "pino";
import { readFileSync } from "node:fs";
import { childrenIndex, type PaneRef, type ProcRow } from "./legacy-panes.js";
import { createSpawnBreaker, type SpawnBreaker } from "./spawn-breaker.js";

/** corps 按会话注入 MCP 的 claude 系 CLI (claude / claude-internal / codebuddy)。锚在 `--mcp-config` 上, 免得 pane 里随手 grep 的子进程被当成 CLI。 */
const SESSION_MCP_CLI_RE = /--mcp-config[ =]\S*session-mcp-sock\.json(?=\s|$)/;
/** relay (默认) 或全量 stdio server (`daemon.mcpTransport:"stdio"`) —— 两条 dist 路径都是 pane 配置里写死的。 */
const RELAY_RE = /[\\/]mcp[\\/](?:relay|server)\.js(?=\s|$)/;

/** 这条 argv 是不是「应该带着 corps MCP」的 agent CLI。 */
export const isRelaylessCandidate = (args: string): boolean => SESSION_MCP_CLI_RE.test(args);

/** 这条 argv 是不是 corps 的 MCP relay / server。 */
export const isRelayArgs = (args: string): boolean => RELAY_RE.test(args);

const MAX_DEPTH = 6;

/** root 起往下 (含自己) 的 pid 清单, 限深防环。 */
const subtreeOf = (root: number, children: ReadonlyMap<number, number[]>): number[] => {
  const walk = (pid: number, depth: number): number[] =>
    [pid, ...(depth < MAX_DEPTH ? (children.get(pid) ?? []).flatMap((c) => walk(c, depth + 1)) : [])];
  return walk(root, 0);
};

export interface RelaylessPane { id: string; /** 该 pane 里命中的 CLI 进程 pid (取年龄用)。 */ cliPids: number[] }

/** 哪些 pane 里有该带 corps MCP 的 CLI、整棵进程树却没有任何 relay (纯函数: pane 清单 + 进程快照)。 */
export const relaylessPanes = (panes: readonly PaneRef[], procs: ReadonlyMap<number, ProcRow>): RelaylessPane[] => {
  const children = childrenIndex(procs);
  return panes.flatMap((p) => {
    const tree = subtreeOf(p.pid, children);
    const cliPids = tree.filter((pid) => isRelaylessCandidate(procs.get(pid)?.cmd ?? ""));
    const hasRelay = tree.some((pid) => isRelayArgs(procs.get(pid)?.cmd ?? ""));
    return cliPids.length && !hasRelay ? [{ id: p.id, cliPids }] : [];
  });
};

/** `/proc/<pid>/stat` 一行 + 开机秒数 → 进程已跑多久 (ms); 解析不了 = undefined (调用方当「判不出」)。
 *  comm 可含空格与括号, 所以从**最后一个** `)` 往后数: 其后第 20 个字段 (整行第 22 个) 是 starttime (时钟 tick)。 */
export const startAgeMs = (statLine: string, uptimeSec: number, clkTck = 100): number | undefined => {
  const rest = statLine.slice(statLine.lastIndexOf(")") + 1).trim().split(/\s+/);
  const ticks = Number(rest[19]);
  if (!Number.isFinite(ticks) || !Number.isFinite(uptimeSec) || clkTck <= 0) return undefined;
  const age = uptimeSec * 1000 - (ticks / clkTck) * 1000;
  return age >= 0 ? age : undefined;
};

/** Linux: 读 /proc 算进程年龄; 任何一步读不到 = undefined。CLK_TCK 在 Linux 上实际恒为 100。 */
export const linuxProcAgeMs = (pid: number): number | undefined => {
  try {
    const up = parseFloat(readFileSync("/proc/uptime", "utf8").split(" ")[0] ?? "");
    return startAgeMs(readFileSync(`/proc/${pid}/stat`, "utf8"), up);
  } catch { return undefined; }
};

export interface RelaylessDeps {
  log?: Logger;
  /** 只在 Linux 判 (进程年龄靠 /proc); 其它平台整拍跳过。 */
  supported: () => boolean;
  listPanes: () => Promise<{ ok: boolean; panes?: readonly PaneRef[]; error?: string }>;
  procs: () => Promise<ReadonlyMap<number, ProcRow>>;
  /** corps 自己绑定的 wizard: target + 它当前的 pane id。不在这张表里的 pane 一律不碰。 */
  bindings: () => ReadonlyArray<{ target: string; pane: string }>;
  /** 进程已跑多久 (ms); undefined = 判不出。 */
  ageMs: (pid: number) => number | undefined;
  isBusy: (target: string) => Promise<boolean>;
  sleepPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 新启动的 CLI 等 relay 的宽限期。 */
  graceMs?: number;
  /** 回收熔断: 同一成员在 windowMs 内最多回收 maxAttempts 次, 超了就留给人。默认 2 次 / 30 分钟。 */
  breaker?: SpawnBreaker;
  now?: () => number;
}

export interface RelaylessStats { relayless: number; slept: number; busy: number; young: number; unknown: number; refused: number; failed: number }

export const DEFAULT_GRACE_MS = 120_000;
const DEFAULT_BREAKER = { maxAttempts: 2, windowMs: 30 * 60_000 };

/** 一拍: 找出没有 relay 的 pane, 过了宽限期且空闲的 sleepPane, 其余留给下一拍。 */
export const createRelaylessPaneReaper = (deps: RelaylessDeps) => {
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const breaker = deps.breaker ?? createSpawnBreaker(() => DEFAULT_BREAKER);
  /** sleep 失败只在状态变化时说一次 warn, 不逐拍刷屏。 */
  const warned = new Set<string>();

  const scan = async (): Promise<RelaylessStats> => {
    const stats: RelaylessStats = { relayless: 0, slept: 0, busy: 0, young: 0, unknown: 0, refused: 0, failed: 0 };
    if (!deps.supported()) return stats;
    const listed = await deps.listPanes();
    // tmux 问不出来 = 这一拍什么也别判 (同 legacy-panes / room-watchdog)。
    if (!listed.ok || !listed.panes?.length) return stats;
    const procs = await deps.procs();
    // 空快照 = 进程表读失败, 不是「所有 pane 都没 relay」。
    if (!procs.size) return stats;
    const bare = new Map(relaylessPanes(listed.panes, procs).map((p) => [p.id, p] as const));
    if (!bare.size) { warned.clear(); return stats; }
    for (const { target, pane } of deps.bindings()) {
      const hit = bare.get(pane);
      if (!hit) continue;
      stats.relayless++;
      const ages = hit.cliPids.map((pid) => deps.ageMs(pid));
      if (ages.some((a) => a === undefined)) { stats.unknown++; continue; }
      if (ages.some((a) => (a as number) < graceMs)) { stats.young++; continue; }
      if (await deps.isBusy(target)) { stats.busy++; continue; }
      const v = breaker.gate(`relayless:${target}`, deps.now?.());
      if (!v.allow) {
        stats.refused++;
        if (v.first) deps.log?.warn({ mod: "relayless-panes", target, pane, attempts: v.attempts, retryAt: v.retryAt }, "relayless pane: 近期已回收过仍没连上 corps MCP, 暂停自动回收 (交给人看: CLI 起得来但 relay 起不来)");
        continue;
      }
      const r = await deps.sleepPane(target);
      if (r.ok) {
        stats.slept++;
        warned.delete(pane);
        deps.log?.info({ mod: "relayless-panes", target, pane, cliPids: hit.cliPids }, "relayless pane: 空闲且没有 corps MCP relay, 已回收 (绑定与身份保留, 下一条消息 --resume 用新启动行重起)");
      } else {
        stats.failed++;
        if (!warned.has(pane)) {
          warned.add(pane);
          deps.log?.warn({ mod: "relayless-panes", target, pane, reason: r.reason }, "relayless pane: 回收失败, 下一拍重试");
        }
      }
    }
    return stats;
  };

  return { scan };
};
