import type { ClearAttempt } from "../handoff.js";
import { codexSessions, codexSessionForPane, recordCodexPaneSession } from "../../shared/codex.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { expandHome } from "../../shared/paths.js";
import { sleep } from "../../shared/std.js";
import { withPaneInput } from "../pane-input.js";
import { resolveCliBackend, backendForPath, projectDirFor, isClaudeFamily } from "../../shared/cli-backends.js";
import { isModalPane } from "../../shared/modal-pane.js";
import { runTmux } from "../spawn-tmux.js";
import { liveSessionPids, readRegistry, sessionOnPane } from "../corps-session.js";
import { displayName } from "../../shared/session-label.js";
import { paneIsBusy } from "../peers.js";
import { readPaneInput, registeredPidUnder, codebuddyEndpointOf, codebuddyLiveSid, panePidOf, psSnap } from "./pane-io.js";
import type { MirrorDeps, MirrorBridge, NewSession, AttachArgs, AttachResult, AttachState } from "./types.js";
import type { SessionTable } from "./table.js";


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
  const nativeCommands = (target: string, pane: string, codex: boolean, sameProcess: () => Promise<boolean>, sameSession: () => boolean | Promise<boolean>, allowed: () => boolean = () => true) => {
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
        const slashBox = codex && /^\s*tab to queue message(?:\s|$)/u.test(rows[end] ?? "")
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

  const verifyClearContext: MirrorBridge["verifyClearContext"] = async (target, clear) => {
    const a = byTarget.get(target);
    if (!a || !clear.nextSid || !clear.panePid || a.tmuxPane !== clear.pane || a.sessionId !== clear.nextSid || await panePidOf(clear.pane) !== clear.panePid) return false;
    const backend = backendForPath(a.jsonlPath);
    if (isClaudeFamily(backend.name)) {
      const actual = sessionOnPane(backend.homeDir, clear.pane);
      return actual?.pid === clear.pid && actual.sessionId === clear.nextSid;
    }
    if (backend.name === "codex" && codexSessionForPane(clear.pane)?.sessionId !== clear.nextSid) return false;
    const ps = await psSnap();
    if (backend.name === "codebuddy") {
      // 进程还是那个进程 + 它自己报的会话仍是清空后那个 —— 注册表的 sid 在 /clear 之后
      // 永远停在进程启动时那一个, 不能拿它比对。
      if (registeredPidUnder(clear.panePid, liveSessionPids(backend.homeDir), ps.kids) !== clear.pid) return false;
      const endpoint = codebuddyEndpointOf(backend.homeDir, clear.pid);
      return !!endpoint && await codebuddyLiveSid(endpoint) === clear.nextSid;
    }
    const executable = backend.name === "codex" ? "codex" : basename(backend.bin);
    const pids = new Set([...ps.commands].filter(([, command]) => basename(command) === executable).map(([pid]) => pid));
    return registeredPidUnder(clear.panePid, pids, ps.kids) === clear.pid;
  };

  const verifyClearInput = async (target: string, clear: ClearAttempt, phase: "paste" | "submit", allowed: () => boolean): Promise<boolean> => {
    if (!allowed() || !(await verifyClearContext(target, clear))) return false;
    const a = byTarget.get(target)!;
    if (phase === "paste" && backendForPath(a.jsonlPath).name === "codex") {
      // 本机 Codex 不触发 SessionStart; 同 PID 原生 /new 也会让旧映射失真。
      // brief 尚未粘贴时用 /status 重取当前 ID; submit 阶段由原进程 + 原框内容核验保护。
      const { statusId } = nativeCommands(target, clear.pane, true, () => verifyClearContext(target, clear), () => true, allowed);
      return await statusId() === clear.nextSid && await verifyClearContext(target, clear) && allowed();
    }
    return true;
  };

  /** 原地 /clear 的准入: 只回答「这个后端清完之后我们认不认得出来」。claude/codex 一直
   *  认得; codebuddy 的注册表在 /clear 之后不更新 sid, 只有它自己的控制端点能作证 ——
   *  端点不在 (版本偏旧) 或它说的会话跟绑定对不上, 就不能清。 */
  const nativeClearSupport: MirrorBridge["nativeClearSupport"] = async (target) => {
    const a = byTarget.get(target);
    const backend = a ? backendForPath(a.jsonlPath) : undefined;
    // 其它后端沿用原判据 (清完认得出), 这里一个字都不改。
    if (!backend || backend.name !== "codebuddy") return { ok: true };
    // pane 还没起来 (睡着 / 还没 spawn): 没有进程可问, 也就没有结论可下 —— 交接自己会先把
    // 它叫醒, 真正的判据在 clearContext 里 (那时端点已在)。
    if (!a?.tmuxPane || !(await tmuxPaneAlive(a.tmuxPane))) return { ok: true };
    const panePid = await panePidOf(a.tmuxPane);
    const ps = await psSnap();
    const pid = panePid ? registeredPidUnder(panePid, liveSessionPids(backend.homeDir), ps.kids) : undefined;
    if (!pid) return { ok: false, reason: "认不出 pane 里的 codebuddy 进程" };
    const endpoint = codebuddyEndpointOf(backend.homeDir, pid);
    if (!endpoint) return { ok: false, reason: "这个 codebuddy 进程没有本地控制端点 — 无法核验 /clear 是否完成" };
    const live = await codebuddyLiveSid(endpoint);
    if (!live) return { ok: false, reason: "codebuddy 的本地端点没有报出当前会话 — 无法核验 /clear 是否完成" };
    if (live !== a.sessionId) return { ok: false, reason: `pane 里跑的是会话 ${live}, 绑定的是 ${a.sessionId} — 原生切过会话, 拒绝凭错的现场清空` };
    return { ok: true };
  };

  const processIdentity: MirrorBridge["processIdentity"] = async (target) => {
    const a = byTarget.get(target);
    if (!a?.tmuxPane) return undefined;
    const panePid = await panePidOf(a.tmuxPane);
    if (!panePid) return undefined;
    const backend = backendForPath(a.jsonlPath);
    const pid = isClaudeFamily(backend.name) ? sessionOnPane(backend.homeDir, a.tmuxPane)?.pid : undefined;
    return `${a.tmuxPane}:${panePid}:${pid ?? ""}`;
  };
  const clearContext: MirrorBridge["clearContext"] = async (target, attempt, submitted, guard = () => true) => {
    if (!guard()) return { ok: false, reason: "handoff continuation authority withdrawn; no input" };
    const a = byTarget.get(target);
    if (!a?.tmuxPane) return { ok: false, reason: "handoff requires the original live pane; no respawn" };
    const backend = backendForPath(a.jsonlPath);
    const pane = a.tmuxPane;
    const valid = (): boolean => guard() && byTarget.get(target) === a && a.tmuxPane === pane;
    try {
      return await withPaneInput(pane, async (live) => {
        const codex = backend.name === "codex";
        const nativePid = async (): Promise<number | undefined> => {
          const root = await panePidOf(pane);
          if (!root) return undefined;
          if (isClaudeFamily(backend.name)) return sessionOnPane(backend.homeDir, pane)?.pid;
          const ps = await psSnap();
          if (backend.name === "codebuddy") return registeredPidUnder(root, liveSessionPids(backend.homeDir), ps.kids);
          const executable = codex ? "codex" : basename(backend.bin);
          return registeredPidUnder(root, new Set([...ps.commands].filter(([, command]) => basename(command) === executable).map(([pid]) => pid)), ps.kids);
        };
        const pid = await nativePid();
        const panePid = await panePidOf(pane);
        if (!pid || !panePid || !(await tmuxPaneAlive(pane))) return { ok: false, reason: "original CLI process identity is unavailable" };
        const original = sessionOnPane(backend.homeDir, pane);
        // codebuddy 的会话身份不在注册表 (它 /clear 之后不更新), 只在这个进程自己的控制端点上。
        const cbEndpoint = backend.name === "codebuddy" ? codebuddyEndpointOf(backend.homeDir, pid) : undefined;
        const cbLive = async (): Promise<string | undefined> => (cbEndpoint ? codebuddyLiveSid(cbEndpoint) : undefined);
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
            const nextBackend = backendForPath(binding.jsonlPath);
            let nextPid: number | undefined;
            if (isClaudeFamily(nextBackend.name)) {
              const session = sessionOnPane(nextBackend.homeDir, binding.tmuxPane);
              if (session?.sessionId === binding.sessionId) nextPid = session.pid;
            }
            if (!isClaudeFamily(nextBackend.name)) {
              const ps = await psSnap();
              const executable = nextBackend.name === "codex" ? "codex" : basename(nextBackend.bin);
              const processIds = nextBackend.name === "codebuddy"
                ? liveSessionPids(nextBackend.homeDir)
                : new Set([...ps.commands].filter(([, command]) => basename(command) === executable).map(([childPid]) => childPid));
              nextPid = registeredPidUnder(nextPanePid, processIds, ps.kids);
              if (nextBackend.name === "codex" && codexSessionForPane(binding.tmuxPane)?.sessionId !== binding.sessionId) nextPid = undefined;
            }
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
            const actualSid = codex ? codexSessionForPane(pane)?.sessionId : original?.sessionId;
            if ((isClaudeFamily(backend.name) || codex) && actualSid !== prior.sid) return { ok: false, reason: "original session changed before workspace handoff" };
            durable = { ...prior, workspaceCwd: pendingCwd, spawnSid: attempt?.spawnSid ?? prior.spawnSid ?? randomUUID() };
            submitted(durable);
          }
          const spawnSid = durable.spawnSid ?? randomUUID();
          if (!durable.spawnSid) { durable = { ...durable, spawnSid }; submitted(durable); }
          if (!live() || !valid() || !guard()) return { ok: false, reason: "workspace handoff permission withdrawn before respawn" };
          // A daemon may have died after tmux launched the stable session but
          // before attach() persisted it. Recover that pane by its durable SID.
          const backendForSpawn = resolveCliBackend(cfg.wrc);
          const orphan = isClaudeFamily(backendForSpawn.name)
            ? readRegistry(backendForSpawn.homeDir).find((s) => s.sessionId === spawnSid && s.pane && s.pid > 0)
            : undefined;
          const codexOrphan = backendForSpawn.name === "codex" ? await (async () => {
            const panes = await runTmux(["list-panes", "-a", "-F", "#{pane_id}"]);
            if (!panes.ok) return undefined;
            for (const candidate of panes.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
              const [tag, session] = await Promise.all([
                runTmux(["show-options", "-p", "-t", candidate, "-v", "@corps_handoff_id"]),
                Promise.resolve(codexSessionForPane(candidate)),
              ]);
              if (tag.ok && tag.stdout.trim() === spawnSid && session?.sessionId) return session;
            }
            return undefined;
          })() : undefined;
          const recovery = orphan ? { pane: orphan.pane, sessionId: orphan.sessionId,
            jsonlPath: join(projectDirFor(a.jsonlPath, expandHome(pendingCwd)), `${orphan.sessionId}.jsonl`) } : codexOrphan;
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
        if (!(isClaudeFamily(backend.name) || backend.name === "codex" || backend.name === "codebuddy")) return { ok: false, reason: `${backend.name} native /clear completion is not verified; pane unchanged` };
        // 没有端点就没有 codebuddy 的完成核验 —— 一个按下去却认不出结果的 /clear 是纯破坏。
        if (backend.name === "codebuddy" && !cbEndpoint) return { ok: false, reason: "codebuddy process endpoint unavailable; native /clear not verifiable; pane unchanged" };
        let transaction = attempt ?? { pane, pid, panePid, sid: a.sessionId, at: Date.now() };
        if (transaction.pane !== pane || transaction.pid !== pid || (transaction.panePid && transaction.panePid !== panePid)) return { ok: false, reason: "original pane/CLI process changed; refusing /clear" };
        const sameProcess = async (): Promise<boolean> => live() && valid() && await nativePid() === transaction.pid && await panePidOf(pane) === panePid;
        // codebuddy 的「同一个会话」也由端点回答: 注册表认不出 pane, 读了也是 undefined。
        const sameSession = async (): Promise<boolean> => codex
          ? true
          : backend.name === "codebuddy" ? await cbLive() === transaction.sid
          : (sessionOnPane(backend.homeDir, pane)?.sessionId === transaction.sid && sessionOnPane(backend.homeDir, pane)?.status === "idle");
        const { command, emptyComposer, statusId } = nativeCommands(target, pane, codex, sameProcess, sameSession, guard);
        if (!attempt) {
          const actualSid = codex ? await statusId() : backend.name === "codebuddy" ? await cbLive() : original?.sessionId;
          if (actualSid !== transaction.sid) return { ok: false, reason: "native pane session changed/unconfirmed before /clear; refusing to clear an unbound context" };
          // 凭证先于第一下 /clear 按键落盘; reload 只核验原生状态, 绝不再次清空。
          if (!(await command("/clear", () => submitted(transaction)))) return { ok: false, reason: "native /clear submission unconfirmed; no retry" };
        }
        if (codex) {
          let empty = false;
          for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) {
            if (!(await sameProcess())) return { ok: false, reason: "Codex CLI process changed during /clear" };
            if (await emptyComposer()) { empty = true; break; }
          }
          const nextSid = empty ? await statusId() : undefined;
          if (!nextSid || nextSid === transaction.sid || (transaction.nextSid && transaction.nextSid !== nextSid)) return { ok: false, reason: "Codex native /status did not confirm the cleared thread; no retry" };
          if (sidsClaimedByOthers(target).has(nextSid)) return { ok: false, reason: "native Codex thread belongs to another member" };
          transaction = { ...transaction, nextSid };
          submitted(transaction);
          const actualRollout = () => codexSessions(expandHome(backend.projectsDir), expandHome(a.runningCwd)).find((s) => s.sessionId === nextSid);
          // 空 thread 不会先写 rollout; /rename 原生持久化当前 thread, 不发模型消息、不另起 thread。
          if (!actualRollout() && !(await command(`/rename ${displayName(target).replace(/[\r\n]/gu, " ") || "corps"}`))) return { ok: false, reason: "Codex /rename persistence unconfirmed; thread preserved" };
          let rollout = actualRollout();
          for (const end = Date.now() + 5000; !rollout && Date.now() < end; await sleep(100)) rollout = actualRollout();
          // rename 和 metadata 扫描之间仍可能有人原生切 thread; 最后再读当前 ID, 不绑错现场。
          if (!rollout || await statusId() !== nextSid || !(await sameProcess())) return { ok: false, reason: "Codex current thread/actual rollout metadata not confirmed; refusing binding" };
          recordCodexPaneSession({ sessionId: nextSid, jsonlPath: rollout.jsonlPath, cwd: a.runningCwd, pane, startedAt: transaction.at }, cfg.daemon.stateDir);
          if (a.sessionId !== nextSid) migrateAttachment(a, nextSid, rollout.jsonlPath, 0, true);
          log.info({ target, pane, pid, panePid, oldSessionId: transaction.sid, sessionId: nextSid, jsonlPath: rollout.jsonlPath }, "handoff: Codex native clear/status/rename confirmed in original CLI process");
          return { ok: true };
        }
        if (backend.name === "codebuddy") {
          // 完成只有这个进程自己说得准: /clear 之后端点上的会话换成新的, 同目录同时多出
          // 一份 <newSid>.jsonl (首条是人类行被 /clear 顶掉的那几条兄弟记录)。注册表在这
          // 里一个字都不会变 —— 别拿它当判据。
          for (const end = Date.now() + 20_000; Date.now() < end; await sleep(250)) {
            if (!(await sameProcess())) return { ok: false, reason: "codebuddy CLI process changed during /clear" };
            const nextSid = await cbLive();
            if (!nextSid || nextSid === transaction.sid) continue;
            const nextPath = join(dirname(a.jsonlPath), `${nextSid}.jsonl`);
            // 绑定要 tail 的文件必须已经落盘; 还没写出来就接着等, 不先绑一个空壳。
            if (!existsSync(nextPath)) continue;
            if (sidsClaimedByOthers(target).has(nextSid)) return { ok: false, reason: "codebuddy native session belongs to another member" };
            if (transaction.nextSid && transaction.nextSid !== nextSid) return { ok: false, reason: "codebuddy native session changed after clear confirmation" };
            transaction = { ...transaction, nextSid };
            submitted(transaction);
            if (a.sessionId !== nextSid) migrateAttachment(a, nextSid, nextPath, 0, true);
            log.info({ target, pane, pid, panePid, oldSessionId: transaction.sid, sessionId: nextSid, jsonlPath: nextPath }, "handoff: codebuddy native /clear confirmed by process endpoint");
            return { ok: true };
          }
          return { ok: false, reason: "codebuddy native /clear completion unconfirmed; original pane preserved, brief retained, no retry" };
        }
        for (const end = Date.now() + 20_000; Date.now() < end; await sleep(200)) {
          if (!(await sameProcess())) return { ok: false, reason: "CLI process changed during /clear" };
          const current = sessionOnPane(backend.homeDir, pane);
          if (!current || current.sessionId === transaction.sid || current.status !== "idle" || !(await emptyComposer())) continue;
          if (sidsClaimedByOthers(target).has(current.sessionId)) return { ok: false, reason: "native session identity belongs to another member" };
          if (transaction.nextSid && transaction.nextSid !== current.sessionId) return { ok: false, reason: "Claude native session changed after clear confirmation" };
          transaction = { ...transaction, nextSid: current.sessionId };
          submitted(transaction);
          if (a.sessionId !== current.sessionId) migrateAttachment(a, current.sessionId, join(dirname(a.jsonlPath), `${current.sessionId}.jsonl`), 0, true);
          log.info({ target, pane, pid, panePid, oldSessionId: transaction.sid, sessionId: current.sessionId }, "handoff: native /clear confirmed in original CLI process");
          return { ok: true };
        }
        return { ok: false, reason: "native /clear completion unconfirmed; original pane preserved, brief retained, no retry" };
      }, { guard: valid, timeoutMs: 60_000 });
    } catch (e) { return { ok: false, reason: String(e) }; }
  };

  return { verifyClearContext, verifyClearInput, nativeClearSupport, processIdentity, clearContext };
};
