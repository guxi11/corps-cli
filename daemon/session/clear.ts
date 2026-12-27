import type { ClearAttempt } from "../handoff.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expandHome } from "../../shared/paths.js";
import { sleep } from "../../shared/std.js";
import { withPaneInput } from "../pane-input.js";
import { resolveCliBackend, backendForPath, projectDirFor } from "../../shared/cli-backends.js";
import { agentCli } from "./cli/index.js";
import { isModalPane } from "../../shared/modal-pane.js";
import { runTmux } from "../spawn-tmux.js";
import { displayName } from "../../shared/session-label.js";
import { paneIsBusy } from "../peers.js";
import { readPaneInput, panePidOf } from "./pane-io.js";
import type { ClearSettleCtx } from "./cli/types.js";
import type { MirrorDeps, NewSession, AttachArgs, AttachResult, AttachState } from "./types.js";
import type { PaneOps } from "./views.js";
import type { SessionTable } from "./table.js";


/** `/clear` 事务凭证的持有者: 凭证会被重新赋值 (认出新会话后带上 nextSid 并先于绑定落盘), 所以只经函数读写、
 *  不按值传 —— 适配器拿到的是 `tx()` / `confirm()`, 永远读到最新的那一份。 */
export const makeTxBox = (initial: ClearAttempt, submitted: (t: ClearAttempt) => void) => {
  let current = initial;
  return {
    tx: (): ClearAttempt => current,
    confirm: (nextSid: string): void => { current = { ...current, nextSid }; submitted(current); },
  };
};

/** 适配器拿到的现场: 凭证读写一律经 box (不拿快照), 其余是会话层的函数 / 只读事实。 */
export const settleCtxOf = (box: ReturnType<typeof makeTxBox>, rest: Omit<ClearSettleCtx, "tx" | "confirm">): ClearSettleCtx =>
  ({ ...rest, tx: box.tx, confirm: box.confirm });

export interface ClearDeps extends MirrorDeps {
  attach: (args: AttachArgs) => AttachResult;
  tmuxPaneAlive: (paneId: string) => Promise<boolean>;
  sidsClaimedByOthers: (principal: string) => Set<string>;
  migrateAttachment: (a: AttachState, newSessionId: string, newJsonlPath: string, startOffset?: number, knownClear?: boolean) => void;
  chatCwdFallback: (target: string) => { pending: string; running: string };
  newSession: NewSession;
  isBusy: (target: string) => Promise<boolean>;
  idleNow: (target: string) => Promise<boolean>;
}
/** 原生 `/clear` 事务: 命令提交 / 核验 / 进程身份 (S19)。后端分叉最密的一段。 */
export const createClear = (table: SessionTable, deps: ClearDeps) => {
  const { cfg, log } = deps;
  const { byTarget } = table;
  const { attach, tmuxPaneAlive, sidsClaimedByOthers, migrateAttachment, chatCwdFallback, newSession, isBusy, idleNow } = deps;
  // 调用方持有 pane 输入锁; clear 与 carry 的原生身份探测共用同一条 slash 提交流程。
  const nativeCommands = (target: string, pane: string, statusCommand: boolean, sameProcess: () => Promise<boolean>, sameSession: () => boolean | Promise<boolean>, allowed: () => boolean = () => true) => {
    // 每次 slash 都在同一个物理输入锁里核对空框、idle 与进程; 不借用有补 Enter 的通用注入器。
    const command = async (text: string, before?: () => void): Promise<boolean> => {
      if (!allowed() || !(await sameProcess()) || !(await idleNow(target))) return false;
      const input = await readPaneInput(pane);
      if (!input.box.known || input.box.body || paneIsBusy(input.cap) || isModalPane(input.cap).modal) return false;
      if (!(await sameSession())) return false;
      if (!(await sameProcess())) return false;
      if (!allowed()) return false;
      before?.();
      if (!allowed()) return false;
      if (!(await runTmux(["send-keys", "-t", pane, "-l", text])).ok) return false;
      for (const end = Date.now() + 3000; Date.now() < end; await sleep(50)) {
        const typed = await readPaneInput(pane);
        if (!(await sameProcess()) || await isBusy(target)) return false;
        if (!(await sameSession())) return false;
        // Codex 的 slash 菜单会暂时藏掉 model/cwd 状态行, 只留精确命令框与 queue footer。
        const rows = typed.cap.trimEnd().split("\n");
        const end = rows.length - 1;
        const slashBox = statusCommand && /^\s*tab to queue message(?:\s|$)/u.test(rows[end] ?? "")
          && !rows[end - 1]?.trim() && !rows[end - 3]?.trim() && rows[end - 2]?.trim() === `› ${text}`;
        if (((typed.box.known && typed.box.body === text) || slashBox) && !paneIsBusy(typed.cap)) {
          if (!allowed()) return false;
          return (await runTmux(["send-keys", "-t", pane, "Enter"])).ok;
        }
      }
      return false;
    };
    const emptyComposer = async (): Promise<boolean> => {
      const input = await readPaneInput(pane);
      return input.box.known && !input.box.body && !paneIsBusy(input.cap) && !isModalPane(input.cap).modal;
    };
    const statusId = async (): Promise<string | undefined> => {
      const before = await runTmux(["capture-pane", "-t", pane, "-p", "-J", "-S", "-200"]);
      if (!before.ok || !(await command("/status"))) return undefined;
      for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) {
        const screen = await runTmux(["capture-pane", "-t", pane, "-p", "-J", "-S", "-200"]);
        if (!screen.ok || !(await sameProcess())) return undefined;
        const lastStatus = [...screen.stdout.matchAll(/(?:^|\n)(?:›\s*)?\/status\s*\n/gu)].at(-1);
        const id = [...screen.stdout.matchAll(/\bSession:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gu)].at(-1);
        if (screen.stdout !== before.stdout && lastStatus && id && id.index! > lastStatus.index! && await emptyComposer()) return id[1];
      }
      return undefined;
    };
    return { command, emptyComposer, statusId };
  };

  const verifyClearContext: PaneOps["verifyClearContext"] = async (target, clear) => {
    const a = byTarget.get(target);
    if (!a || !clear.nextSid || !clear.panePid || a.tmuxPane !== clear.pane || a.sessionId !== clear.nextSid || await panePidOf(clear.pane) !== clear.panePid) return false;
    // 这个后端没有可核验的原生 /clear (没有 nativeClear 适配) = 清完也认不出, 一律不认。
    return (await agentCli(backendForPath(a.jsonlPath)).nativeClear?.verify(clear, clear.panePid)) ?? false;
  };

  const verifyClearInput = async (target: string, clear: ClearAttempt, phase: "paste" | "submit", allowed: () => boolean): Promise<boolean> => {
    if (!allowed() || !(await verifyClearContext(target, clear))) return false;
    const a = byTarget.get(target)!;
    if (phase === "paste" && agentCli(backendForPath(a.jsonlPath)).nativeClear?.statusCommand) {
      // 本机 Codex 不触发 SessionStart; 同 PID 原生 /new 也会让旧映射失真。
      // brief 尚未粘贴时用 /status 重取当前 ID; submit 阶段由原进程 + 原框内容核验保护。
      const { statusId } = nativeCommands(target, clear.pane, true, () => verifyClearContext(target, clear), () => true, allowed);
      return await statusId() === clear.nextSid && await verifyClearContext(target, clear) && allowed();
    }
    return true;
  };

  /** 原地 /clear 的准入: 只回答「这个后端清完之后我们认不认得出来」。其它后端沿用原判据 (清完认得出),
   *  需要额外条件的 (codebuddy 的注册表在 /clear 之后不更新 sid, 只有它自己的控制端点能作证) 由适配器的 `support` 回答。 */
  const nativeClearSupport: PaneOps["nativeClearSupport"] = async (target) => {
    const a = byTarget.get(target);
    const support = a ? agentCli(backendForPath(a.jsonlPath)).nativeClear?.support : undefined;
    return a && support ? support(a, tmuxPaneAlive) : { ok: true };
  };

  const processIdentity: PaneOps["processIdentity"] = async (target) => {
    const a = byTarget.get(target);
    if (!a?.tmuxPane) return undefined;
    const panePid = await panePidOf(a.tmuxPane);
    if (!panePid) return undefined;
    const pid = agentCli(backendForPath(a.jsonlPath)).nativeClear?.identityPid?.(a.tmuxPane);
    return `${a.tmuxPane}:${panePid}:${pid ?? ""}`;
  };
  const clearContext: PaneOps["clearContext"] = async (target, attempt, submitted, guard = () => true) => {
    if (!guard()) return { ok: false, reason: "handoff continuation authority withdrawn; no input" };
    const a = byTarget.get(target);
    if (!a?.tmuxPane) return { ok: false, reason: "handoff requires the original live pane; no respawn" };
    const backend = backendForPath(a.jsonlPath);
    const nativeClear = agentCli(backend).nativeClear;
    const pane = a.tmuxPane;
    const valid = (): boolean => guard() && byTarget.get(target) === a && a.tmuxPane === pane;
    try {
      return await withPaneInput(pane, async (live) => {
        // 这个后端的原生 /clear 完成与否核验不了 (没有适配): pid 都认不出, 与旧行为同一句话拒绝。
        const nativePid = async (): Promise<number | undefined> => {
          const root = await panePidOf(pane);
          return root ? nativeClear?.pidOnPane(pane, root) : undefined;
        };
        const pid = await nativePid();
        const panePid = await panePidOf(pane);
        if (!pid || !panePid || !(await tmuxPaneAlive(pane))) return { ok: false, reason: "original CLI process identity is unavailable" };
        const queuedCwd = chatCwdFallback(target).pending || a.pendingCwd;
        const pendingCwd = queuedCwd || attempt?.workspaceCwd || "";
        const workspaceStillNeedsHandoff = pendingCwd && (expandHome(pendingCwd) !== expandHome(a.runningCwd) || (!!attempt && a.sessionId !== attempt.sid));
        if (workspaceStillNeedsHandoff) {
          const prior = attempt ?? { pane, pid, panePid, sid: a.sessionId, at: Date.now(), workspaceCwd: pendingCwd };
          const actualCwd = (binding: typeof a): string => expandHome(binding.runningCwd.trim());
          const processEvidence = async (binding: typeof a): Promise<ClearAttempt | undefined> => {
            if (!binding.tmuxPane || !binding.sessionId || actualCwd(binding) !== expandHome(pendingCwd)) return undefined;
            const nextPanePid = await panePidOf(binding.tmuxPane);
            if (!nextPanePid) return undefined;
            const nextPid = await agentCli(backendForPath(binding.jsonlPath)).nativeClear?.evidencePid(binding.tmuxPane, nextPanePid, binding.sessionId);
            return nextPid ? { ...prior, pane: binding.tmuxPane, pid: nextPid, panePid: nextPanePid, nextSid: binding.sessionId } : undefined;
          };

          // A queued workspace switch must replace the CLI process, not clear its
          // context in place. Persist the old process identity before spawning so
          // a daemon reload can distinguish an unapplied switch from a completed one.
          if (attempt?.nextSid) {
            return await verifyClearContext(target, attempt)
              ? { ok: true }
              : { ok: false, reason: "new workspace handoff process/session changed; refusing brief replay" };
          }
          const current = byTarget.get(target);
          if (!current) return { ok: false, reason: "workspace handoff attachment disappeared" };
          if (current.sessionId !== prior.sid) {
            const recovered = await processEvidence(current);
            if (!recovered) return { ok: false, reason: "workspace handoff changed session without a verifiable pending-cwd process" };
            submitted(recovered);
            if (prior.pane !== recovered.pane) await runTmux(["kill-pane", "-t", prior.pane]);
            return { ok: true };
          }
          if (current.tmuxPane !== prior.pane || pid !== prior.pid || panePid !== prior.panePid) {
            return { ok: false, reason: "original pane/CLI process changed before workspace handoff" };
          }
          let durable = attempt ?? prior;
          if (!attempt || !attempt.workspaceCwd || !attempt.spawnSid) {
            // 能由 pane 自己报会话的后端先核对: pane 里仍是原会话才往下换进程。
            if (nativeClear?.sidOnPane && nativeClear.sidOnPane(pane) !== prior.sid) return { ok: false, reason: "original session changed before workspace handoff" };
            durable = { ...prior, workspaceCwd: pendingCwd, spawnSid: attempt?.spawnSid ?? prior.spawnSid ?? randomUUID() };
            submitted(durable);
          }
          const spawnSid = durable.spawnSid ?? randomUUID();
          if (!durable.spawnSid) { durable = { ...durable, spawnSid }; submitted(durable); }
          if (!live() || !valid() || !guard()) return { ok: false, reason: "workspace handoff permission withdrawn before respawn" };
          // A daemon may have died after tmux launched the stable session but
          // before attach() persisted it. Recover that pane by its durable SID.
          const recovery = await agentCli(resolveCliBackend(cfg.wrc)).nativeClear?.recoverSpawned?.(spawnSid,
            (sessionId) => join(projectDirFor(a.jsonlPath, expandHome(pendingCwd)), `${sessionId}.jsonl`));
          let launchedCwd = "";
          if (recovery && await tmuxPaneAlive(recovery.pane)) {
            const session = await runTmux(["display-message", "-p", "-t", recovery.pane, "#{session_name}"]);
            const attached = attach({ sessionId: recovery.sessionId, jsonlPath: recovery.jsonlPath, target, tmuxPane: recovery.pane,
              tmuxSession: session.ok ? session.stdout.trim() : "", cwd: pendingCwd, model: "", effort: "", pendingCwd: "" });
            if (!attached.ok) return { ok: false, reason: `recovered workspace pane could not bind: ${attached.reason}` };
            launchedCwd = pendingCwd;
          } else {
            let spawned: Awaited<ReturnType<typeof newSession>> | undefined;
            for (let retry = 0; retry < 3; retry++) {
              spawned = await newSession(target, displayName(target) || target, {
                cwd: pendingCwd, guard, preservePrevious: true, sessionId: spawnSid, handoffId: spawnSid,
              });
              if (spawned.ok || !guard()) break;
              if (retry < 2) await sleep(500 * (retry + 1));
            }
            if (!spawned?.ok) return { ok: false, reason: `new workspace CLI failed to start: ${spawned?.reason ?? "unknown"}` };
            launchedCwd = spawned.cwd ?? "";
          }
          const next = byTarget.get(target);
          const evidence = next && launchedCwd && expandHome(launchedCwd) === expandHome(pendingCwd)
            ? await processEvidence(next)
            : undefined;
          if (!evidence) return { ok: false, reason: "new CLI did not confirm the requested workspace and session" };
          submitted(evidence);
          if (prior.pane !== evidence.pane) {
            // attach() replaced the target binding; kill the former pane only
            // after the replacement process and binding have both been verified.
            await runTmux(["kill-pane", "-t", prior.pane]);
          }
          log.info({ target, oldSessionId: prior.sid, sessionId: evidence.nextSid, cwd: launchedCwd }, "handoff: pending workspace applied in fresh CLI process");
          return { ok: true };
        }
        // Native /clear is separately restricted to backends with verified
        // completion; pending workspace switches use fresh-process evidence above.
        if (!nativeClear) return { ok: false, reason: `${backend.name} native /clear completion is not verified; pane unchanged` };
        // 适配器此刻核验不了结果 (如 codebuddy 没有端点) 就拒绝 —— 一个按下去却认不出结果的 /clear 是纯破坏。
        const session = await nativeClear.begin(pane, pid);
        if (!session.ok) return { ok: false, reason: session.reason };
        const box = makeTxBox(attempt ?? { pane, pid, panePid, sid: a.sessionId, at: Date.now() }, submitted);
        if (box.tx().pane !== pane || box.tx().pid !== pid || (box.tx().panePid && box.tx().panePid !== panePid)) return { ok: false, reason: "original pane/CLI process changed; refusing /clear" };
        const sameProcess = async (): Promise<boolean> => live() && valid() && await nativePid() === box.tx().pid && await panePidOf(pane) === panePid;
        const sameSession = (): Promise<boolean> => session.sameSession(box.tx().sid);
        const { command, emptyComposer, statusId } = nativeCommands(target, pane, nativeClear.statusCommand, sameProcess, sameSession, guard);
        if (!attempt) {
          const actualSid = await session.currentSid(statusId);
          if (actualSid !== box.tx().sid) return { ok: false, reason: "native pane session changed/unconfirmed before /clear; refusing to clear an unbound context" };
          // 凭证先于第一下 /clear 按键落盘; reload 只核验原生状态, 绝不再次清空。
          if (!(await command("/clear", () => submitted(box.tx())))) return { ok: false, reason: "native /clear submission unconfirmed; no retry" };
        }
        // 等原生 /clear 落地: 事务凭证会被重新赋值, 适配器只经 tx() / confirm() 读写, 不拿快照。
        return await session.settle(settleCtxOf(box, {
          target, pane, a, pid, panePid,
          sameProcess, emptyComposer, statusId, command,
          claimedByOthers: () => sidsClaimedByOthers(target),
          migrate: (nextSid, jsonlPath) => migrateAttachment(a, nextSid, jsonlPath, 0, true),
          displayName: () => displayName(target),
          stateDir: cfg.daemon.stateDir,
          log,
        }));
      }, { guard: valid, timeoutMs: 60_000 });
    } catch (e) { return { ok: false, reason: String(e) }; }
  };

  return { verifyClearContext, verifyClearInput, nativeClearSupport, processIdentity, clearContext };
};
