// 无头驱动: 常驻 `claude -p --input-format stream-json` 子进程的注册表与生命周期。
// 会话层仍按「pane」思考 —— 每个进程有一个 `hl:…` 的 pane id (shared/headless.ts), 所有
// `tmux -t hl:…` 调用被 spawn-tmux 的 runTmux 截给这里的 `tmux` (探活 / 收掉 / Esc), 注入由
// inject.ts 转给 `send`。转录照旧由 CLI 写进 jsonl, 尾随 / 轮存储 / room 都不必知道驱动换了。
//
// 不变量:
//   · 一个 sid 同一时刻只有一个进程持有: 起新进程前, 同 sid 的旧进程必须已经退出 (start 会先收)。
//   · 忙 = 写入一条 user 到收到它那一轮的 result 之间。忙时不写 (阶段 1 不插队), 与 tmux 路径
//     「等这一轮结束再投」同口径。
//   · 「已收下」只认 --replay-user-messages 带回的同 uuid 回显; 写进去了却等不到回显 = 不确定,
//     交给调用方按 uncertain 处理, 绝不自动重发。
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Logger } from "pino";
import type { Config } from "../../shared/config.js";
import { augmentedPath } from "../../shared/exec-path.js";
import {
  billingWarning, HEADLESS_DISALLOWED, HEADLESS_IO_ARGS, HEADLESS_PANE_PREFIX, headlessEnv, initFactsOf, initializeLine, interruptLine, isHeadlessPane, judgeBreaker, parseLine, userLine,
  type InitFacts,
} from "../../shared/headless.js";
import type { ExecResult, HeadlessLaunch } from "../spawn-tmux.js";
import type { InjectResult } from "./pane-io.js";

export type HeadlessKnobsCfg = Config["wrc"]["headless"];

export interface HeadlessProc {
  pane: string;
  target: string;
  sessionId: string;
  jsonlPath: string;
  cwd: string;
  pid: number;
  startedAt: number;
  lastActive: number;
  busy: boolean;
  apiKeySource?: string;
  /** 启动探测 (initialize) 的应答。 */
  init?: InitFacts;
}

interface Live extends HeadlessProc {
  child: ChildProcess;
  stopping: boolean;
  exited: boolean;
  stderrTail: string;
  acks: Map<string, (ok: boolean) => void>;
  controls: Map<string, (ok: boolean, payload?: unknown) => void>;
  turnWaiters: Array<() => void>;
  exitWaiters: Array<() => void>;
}

export type SpawnProc = (bin: string, argv: string[], opts: SpawnOptions) => ChildProcess;

export interface HeadlessDriverDeps {
  knobs: () => HeadlessKnobsCfg;
  log: Logger;
  spawnProc?: SpawnProc;
  now?: () => number;
  /** 写入到回显的上限。冷进程的第一条要等 SessionStart hook + MCP 就绪, 实测 5~12s。 */
  ackTimeoutMs?: number;
  /** 启动探测: 等 initialize 应答多久 (实测 ~0.9s, 早于首条回显的 ~4s —— 它证明进程说这套协议, 不等于会话已完全就绪)。超时 / 先退出 = 起不来。 */
  initTimeoutMs?: number;
  /** 收进程: 关 stdin 后等它自己退多久, 再 SIGTERM, 再 SIGKILL。 */
  stopGraceMs?: number;
  /** 进程退出 (crash = 不是我们要它退的)。 */
  onExit?: (p: HeadlessProc, info: { crash: boolean; code: number | null; signal: string | null; stderrTail: string; tripped: boolean }) => void;
}

export interface HeadlessDriver {
  start: (plan: HeadlessLaunch, target: string) => Promise<{ ok: true; pane: string } | { ok: false; reason: string }>;
  owns: (pane: string) => boolean;
  alive: (pane: string) => boolean;
  /** undefined = 不是我的 pane。 */
  busy: (pane: string) => boolean | undefined;
  info: (pane: string) => HeadlessProc | undefined;
  send: (pane: string, text: string) => Promise<InjectResult>;
  interrupt: (pane: string) => Promise<boolean>;
  stop: (pane: string, why: string) => Promise<void>;
  /** 钉住 tmux: takeover = 人要看, 只管下一次判 (用一次就清); breaker = 熔断, 直到 unpin (/new)。 */
  pin: (target: string, kind: "takeover" | "breaker", why: string) => void;
  /** 判驱动时问: 钉住了吗 (takeover 那种问一次就消费掉)。 */
  takePin: (target: string) => string | undefined;
  unpin: (target: string) => void;
  paneOfTarget: (target: string) => string | undefined;
  list: () => HeadlessProc[];
  reapIdle: () => Promise<number>;
  /** runTmux 对 `-t hl:…` 的替身。 */
  tmux: (args: readonly string[]) => Promise<ExecResult>;
  shutdown: () => Promise<void>;
}

const view = (p: Live): HeadlessProc => ({
  pane: p.pane, target: p.target, sessionId: p.sessionId, jsonlPath: p.jsonlPath, cwd: p.cwd, pid: p.pid,
  startedAt: p.startedAt, lastActive: p.lastActive, busy: p.busy, ...(p.apiKeySource !== undefined ? { apiKeySource: p.apiKeySource } : {}),
  ...(p.init ? { init: p.init } : {}),
});

const fail = (stderr: string): ExecResult => ({ ok: false, stdout: "", stderr, code: 1 });
const okOut = (stdout = ""): ExecResult => ({ ok: true, stdout, stderr: "", code: 0 });

export const createHeadlessDriver = (deps: HeadlessDriverDeps): HeadlessDriver => {
  const { knobs, log } = deps;
  const spawnProc: SpawnProc = deps.spawnProc ?? ((bin, argv, opts) => nodeSpawn(bin, argv, opts));
  const now = deps.now ?? Date.now;
  const ackTimeoutMs = deps.ackTimeoutMs ?? 60_000;
  const initTimeoutMs = deps.initTimeoutMs ?? 45_000;
  const stopGraceMs = deps.stopGraceMs ?? 5_000;
  const procs = new Map<string, Live>();
  const crashes = new Map<string, number[]>();
  const pins = new Map<string, { kind: "takeover" | "breaker"; why: string }>();

  const finishTurn = (p: Live): void => {
    p.busy = false;
    p.lastActive = now();
    for (const w of p.turnWaiters.splice(0)) w();
  };

  const onLine = (p: Live, line: string): void => {
    const ev = parseLine(line);
    switch (ev.kind) {
      case "init":
        if (ev.sessionId) p.sessionId = ev.sessionId;
        if (p.apiKeySource === undefined) {
          p.apiKeySource = ev.apiKeySource;
          const billing = knobs().billing;
          // 订阅模式下 init 报出 API key 来源 = 剥环境没剥干净 (或 CLI 从别处读到了 key): 大声说出来。
          (billing === "subscription" && ev.apiKeySource && ev.apiKeySource !== "none" ? log.warn : log.info)
            .call(log, { target: p.target, pane: p.pane, sessionId: p.sessionId, apiKeySource: ev.apiKeySource, model: ev.model, billing }, "headless: init");
        }
        return;
      case "ack":
        if (ev.sessionId) p.sessionId = ev.sessionId;
        p.acks.get(ev.uuid)?.(true);
        p.acks.delete(ev.uuid);
        return;
      case "result":
        if (ev.sessionId) p.sessionId = ev.sessionId;
        finishTurn(p);
        return;
      case "control":
        p.controls.get(ev.requestId)?.(ev.ok, ev.payload);
        p.controls.delete(ev.requestId);
        return;
      default:
        return;
    }
  };

  const recordCrash = (target: string): boolean => {
    const k = knobs();
    const { tripped, recent } = judgeBreaker([...(crashes.get(target) ?? []), now()], now(), k.maxCrashes, k.crashWindowMin * 60_000);
    crashes.set(target, recent);
    if (tripped) pins.set(target, { kind: "breaker", why: `无头进程 ${k.crashWindowMin} 分钟内异常退出 ${recent.length} 次` });
    return tripped;
  };

  const onExit = (p: Live, code: number | null, signal: string | null): void => {
    if (p.exited) return;
    p.exited = true;
    procs.delete(p.pane);
    for (const [, r] of p.acks) r(false);
    p.acks.clear();
    for (const [, r] of p.controls) r(false);
    p.controls.clear();
    finishTurn(p);
    const crash = !p.stopping;
    const tripped = crash ? recordCrash(p.target) : false;
    (crash ? log.warn : log.info).call(log, { target: p.target, pane: p.pane, sessionId: p.sessionId, code, signal, crash, tripped, stderrTail: p.stderrTail.slice(-300) }, "headless: process exited");
    for (const w of p.exitWaiters.splice(0)) w();
    deps.onExit?.(view(p), { crash, code, signal, stderrTail: p.stderrTail, tripped });
  };

  const waitExit = (p: Live, ms: number): Promise<boolean> => p.exited ? Promise.resolve(true) : new Promise((resolve) => {
    const t = setTimeout(() => resolve(p.exited), ms);
    p.exitWaiters.push(() => { clearTimeout(t); resolve(true); });
  });

  const stop = async (pane: string, why: string): Promise<void> => {
    const p = procs.get(pane);
    if (!p || p.exited) return;
    p.stopping = true;
    log.info({ target: p.target, pane, sessionId: p.sessionId, why, busy: p.busy }, "headless: stopping");
    // stdin EOF 是 -p 模式的正常收尾: 进行中的这一轮会被放弃, 已落盘的转录不受影响。
    try { p.child.stdin?.end(); } catch { /* 已断 */ }
    if (await waitExit(p, stopGraceMs)) return;
    try { p.child.kill("SIGTERM"); } catch { /* 已退 */ }
    if (await waitExit(p, stopGraceMs)) return;
    try { p.child.kill("SIGKILL"); } catch { /* 已退 */ }
    await waitExit(p, stopGraceMs);
  };

  const start: HeadlessDriver["start"] = async (plan, target) => {
    // 同一个 sid 只许一个持有者: --resume 同 sid 之前, 先把还活着的旧进程收掉。
    for (const p of [...procs.values()]) if (p.sessionId === plan.sessionId || p.target === target) await stop(p.pane, "replaced by a new headless start");
    const k = knobs();
    const argv = [...plan.argv, ...HEADLESS_IO_ARGS, "--disallowedTools", ...HEADLESS_DISALLOWED];
    const env = headlessEnv({ ...process.env, PATH: augmentedPath(process.env.PATH) }, plan.env, k.billing);
    let child: ChildProcess;
    try {
      child = spawnProc(plan.bin, argv, { cwd: plan.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      return { ok: false, reason: `spawn ${plan.bin}: ${(e as Error).message}` };
    }
    const pane = `${HEADLESS_PANE_PREFIX}${randomBytes(4).toString("hex")}`;
    const t = now();
    const p: Live = {
      pane, target, sessionId: plan.sessionId, jsonlPath: plan.jsonlPath, cwd: plan.cwd, pid: child.pid ?? 0,
      startedAt: t, lastActive: t, busy: false, child, stopping: false, exited: false, stderrTail: "",
      acks: new Map(), controls: new Map(), turnWaiters: [], exitWaiters: [],
    };
    let spawnError: Error | undefined;
    child.on("error", (err) => { spawnError = err; onExit(p, null, null); });
    child.on("exit", (code, signal) => onExit(p, code, signal));
    child.stdin?.on("error", () => { /* EPIPE: exit 事件会收尾 */ });
    child.stderr?.on("data", (chunk: Buffer) => { p.stderrTail = (p.stderrTail + chunk.toString("utf8")).slice(-1500); });
    if (child.stdout) createInterface({ input: child.stdout }).on("line", (line) => onLine(p, line));
    procs.set(pane, p);
    // 启动探测: 能应答 initialize 才算起来了 (参数被拒 / 二进制不在 / 不说这套协议的 CLI 都在这里露馅)。
    const probeId = randomUUID();
    const probed = new Promise<{ ok: boolean; payload?: unknown }>((resolve) => {
      const timer = setTimeout(() => { p.controls.delete(probeId); resolve({ ok: false }); }, initTimeoutMs);
      p.controls.set(probeId, (ok, payload) => { clearTimeout(timer); resolve({ ok, payload }); });
    });
    try { child.stdin?.write(initializeLine(probeId)); } catch { /* exit 事件会收尾 */ }
    const probe = await probed;
    if (p.exited || !probe.ok) {
      const reason = spawnError ? `spawn ${plan.bin}: ${spawnError.message}`
        : p.exited ? `${plan.bin} 起来后立即退出: ${p.stderrTail.slice(-300) || "(无输出)"}`
        : `${plan.bin} 没应答启动探测 (initialize, ${initTimeoutMs}ms): ${p.stderrTail.slice(-200) || "(无输出)"}`;
      if (!p.exited) await stop(pane, "startup probe failed");
      return { ok: false, reason };
    }
    p.init = initFactsOf(probe.payload);
    const warn = billingWarning(knobs().billing, p.init);
    (warn ? log.warn : log.info).call(log, { target, pane, pid: p.pid, sessionId: plan.sessionId, cwd: plan.cwd, model: plan.model || undefined, ...p.init, ...(warn ? { warn } : {}) }, "headless: started");
    return { ok: true, pane };
  };

  const send: HeadlessDriver["send"] = async (pane, text) => {
    const p = procs.get(pane);
    if (!p || p.exited || p.stopping) return { ok: false, retryable: true, reason: "headless process is not running" };
    if (p.busy) return { ok: false, retryable: true, reason: "headless session busy (mid-turn injection is off)" };
    const uuid = randomUUID();
    const acked = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { p.acks.delete(uuid); resolve(false); }, ackTimeoutMs);
      p.acks.set(uuid, (ok) => { clearTimeout(timer); resolve(ok); });
    });
    const wrote = await new Promise<boolean>((resolve) => {
      try { p.child.stdin?.write(userLine(text, uuid), (err) => resolve(!err)); } catch { resolve(false); }
    });
    if (!wrote) {
      p.acks.delete(uuid);
      return { ok: false, retryable: true, reason: "headless stdin write failed" };
    }
    p.busy = true;
    p.lastActive = now();
    if (await acked) return { ok: true };
    // 进程退了却没回显: 回显先于处理, 没回显就没开始处理 —— 可以重投。
    if (p.exited) return { ok: false, retryable: true, reason: `headless process exited before accepting the message: ${p.stderrTail.slice(-200)}` };
    return { ok: false, uncertain: true, reason: "已写入无头会话但没等到收下回显; 为免重复执行不会自动重发" };
  };

  const interrupt: HeadlessDriver["interrupt"] = async (pane) => {
    const p = procs.get(pane);
    if (!p || p.exited) return false;
    if (!p.busy) return true;
    const id = randomUUID();
    const confirmed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { p.controls.delete(id); resolve(false); }, 5_000);
      p.controls.set(id, (ok) => { clearTimeout(timer); resolve(ok); });
    });
    try { p.child.stdin?.write(interruptLine(id)); } catch { return false; }
    const ok = await confirmed;
    // 确认之后这一轮还会落一条 result (实测 ~50ms): 等它, 调用方紧接着的注入才不会撞上「忙」。
    if (ok && p.busy) await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      p.turnWaiters.push(() => { clearTimeout(timer); resolve(); });
    });
    return ok;
  };

  // runTmux 的替身只认会话层真会对 pane 做的几件事; 其余一律「不适用」, 调用方按失败处理。
  const tmux: HeadlessDriver["tmux"] = async (args) => {
    const pane = args[args.indexOf("-t") + 1] ?? "";
    const p = procs.get(pane);
    const alive = !!p && !p.exited;
    switch (args[0]) {
      case "kill-pane":
        await stop(pane, "kill-pane");
        return okOut();
      case "send-keys": {
        if (!alive) return fail(`can't find pane: ${pane}`);
        const keys = args.slice(args.indexOf("-t") + 2);
        if (keys.length === 1 && (keys[0] === "Escape" || keys[0] === "C-c")) return (await interrupt(pane)) ? okOut() : fail("headless interrupt unconfirmed");
        return fail("headless pane: send-keys not applicable");
      }
      case "display-message": {
        if (!alive) return fail(`can't find pane: ${pane}`);
        // 只回答探活要的两个格式; 窗口名 / pid 之类答空 —— 不给 restore 的「按窗口名+pid 认回」留可匹配的线索。
        const fmt = args[args.length - 1] ?? "";
        return okOut(fmt.replace(/#\{pane_id\}/g, pane).replace(/#\{pane_current_command\}/g, "claude").replace(/#\{[^}]*\}/g, ""));
      }
      default:
        return fail(`headless pane: tmux ${args[0] ?? ""} not applicable`);
    }
  };

  const reapIdle: HeadlessDriver["reapIdle"] = async () => {
    const idleMs = knobs().idleMin * 60_000;
    if (idleMs <= 0) return 0;
    const due = [...procs.values()].filter((p) => !p.busy && !p.exited && !p.stopping && now() - p.lastActive >= idleMs);
    for (const p of due) await stop(p.pane, "idle");
    return due.length;
  };

  return {
    start,
    owns: (pane) => isHeadlessPane(pane) && procs.has(pane),
    alive: (pane) => { const p = procs.get(pane); return !!p && !p.exited; },
    busy: (pane) => (isHeadlessPane(pane) ? procs.get(pane)?.busy ?? false : undefined),
    info: (pane) => { const p = procs.get(pane); return p && view(p); },
    send,
    interrupt,
    stop,
    pin: (target, kind, why) => { pins.set(target, { kind, why }); },
    takePin: (target) => {
      const pin = pins.get(target);
      if (pin?.kind === "takeover") pins.delete(target);
      return pin?.why;
    },
    unpin: (target) => { pins.delete(target); crashes.delete(target); },
    paneOfTarget: (target) => [...procs.values()].find((p) => p.target === target && !p.exited)?.pane,
    list: () => [...procs.values()].map(view),
    reapIdle,
    tmux,
    shutdown: async () => { await Promise.all([...procs.keys()].map((pane) => stop(pane, "daemon shutdown"))); },
  };
};

// ── 进程内唯一的驱动 ─────────────────────────────────────────────────
// runTmux / inject 是模块级函数, 被几十处直接调用; 驱动由 mirror-bridge 起来时装上, 它们按需取。
let installed: HeadlessDriver | undefined;
export const installHeadlessDriver = (d: HeadlessDriver | undefined): void => { installed = d; };
export const headlessDriver = (): HeadlessDriver | undefined => installed;
