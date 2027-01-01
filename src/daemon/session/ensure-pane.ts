import { dirname } from "node:path";
import { backendForPath } from "../../shared/cli-backends.js";
import { charterRidesLaunch } from "./cli/index.js";
import { displayName } from "../../shared/session-label.js";
import type { spawnTmuxClaude as SpawnTmuxClaude, runTmux as RunTmux } from "../spawn-tmux.js";
import type { codexPaneForTranscript, probePane, resumeTranscriptMissing, retireShellPane } from "./pane-io.js";
import type { createRebind } from "./rebind.js";
import type { Effort } from "../../shared/effort.js";
import type { AttachState, MirrorDeps } from "./types.js";

/** 会话层碰外界的几个口子 (tmux 探活 / 起 pane / 贴字): 缺省是真的, 测试注入替身 (MirrorDeps.ports)。 */
export interface MirrorPorts {
  probePane: typeof probePane;
  spawnTmuxClaude: typeof SpawnTmuxClaude;
  inject: typeof import("./inject.js").inject;
}
export interface EnsurePaneDeps extends Pick<MirrorDeps, "cfg" | "log" | "store"> {
  ports: Pick<MirrorPorts, "probePane" | "spawnTmuxClaude">;
  runTmux: typeof RunTmux;
  retireShellPane: typeof retireShellPane;
  codexPaneForTranscript: typeof codexPaneForTranscript;
  resumeTranscriptMissing: typeof resumeTranscriptMissing;
  listJsonls: (dir: string) => Set<string>;
  respawnRefusal: (a: AttachState) => string | undefined;
  charterFor: (target: string, ctx?: { cwd?: string; cli?: ReturnType<typeof backendForPath>["name"]; sessionId?: string }) => string | undefined;
  respawnSpec: (a: AttachState) => { model?: string; effort?: Effort };
  noticeExternalImports: (a: AttachState | undefined, target: string, blocked: "external-imports" | undefined) => void;
  refreshPaneIdentity: (target: string, pane: string, jsonlPath: string) => void;
  startMigrationWatcher: ReturnType<typeof createRebind>["startMigrationWatcher"];
  forkOf: ReturnType<typeof createRebind>["forkOf"];
  setCharterPending: (a: AttachState, charter?: string) => void;
  charterOwedOnResume: (a: AttachState, charter: string | undefined) => string | undefined;
  /** 重生成功之后 (已重绑到新 pane): 旧进程连同它的后台任务一起没了 —— `before` 是起新进程之前的时刻, `oldJsonl` 是旧进程写的 transcript
   *  (bg-lost 补报用, daemon/bg-lost.ts)。不许抛、不许拖慢重生。 */
  onRespawned?: (a: AttachState, oldJsonl: string, before: number) => void;
}

export type EnsurePaneFail = {
  ok: false; retryable: boolean; reason: string; uncertain?: true;
  /** withdrawn = 授权中途撤了 (stage 标在探活前 / 新 pane 生出之后); skipped = 转录没了; breaker = 熔断; spawn = 起不来。 */
  kind: "withdrawn" | "unknown" | "no-respawn" | "skipped" | "breaker" | "spawn"; stage?: "recover" | "spawn";
};

/** 注入门 ① 保证 pane 活着: 探活 → 熔断 → --resume 重生 → 重绑 → 挂宪章。
 *  injectText (room 泵 / 同伴 / 定时任务) 与 dispatch (斜杠命令) 共用这一份; 两边的差别全在参数与返回的 kind 上
 *  (调用方各自把失败翻成自己的出口), 重生本身只此一处写。 */
export const createEnsurePane = (deps: EnsurePaneDeps) => {
  const { cfg, log, ports, runTmux, retireShellPane, codexPaneForTranscript, resumeTranscriptMissing, listJsonls, respawnRefusal, charterFor, respawnSpec, noticeExternalImports, refreshPaneIdentity, startMigrationWatcher, forkOf, setCharterPending, charterOwedOnResume } = deps;
  const { probePane, spawnTmuxClaude } = ports;
  const ensurePane = async (a: AttachState, o: {
    /** 调用方的授权还有效 (绑定没换 / 世代没变 / guard 没撤)。 */
    permitted: () => boolean;
    /** handoff 携带: 原 CLI 没了就放弃, 绝不重生。 */
    noRespawn?: boolean;
    /** /clear 自带迁移 watcher, 它盖过 --resume 的分叉跟随。 */
    skipForkWatch?: boolean;
    /** 探活刚出结果 (先于任何判决) 时的钩子: dispatch 在此消费 justSpawned。 */
    afterProbe?: () => void;
    /** 探活之后再核一次授权 / pane 没被换 (缺省核)。dispatch 传 false: 它原本探活后一路往下, 授权撤了由物理层的 guard 拒绝、
     *  走 `[mirror] ✗` 收气泡; 若在这里静默 return, 占位气泡要挂到 hardTimer 才收。 */
    recheckAfterProbe?: boolean;
  }): Promise<{ ok: true; fresh: boolean } | EnsurePaneFail> => {
    const target = a.target;
    const sid = a.sessionId;
    const withdrawn = (stage: "recover" | "spawn"): EnsurePaneFail => ({ ok: false, kind: "withdrawn", stage, retryable: true, reason: "inject permission withdrawn before respawn/binding" });
    if (!a.tmuxPane) {
      const recovered = await codexPaneForTranscript(a.jsonlPath);
      if (!o.permitted()) return withdrawn("recover");
      if (!a.tmuxPane) a.tmuxPane = recovered;
    }
    const probedPane = a.tmuxPane;
    const probe = a.tmuxPane ? await probePane(a.tmuxPane, a.jsonlPath) : ({ state: "gone" } as const);
    // 只有刚生 / 刚重生的 pane 才要冷启动的宽限 —— 对一个热着、正忙的 pane 贴 `now`
    // 也按冷启动等 idle 至多 15s, 「不等不打断」就成了「晚 15–20s 才进」(handoff-owe 的竞态即此)。
    const fresh = a.justSpawned === true;
    o.afterProbe?.();
    if (o.recheckAfterProbe !== false && (!o.permitted() || a.tmuxPane !== probedPane)) return withdrawn("recover");
    // tmux 没给出定论 (server 卡住时 display-message 会超时): 既不能贴 (不知道往哪贴),
    // 也不能重生 —— pane 很可能好端端的。按「稍后重发」交回去: 超时是分钟级的偶发, 重发
    // 几乎总能落地, 而重生的代价是这个会话被整个换掉。
    if (probe.state === "unknown") {
      log.warn({ target, sessionId: sid, pane: a.tmuxPane }, "mirror: pane 探活无定论 (tmux 无响应), 不重生");
      return { ok: false, kind: "unknown", retryable: true, reason: "tmux 探活无定论 (server 可能卡住), 未重生 pane, 稍后重发即可" };
    }
    if (probe.state === "session") return { ok: true, fresh };
    if (o.noRespawn) return { ok: false, kind: "no-respawn", retryable: false, reason: "original CLI is unavailable; handoff never respawns" };
    const respawnCli = backendForPath(a.jsonlPath).name;
    // Checked before the warn: callers like the room pump retry every 30s,
    // and a "respawning" line per round for a pane that will never be born
    // reads as churn that isn't happening.
    const missing = resumeTranscriptMissing(a.jsonlPath, respawnCli);
    if (missing) return { ok: false, kind: "skipped", retryable: false, reason: `respawn skipped: ${missing}` };
    // 按原绑定的 CLI (从转录路径反推) 重生, 不看当前 defaultCli —— defaultCli 只决定新会话。
    const refusal = respawnRefusal(a);
    if (refusal) return { ok: false, kind: "breaker", retryable: true, reason: `respawn 已熔断: ${refusal}` };
    log.warn({ target, sessionId: sid, oldPane: a.tmuxPane, oldSession: a.tmuxSession, why: probe.state }, "mirror: pane not alive, respawning");
    // Interactive `claude --resume <sid>` does NOT keep appending to the same <sid>.jsonl — it FORKS
    // to a fresh <newSid>.jsonl seeded with a copy of the transcript. Our tail stays bound to the OLD,
    // now-frozen jsonl, so the chat would go silent after respawn. Snapshot the project dir BEFORE
    // spawn so the fork surfaces as a new file the watcher can re-bind onto (EOF offset — fork is seeded).
    const resumeBaseline = listJsonls(dirname(a.jsonlPath));
    // Respawn in the binding's runningCwd (pendingCwd doesn't apply to a mid-turn reincarnation —
    // only /new and /clear-with-pending swap cwd).
    const charter = charterFor(target, { cwd: a.runningCwd, cli: respawnCli, sessionId: sid });
    const before = Date.now(), oldJsonl = a.jsonlPath;
    const r = await spawnTmuxClaude({ cfg, log: log.child({ sub: "respawn", sessionId: sid }), resumeSessionId: sid, target, windowName: displayName(target) || target, cwdOverride: a.runningCwd, cli: respawnCli, ...respawnSpec(a), systemPrompt: charter });
    // 起 pane 期间会话换了身 (sid 变) 也算撤权: 重绑会把旧 sid 写回绑定。
    if (!o.permitted() || a.tmuxPane !== probedPane || a.sessionId !== sid) {
      // This pane was born for an unsubmitted injection. Never kill the old
      // executor or bind the withdrawn birth. A failed cleanup is explicitly
      // uncertain and must be reconciled; it is not proof execution stopped.
      const cleanup = r.tmuxPane ? await runTmux(["kill-pane", "-t", r.tmuxPane]).catch(() => undefined) : undefined;
      const cleaned = !r.tmuxPane || cleanup?.ok;
      return { ...withdrawn("spawn"), ...(cleaned ? {} : { uncertain: true as const, retryable: false }), reason: !r.tmuxPane
        ? "respawn permission withdrawn; binding withheld"
        : cleaned
          ? "respawn permission withdrawn; new pane removed before injection, binding withheld"
          : `respawn permission withdrawn; binding withheld, reconcile new pane ${r.tmuxPane}` };
    }
    if (!r.ok || !r.tmuxPane) {
      log.error({ reason: r.reason }, "mirror: tmux respawn failed");
      return { ok: false, kind: "spawn", retryable: r.retryable !== false, reason: `respawn failed: ${r.reason ?? "unknown"}` };
    }
    const deadPane = probe.state === "shell" ? probedPane : "";
    a.tmuxPane = r.tmuxPane;
    a.tmuxSession = r.tmuxSession ?? a.tmuxSession;
    noticeExternalImports(a, target, r.blocked);
    if (r.cwd) a.runningCwd = r.cwd;
    void retireShellPane(deadPane);
    // What the pane really landed on: a recorded string the CLI refused was
    // relaunched past, and must not cost the same extra launch next time.
    if (r.model !== undefined) a.model = r.model;
    deps.store.set(target, { sessionId: sid, jsonlPath: a.jsonlPath, tmuxSession: a.tmuxSession, tmuxPane: a.tmuxPane, cwd: a.runningCwd || undefined, model: a.model || undefined, effort: a.effort || undefined, pendingCwd: a.pendingCwd || undefined });
    refreshPaneIdentity(target, a.tmuxPane, a.jsonlPath);
    log.info({ target, sessionId: sid, newPane: a.tmuxPane, newSession: a.tmuxSession }, "mirror: tmux respawned");
    // If --resume happens to keep the same jsonl, no new file appears, the watcher times out
    // harmlessly and the existing tail keeps working — safe under either behavior.
    if (!o.skipForkWatch) startMigrationWatcher(a, resumeBaseline, forkOf(a.jsonlPath));
    // 重生出的 pane 里是同一份会话, 但宪章要重挂: --resume 读的是 CLI 自己的
    // 系统提示, 我们的宪章只跟着消息走。调用方随后的注入会带上它。
    // 同一个会话 --resume 回来, 上下文里已有宪章 (最近一次切断之后) 就不再挂;
    // 欠着 / 读不到转录 / 被压缩压掉了才挂。
    setCharterPending(a, charterRidesLaunch(respawnCli) ? undefined : charterOwedOnResume(a, charter));
    try { deps.onRespawned?.(a, oldJsonl, before); } catch (err) { log.warn({ target, err: (err as Error).message }, "mirror: onRespawned hook threw"); }
    return { ok: true, fresh: true };
  };
  return ensurePane;
};
