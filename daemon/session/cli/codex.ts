// codex: rollout 按日期分区, cwd / id 在 session_meta 里; 宪章走 developer_instructions; 沙箱审批归它自己;
// 线程由它自己的 app-server 备好, pane 身份由 SessionStart hook 落的映射给出 (见 shared/codex.ts)。
import { closeSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonSocketPath } from "../../../shared/daemon-addr.js";
import { codexHookCommand, codexHookLaunchArgs } from "../../../shared/codex-hooks.js";
import { expandHome } from "../../../shared/paths.js";
import { codexSessions, codexSessionForPane, recordCodexPaneSession } from "../../../shared/codex.js";
import { sleep } from "../../../shared/std.js";
import { codexTurnBusy } from "../../peers.js";
import type { CliBackend } from "../../../shared/cli-backends.js";
import { psSnap, registeredPidUnder, type PsSnap } from "../pane-io.js";
import { runTmux } from "../../spawn-tmux.js";
import type { AgentCli, AgentCliCaps, NativeClear } from "./types.js";

/** 进程命令名 (按 basename 认): codex 的二进制名固定, 不随配置换。 */
const EXECUTABLE = "codex";

const CAPS: AgentCliCaps = {
  // turn_duration 硬信号兜底, 与 claude 同值。
  turnEndQuietMs: 4_000,
  modelRecord: "separate",
  hookBlindDialogs: false,
  charter: "launch-arg",
  imageInput: "verified-paste",
  nativeConfirm: "independent",
  liveModelSwitch: false,
  forkClaim: "at-launch",
  resumeByTranscript: false,
  hookReview: true,
};

/** pane 的进程树里按命令名认出的 codex pid (它没有注册表, 只有 SessionStart 映射)。 */
const codexPids = (ps: Pick<PsSnap, "commands">): Set<number> =>
  new Set([...ps.commands].filter(([, command]) => basename(command) === EXECUTABLE).map(([pid]) => pid));

/** codex 的原生 `/clear`: 会话身份靠 SessionStart 映射 + `/status` 读线程 id; 空线程不落 rollout, 要 `/rename` 逼它持久化。 */
const codexClear = (backend: CliBackend): NativeClear => ({
  statusCommand: true,
  verify: async (clear, panePid) => {
    if (codexSessionForPane(clear.pane)?.sessionId !== clear.nextSid) return false;
    const ps = await psSnap();
    return registeredPidUnder(panePid, codexPids(ps), ps.kids) === clear.pid;
  },
  pidOnPane: async (_pane, root) => {
    const ps = await psSnap();
    return registeredPidUnder(root, codexPids(ps), ps.kids);
  },
  evidencePid: async (pane, panePid, sessionId) => {
    const ps = await psSnap();
    const nextPid = registeredPidUnder(panePid, codexPids(ps), ps.kids);
    return codexSessionForPane(pane)?.sessionId !== sessionId ? undefined : nextPid;
  },
  sidOnPane: (pane) => codexSessionForPane(pane)?.sessionId,
  // 上次 daemon 在 tmux 起了稳定会话却没来得及 attach: 按 pane 上的 handoff 标记 + SessionStart 映射认回来。
  recoverSpawned: async (spawnSid) => {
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
  },
  begin: async () => ({
    ok: true,
    currentSid: (statusId) => statusId(),
    sameSession: async () => true,
    settle: async (c) => {
      let empty = false;
      for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) {
        if (!(await c.sameProcess())) return { ok: false, reason: "Codex CLI process changed during /clear" };
        if (await c.emptyComposer()) { empty = true; break; }
      }
      const nextSid = empty ? await c.statusId() : undefined;
      if (!nextSid || nextSid === c.tx().sid || (c.tx().nextSid && c.tx().nextSid !== nextSid)) return { ok: false, reason: "Codex native /status did not confirm the cleared thread; no retry" };
      if (c.claimedByOthers().has(nextSid)) return { ok: false, reason: "native Codex thread belongs to another member" };
      c.confirm(nextSid);
      const actualRollout = () => codexSessions(expandHome(backend.projectsDir), expandHome(c.a.runningCwd)).find((s) => s.sessionId === nextSid);
      // 空 thread 不会先写 rollout; /rename 原生持久化当前 thread, 不发模型消息、不另起 thread。
      if (!actualRollout() && !(await c.command(`/rename ${c.displayName().replace(/[\r\n]/gu, " ") || "corps"}`))) return { ok: false, reason: "Codex /rename persistence unconfirmed; thread preserved" };
      let rollout = actualRollout();
      for (const end = Date.now() + 5000; !rollout && Date.now() < end; await sleep(100)) rollout = actualRollout();
      // rename 和 metadata 扫描之间仍可能有人原生切 thread; 最后再读当前 ID, 不绑错现场。
      if (!rollout || await c.statusId() !== nextSid || !(await c.sameProcess())) return { ok: false, reason: "Codex current thread/actual rollout metadata not confirmed; refusing binding" };
      recordCodexPaneSession({ sessionId: nextSid, jsonlPath: rollout.jsonlPath, cwd: c.a.runningCwd, pane: c.pane, startedAt: c.tx().at }, c.stateDir);
      if (c.a.sessionId !== nextSid) c.migrate(nextSid, rollout.jsonlPath);
      c.log.info({ target: c.target, pane: c.pane, pid: c.pid, panePid: c.panePid, oldSessionId: c.tx().sid, sessionId: nextSid, jsonlPath: rollout.jsonlPath }, "handoff: Codex native clear/status/rename confirmed in original CLI process");
      return { ok: true };
    },
  }),
});

export const codexCli = (backend: CliBackend): AgentCli => ({
  name: backend.name,
  backend,
  caps: CAPS,
  // rollout 目录不按 cwd 编码: 整棵 sessions/ 扫一遍, 按 session_meta.cwd 过滤。
  sessionsIn: (dir, absCwd) => codexSessions(dir, absCwd),
  findSession: (root, sid) => codexSessions(root).filter((x) => x.sessionId === sid).map((x) => x.jsonlPath),
  sessionStartOnPane: (pane, stateDir) => codexSessionForPane(pane, stateDir),
  // codex 起在前台 bash 包装下, 没有 Claude 式注册表: 进程只能按命令名认。
  commandPids: (snapshot) => codexPids(snapshot),
  independentConfirm: { press: "Codex 原生沙箱审批必须单独处理", modal: "Codex native approval is independent" },
  // 原生生命周期事件熬得过工具等待与被调暗的 spinner 脚注; 重生的 CLI 不可能还在跑上一个进程的轮 (since)。
  idleFromTranscript: (jsonlPath, pane) => {
    const session = codexSessionForPane(pane);
    const busy = codexTurnBusy(jsonlPath, session?.jsonlPath === jsonlPath ? session.startedAt : 0);
    return busy === undefined ? undefined : !busy;
  },
  // codex 的 rollout 记着它自己的 cwd; 钩子 (审批桥) 与 MCP 一样是本次调用的临时覆盖, 不写全机配置。
  // 读不到 rollout / 备不齐钩子 = 拒绝: 不带病起一个没有审批桥的 codex。
  liveSwitchRefusal: {
    model: "Codex 运行中的模型请在终端 /model 切换；新开会话可指定 model",
    effort: "Codex 运行中的推理强度请在终端 /model 切换；新开会话可指定 effort",
  },
  headless: async ({ cfg, jsonlPath, sessionId, text, images }) => {
    let cwd = expandHome(cfg.wrc.cwd);
    let codexArgs: string[];
    try {
      const fd = openSync(jsonlPath, "r");
      let head: string;
      try { const buf = Buffer.alloc(256 * 1024); head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8"); }
      finally { closeSync(fd); }
      const meta = JSON.parse(head.split("\n", 1)[0]!).payload;
      if (typeof meta?.cwd === "string") cwd = meta.cwd;
      const hookEntry = fileURLToPath(new URL("../../../cli/codex-hook.js", import.meta.url));
      const { loadConfig } = await import("../../../shared/config.js");
      const command = codexHookCommand(loadConfig().sourcePath, daemonSocketPath(cfg), hookEntry);
      codexArgs = await codexHookLaunchArgs(backend.bin, cwd, command, cfg.approval.hookTimeoutSec + 10, cfg.approval.enabled);
    } catch (e) { return { ok: false, reason: `Codex resume setup failed: ${(e as Error).message}` }; }
    return {
      ok: true, cwd, env: {},
      args: ["exec", "resume", "--json", ...codexArgs,
        ...cfg.wrc.extraArgs.filter((arg) => !arg.startsWith("--disallowedTools")),
        ...images.flatMap((path) => ["--image", path]), sessionId, text],
    };
  },
  nativeClear: codexClear(backend),
  paneIdentityMissing: "Codex SessionStart pane identity is unavailable; refusing event injection before input exposure",
});
