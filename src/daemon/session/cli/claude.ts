// claude / claude-internal / tclaude: 同一套转录 + hook + 会话注册表, 只有二进制与家目录不同。
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { sleep } from "../../../shared/std.js";
import { readRegistry, sessionOnPane } from "../../corps-session.js";
import type { CliBackend, CliBackendName } from "../../../shared/cli-backends.js";
import { expandHome } from "../../../shared/paths.js";
import { prepareSessionHooks, sessionHookArgs } from "../../../shared/session-hooks.js";
import { prepareSessionSkills, sessionSkillArgs, skillTransportOf } from "../../../shared/session-skills.js";
import type { AgentCli, AgentCliCaps, HeadlessSpec, NativeClear, SessionRef } from "./types.js";
import { idleFromTranscriptFile } from "./transcript-idle.js";
import { finalLineArgs } from "../../charter-blocks.js";

/** `<dir>/<sid>.jsonl` 平铺布局 (claude / codebuddy 共用): 目录读不出就是没有。 */
export const flatSessionsIn = (dir: string): SessionRef[] => {
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { return []; }
  return names.map((n) => ({ sessionId: n.replace(/\.jsonl$/, ""), jsonlPath: join(dir, n) }));
};

/** `<root>/<任意项目目录>/<sid>.jsonl`: EnterWorktree 会把同一个 sid 的转录搬到兄弟项目目录。 */
export const flatFindSession = (root: string, sid: string): string[] => {
  try { return readdirSync(root).map((d) => join(root, d, `${sid}.jsonl`)); } catch { return []; }
};

const CAPS: AgentCliCaps = {
  // 硬信号兜底, 软收口极少触发。
  turnEndQuietMs: 4_000,
  modelRecord: "inline",
  hookBlindDialogs: false,
  charter: "first-message",
  imageInput: "clipboard",
  nativeConfirm: "pressable",
  liveModelSwitch: true,
  forkClaim: "await-transcript",
  resumeByTranscript: true,
  hookReview: false,
};

/** 一次性注入的追加环境: tclaude 的更新检查 / 提示只属于人手交互会话, corps 的一次性注入不参与。 */
const HEADLESS_ENV: Partial<Record<CliBackendName, Record<string, string>>> = { tclaude: { TCLAUDE_SKIP_UPDATE: "1" } };

/** claude 系 / codebuddy 共用的 `-p --resume` 一次性注入。会话 hook / skill 按会话注入 (不再靠全机注册):
 *  没有活 pane 的会话工具调用同样要出卡, skill 同样不留全局痕迹; 注入失败只告警, 退回 CLI 自己的权限流。 */
export const printResumePlan = (backend: CliBackend, { cfg, log, sessionId, finalText, target }: HeadlessSpec): Promise<{ ok: true; cwd: string; args: string[]; env: Record<string, string> }> => {
  const hookArgs = (() => {
    try { return sessionHookArgs(backend.name, prepareSessionHooks(expandHome(cfg.daemon.stateDir), cfg.approval.hookTimeoutSec)); }
    catch (e) { log.warn({ err: (e as Error).message }, "mirror inject: session hook injection failed — falls back to the CLI's own permission flow"); return []; }
  })();
  const skillArgs = (() => {
    try {
      const spec = prepareSessionSkills(expandHome(cfg.daemon.stateDir), skillTransportOf(target));
      return spec ? sessionSkillArgs(backend.name, spec) : [];
    } catch (e) {
      log.warn({ err: (e as Error).message }, "mirror inject: session skill injection failed");
      return [];
    }
  })();
  return Promise.resolve({
    ok: true,
    cwd: expandHome(cfg.wrc.cwd),
    args: ["-p", finalText, ...hookArgs, ...skillArgs, ...finalLineArgs(backend), "--resume", sessionId, "--output-format", "stream-json", "--verbose", ...cfg.wrc.extraArgs],
    env: HEADLESS_ENV[backend.name] ?? {},
  });
};

/** 注册表读口; 测试换成假的 (真的 `sessionOnPane` 要核对 tty 前台进程组)。 */
export interface ClaudeRegistry { sessionOnPane: typeof sessionOnPane; readRegistry: typeof readRegistry }
const REAL_REGISTRY: ClaudeRegistry = { sessionOnPane, readRegistry };

/** claude 系的原生 `/clear`: 身份全在它自己的注册表里 (pid / 会话 id / 状态 / tmux pane), 不必另问进程。 */
const claudeClear = (backend: CliBackend, { sessionOnPane, readRegistry }: ClaudeRegistry): NativeClear => ({
  statusCommand: false,
  identityPid: (pane) => sessionOnPane(backend.homeDir, pane)?.pid,
  verify: async (clear) => {
    const actual = sessionOnPane(backend.homeDir, clear.pane);
    return actual?.pid === clear.pid && actual.sessionId === clear.nextSid;
  },
  pidOnPane: async (pane) => sessionOnPane(backend.homeDir, pane)?.pid,
  evidencePid: async (pane, _panePid, sessionId) => {
    const session = sessionOnPane(backend.homeDir, pane);
    return session?.sessionId === sessionId ? session.pid : undefined;
  },
  sidOnPane: (pane) => sessionOnPane(backend.homeDir, pane)?.sessionId,
  recoverSpawned: async (spawnSid, transcriptFor) => {
    const orphan = readRegistry(backend.homeDir).find((s) => s.sessionId === spawnSid && s.pane && s.pid > 0);
    return orphan && { pane: orphan.pane, sessionId: orphan.sessionId, jsonlPath: transcriptFor(orphan.sessionId) };
  },
  begin: async (pane) => {
    const original = sessionOnPane(backend.homeDir, pane);
    return {
      ok: true,
      currentSid: async () => original?.sessionId,
      sameSession: async (sid) => sessionOnPane(backend.homeDir, pane)?.sessionId === sid && sessionOnPane(backend.homeDir, pane)?.status === "idle",
      // 完成 = 注册表里同一 pane 上出现另一个会话 id, 且已 idle、输入框是空的。
      settle: async (c) => {
        for (const end = Date.now() + 20_000; Date.now() < end; await sleep(200)) {
          if (!(await c.sameProcess())) return { ok: false, reason: "CLI process changed during /clear" };
          const current = sessionOnPane(backend.homeDir, pane);
          if (!current || current.sessionId === c.tx().sid || current.status !== "idle" || !(await c.emptyComposer())) continue;
          if (c.claimedByOthers().has(current.sessionId)) return { ok: false, reason: "native session identity belongs to another member" };
          if (c.tx().nextSid && c.tx().nextSid !== current.sessionId) return { ok: false, reason: "Claude native session changed after clear confirmation" };
          c.confirm(current.sessionId);
          if (c.a.sessionId !== current.sessionId) c.migrate(current.sessionId, join(dirname(c.a.jsonlPath), `${current.sessionId}.jsonl`));
          c.log.info({ target: c.target, pane, pid: c.pid, panePid: c.panePid, oldSessionId: c.tx().sid, sessionId: current.sessionId }, "handoff: native /clear confirmed in original CLI process");
          return { ok: true };
        }
        return { ok: false, reason: "native /clear completion unconfirmed; original pane preserved, brief retained, no retry" };
      },
    };
  },
});

export const claudeCli = (backend: CliBackend, registry: ClaudeRegistry = REAL_REGISTRY): AgentCli => ({
  name: backend.name,
  backend,
  caps: CAPS,
  sessionsIn: (dir) => flatSessionsIn(dir),
  findSession: flatFindSession,
  headless: (spec) => printResumePlan(backend, spec),
  // 注册表说 busy 的 pane 转录再像闲也不翻案; 其余只在转录确定闲时答 true (见 transcript-idle.ts)。
  idleFromTranscript: (jsonlPath, pane) =>
    idleFromTranscriptFile(jsonlPath, !!pane && registry.sessionOnPane(backend.homeDir, pane)?.status === "busy"),
  idleFromTranscriptSoft: true,
  nativeClear: claudeClear(backend, registry),
  paneIdentityMissing: "Claude pane session identity is unavailable; refusing event injection before input exposure because the receiving session/transcript cannot be verified",
});
