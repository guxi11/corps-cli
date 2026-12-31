// pi: 会话身份与忙闲全由 corps 扩展 (cli/pi-extension.ts) 写的 pane 映射给出 (见 shared/pi.ts);
// 没有原生权限框 (审批只走扩展的 tool_call 闸), 没有可核验的原生 /clear, 运行中切模型不由 daemon 驱动。
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { CliBackend } from "../../../shared/cli-backends.js";
import { expandHome } from "../../../shared/paths.js";
import { piFindSession, piSessionForPane, piSessionsIn } from "../../../shared/pi.js";
import { finalLineArgs } from "../../charter-blocks.js";
import type { PsSnap } from "../pane-io.js";
import type { AgentCli, AgentCliCaps } from "./types.js";

/** pi 把 process.title 设成 `pi`: ps 的 comm 列就是它, 不随 node 路径变。 */
const EXECUTABLE = "pi";

const CAPS: AgentCliCaps = {
  // stopReason stop / length / aborted 是硬轮终, 静默期只兜 error 后的软收口。
  turnEndQuietMs: 4_000,
  modelRecord: "inline",
  hookBlindDialogs: false,
  charter: "first-message",
  imageInput: "path-ref",
  nativeConfirm: "independent",
  liveModelSwitch: false,
  forkClaim: "at-launch",
  resumeByTranscript: true,
  hookReview: false,
};

/** dist/daemon/session/cli → dist/cli/pi-extension.js (load-bearing: 启动行与一次性注入都用它)。 */
export const piExtensionPath = (): string =>
  fileURLToPath(new URL("../../../cli/pi-extension.js", import.meta.url));

const piPids = (ps: Pick<PsSnap, "commands">): Set<number> =>
  new Set([...ps.commands].filter(([, command]) => basename(command) === EXECUTABLE).map(([pid]) => pid));

const alive = (pid: number): boolean => {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

export const piCli = (backend: CliBackend): AgentCli => ({
  name: backend.name,
  backend,
  caps: CAPS,
  sessionsIn: (dir) => piSessionsIn(dir),
  findSession: piFindSession,
  sessionStartOnPane: (pane, stateDir) => piSessionForPane(pane, stateDir),
  commandPids: (snapshot) => piPids(snapshot),
  // agent_start / agent_settled 是 pi 自己的轮生命周期 (含工具与审批等待), 硬信号; 进程已死的映射不作数。
  idleFromTranscript: (jsonlPath, pane) => {
    const session = piSessionForPane(pane);
    if (!session || session.jsonlPath !== jsonlPath || !alive(session.pid)) return undefined;
    return !session.busy;
  },
  independentConfirm: { press: "pi 没有原生权限确认框, 审批只走 corps 扩展", modal: "pi has no native approval dialog" },
  liveSwitchRefusal: {
    model: "pi 运行中的模型请在终端 /model 切换；新开会话可指定 model",
    effort: "pi 运行中的思考强度请在终端切换；新开会话可指定 effort",
  },
  headless: async ({ cfg, jsonlPath, finalText }) => ({
    ok: true,
    cwd: expandHome(cfg.wrc.cwd),
    args: ["-p", finalText, "--session", jsonlPath, "-e", piExtensionPath(), ...finalLineArgs(backend), ...cfg.wrc.extraArgs],
    env: {},
  }),
  paneIdentityMissing: "pi pane session identity (corps extension mapping) is unavailable; refusing event injection before input exposure",
});
