// 会话层接无头驱动的两个口子: ① 起会话 (spawn / --resume 重生 / clone 都走 MirrorPorts.spawnTmuxClaude)
// 先判驱动, 判成 headless 就起无头进程, 起不来回 tmux; ② 注入 (inject.ts 见 `hl:` pane 转到这里)。
// 别的 (探活 / 收掉 / Esc) 由 runTmux 的替身答, 判忙 / 判闲在 status.ts 认 `hl:`。
import type { Logger } from "pino";
import type { Config } from "../../shared/config.js";
import { resolveCliBackend } from "../../shared/cli-backends.js";
import { isHeadlessPane, judgeDriver, type DriverFacts } from "../../shared/headless.js";
import { headlessLaunchPlan, type SpawnArgs, type SpawnResult } from "../spawn-tmux.js";
import { headlessDriver, type HeadlessDriver } from "./driver-headless.js";
import type { InjectArgs, InjectResult } from "./pane-io.js";

/** 判驱动要的身份事实; 会话层不认识身份层, 由 index.ts 注入。缺省 (undefined) = 一律 tmux。 */
export type DriverFactsOf = (target: string) => Omit<DriverFacts, "target" | "backend" | "pinnedTmux"> | undefined;

export interface HeadlessSpawnDeps {
  cfg: Config;
  log: Logger;
  driver: HeadlessDriver;
  factsOf?: DriverFactsOf;
  /** 启动参数的来源 (缺省 headlessLaunchPlan: 会写 stateDir 下的会话 hook / MCP 文件、预信任工作区); 测试换替身。 */
  planOf?: typeof headlessLaunchPlan;
}

/** spawnTmuxClaude 的外层: 同签名, 判成 headless 时返回 `hl:` pane。 */
export const headlessAwareSpawn = (real: (a: SpawnArgs) => Promise<SpawnResult>, deps: HeadlessSpawnDeps) =>
  async (args: SpawnArgs): Promise<SpawnResult> => {
    const { cfg, log, driver } = deps;
    const target = args.target ?? "";
    const facts = target ? deps.factsOf?.(target) : undefined;
    // 交接 (handoffId) 要靠 pane 选项记交接身份, 只走 tmux。
    if (!facts || args.handoffId) return real(args);
    const backend = args.resumeSessionId && args.cli ? args.cli : resolveCliBackend(cfg.wrc).name;
    const pin = driver.takePin(target);
    const v = judgeDriver(cfg.wrc.headless, { ...facts, target, backend, pinnedTmux: !!pin });
    if (v.driver !== "headless") {
      if (cfg.wrc.headless.enabled) log.debug({ target, why: pin ?? v.why }, "headless: 判 tmux");
      return real(args);
    }
    // 无头进程不占 pty, 但失控的重生循环照样会把机器吃满: 与 tmux 共用 hardMaxPanes 这条线, 到了就回 tmux (那边有自己的上限)。
    const cap = cfg.wrc.spawnGuard.hardMaxPanes;
    if (cap > 0 && driver.list().length >= cap) {
      log.warn({ target, cap, live: driver.list().length }, "headless: 无头进程数已达 wrc.spawnGuard.hardMaxPanes, 回 tmux");
      return real(args);
    }
    const planned = (deps.planOf ?? headlessLaunchPlan)(args);
    if (!planned.ok) {
      log.warn({ target, reason: planned.reason }, "headless: 启动参数备不出, 回 tmux");
      return real(args);
    }
    const r = await driver.start(planned.plan, target);
    if (!r.ok) {
      // 起不来算一次异常: 连着几次就钉回 tmux, 不必每条消息都先试一遍无头。
      log.warn({ target, reason: r.reason }, "headless: 进程起不来, 回 tmux");
      return real(args);
    }
    const { plan } = planned;
    log.info({ target, pane: r.pane, sessionId: plan.sessionId, why: v.why, resume: !!args.resumeSessionId, fork: !!args.forkSession }, "headless: 会话起在无头驱动上");
    return {
      ok: true, sessionId: plan.sessionId, jsonlPath: plan.jsonlPath, tmuxPane: r.pane, tmuxSession: "", cwd: plan.cwd, cli: plan.backend,
      ...(args.model?.trim() ? { model: plan.model } : {}),
      ...(plan.effort ? { effort: plan.effort } : {}),
    };
  };

/** inject() 对 `hl:` pane 的那一支。没有 tmux 那套「贴 → 看屏 → 回车 → 验」: 写一行 stdin, 等回显。 */
export const injectHeadless = async (args: InjectArgs, driver: HeadlessDriver | undefined = headlessDriver()): Promise<InjectResult> => {
  const pane = (args.tmuxTarget ?? "").trim();
  if (!driver || !isHeadlessPane(pane)) return { ok: false, retryable: true, reason: "headless driver not installed" };
  if (!driver.alive(pane)) return { ok: false, retryable: true, reason: "headless process is not running" };
  if (args.requireIdle && !(await args.requireIdle())) return { ok: false, retryable: true, reason: "target has no confirmed idle evidence" };
  const identity = { sessionId: args.sessionId, transcript: args.jsonlPath };
  if (args.guard && !args.guard("paste", identity)) return { ok: false, retryable: true, reason: "inject permission withdrawn" };
  const text = args.prepareText?.() ?? args.text;
  // 无头进程没有剪贴板: 图片按 `@<路径>` 引用, CLI 在提交时内联 (同 spawn-mode)。
  const images = args.images ?? [];
  const refs = images.map((p) => `@${p}`).join("\n");
  const finalText = refs ? (text ? `${refs}\n${text}` : refs) : text;
  if (args.guard && !args.guard("submit", identity)) return { ok: false, retryable: true, reason: "inject permission withdrawn" };
  args.beforeInput?.();
  const r = await driver.send(pane, finalText);
  if (!r.ok) args.log.warn({ pane, sessionId: args.sessionId, reason: r.reason, uncertain: r.uncertain }, "headless: inject not accepted");
  return r;
};
