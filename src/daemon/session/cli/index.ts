// AgentCli 注册表: 后端名 → 适配器。加一个后端 = 加一个文件 + 这里 FAMILIES 里一行。
import { activeBackends, CLI_BACKEND_DEFAULTS, type CliBackend, type CliBackendName } from "../../../shared/cli-backends.js";
import type { AgentCli } from "./types.js";
import { claudeCli } from "./claude.js";
import { codebuddyCli } from "./codebuddy.js";
import { codexCli } from "./codex.js";
import { piCli } from "./pi.js";

export type { AgentCli, AgentCliCaps, SessionRef } from "./types.js";

const FAMILIES: Record<CliBackendName, (backend: CliBackend) => AgentCli> = {
  claude: claudeCli,
  "claude-internal": claudeCli,
  tclaude: claudeCli,
  codebuddy: codebuddyCli,
  codex: codexCli,
  pi: piCli,
};

// 以数据描述对象为键: `bindCliBackends` 给主后端换 projectsDir 会产生新对象, 适配器跟着换, 不串。
const built = new WeakMap<CliBackend, AgentCli>();

/** 一个后端数据描述的行为适配器 (同一个描述对象恒返回同一个适配器)。 */
export const agentCli = (backend: CliBackend): AgentCli => {
  const hit = built.get(backend);
  if (hit) return hit;
  const made = FAMILIES[backend.name](backend);
  built.set(backend, made);
  return made;
};

/** 全部已知后端的适配器 (与 `bindCliBackends` 是否登记过无关) —— 要对「每一种后端」问一遍的场合用。 */
export const everyAgentCli = (): AgentCli[] => Object.values(CLI_BACKEND_DEFAULTS).map(agentCli);

/** 宪章随启动参数走 (codex developer_instructions) —— 这种后端不需要把宪章挂到首条注入上。未知后端按「随首条」处理。 */
export const charterRidesLaunch = (name: string | undefined): boolean => agentCliNamed(name)?.caps.charter === "launch-arg";

/** fork 出的子会话在启动时 CLI 就回报了 id / 转录 (不必等新转录出现再认领)。 */
export const forkKnownAtLaunch = (name: string | undefined): boolean => agentCliNamed(name)?.caps.forkClaim === "at-launch";

/** 只有后端名时 (cliOf 这类字符串) 取它: 先找已注册的活跃后端, 再退到内置默认。未知名 = undefined。 */
export const agentCliNamed = (name: string | undefined): AgentCli | undefined => {
  if (!name) return undefined;
  const backend = activeBackends().find((b) => b.name === name) ?? (Object.hasOwn(CLI_BACKEND_DEFAULTS, name) ? CLI_BACKEND_DEFAULTS[name as CliBackendName] : undefined);
  return backend ? agentCli(backend) : undefined;
};
