#!/usr/bin/env node
// 本机重任务闸门: 全机同一时刻只许 1 个重任务 —— playwright / chromium (shot.mjs、tests/*.dom.mjs …)、tsc (npm run build / typecheck)、
// 成员自己写的大 python 脚本 (走 `run` 包装入口)。共用同一把锁: 本机 2 核 3.7GB, 并发两个 chromium 或 tsc + 截图就把负载顶到 10、被 earlyoom 点名。
// 锁文件名仍叫 browser.lock (不改名: 升级前还在跑的老 shot.mjs 持有者与新任务照样互斥)。
//
//   import { acquireBrowserGate } from "./browser-gate.mjs";
//   const gate = await acquireBrowserGate({ tag: "my-script" });   // 排队拿锁, 超过等待上限抛 BROWSER_GATE_TIMEOUT
//   const browser = await chromium.launch(...);
//   gate.guard(browser);                                            // 任何方式退出都杀掉它; 'exit' / 信号 / 异常退出时放锁
//   …
//   await browser.close(); gate.release();                          // 正常收尾 (可选: 不写也会在进程退出时放)
//
//   node scripts/browser-gate.mjs run [--tag 名] -- <cmd…>            # 通用包装: 取锁 → 执行 → 无论怎么退出都放锁 (退出码 = 子命令的; 等锁超时 = 75)
//   node scripts/browser-gate.mjs reap [--dry-run] [--min-age-min N]   # 回收残留 chromium
//   node scripts/browser-gate.mjs status                               # 谁持锁
//
// 锁文件 <state>/browser.lock = {pid, ts, tag}; 持有者每 HEARTBEAT_MS 刷新 ts。陈旧 = 持有者进程已死, 或 ts 超过 ttl (默认 10 分钟, 持有者卡死)。
// 重入: `run` 给子进程设 CORPS_HEAVY_GATE_HELD=<持锁 pid>; 子进程里再 acquire (如 `run -- npm run build`, 而 build 脚本自己也过闸门) 看到锁确实是该 pid 持有 → 直接放行, 不自锁。
// 嵌套规则: 持锁期间不要再去等「另一个」闸门任务 (同一把锁, 同进程树外的嵌套会死等到超时); 先 build 完 (放锁) 再截图。
// 纯函数 (isStale / parsePs / planReap …) 与薄 IO (acquire / reap) 分开, 断言见 tests/browser-gate.test.ts。
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import * as os from "node:os";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULTS = Object.freeze({
  ttlMs: 10 * 60_000,        // 持有者 ts 多久没刷新算陈旧
  waitMs: 15 * 60_000,       // 排队等待上限
  pollMs: 1_000,
  reapMinAgeMs: 10 * 60_000, // 残留进程至少活过这么久才回收
});
export const HEARTBEAT_MS = 30_000;
export const HELD_ENV = "CORPS_HEAVY_GATE_HELD";
export const TIMEOUT_EXIT = 75; // EX_TEMPFAIL: 等锁超时, 命令根本没跑

const envMs = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n * 1000 : fallback;
};

// ── 纯函数 ──────────────────────────────────────────────────────────────────────────

/** 锁是否陈旧: 内容坏 / 持有者已死 / 心跳超过 ttl。 */
export const isStale = (lock, { now, ttlMs, alive }) =>
  !lock || !Number.isInteger(lock.pid) || !Number.isFinite(lock.ts) || !alive(lock.pid) || now - lock.ts > ttlMs;

export const parseLock = (text) => {
  try { const l = JSON.parse(text); return l && typeof l === "object" ? l : undefined; } catch { return undefined; }
};

/** ps etime ([[dd-]hh:]mm:ss) → 毫秒; 认不出 → undefined。 */
export const parseEtime = (s) => {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return undefined;
  const [d, h, mi, se] = [m[1], m[2], m[3], m[4]].map((x) => Number(x ?? 0));
  return (((d * 24 + h) * 60 + mi) * 60 + se) * 1000;
};

/** `ps -eo pid=,ppid=,etime=,args=` 的输出 → [{pid, ppid, ageMs, cmd}]。 */
export const parsePs = (text) =>
  text.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    const ageMs = m ? parseEtime(m[3]) : undefined;
    return m && ageMs !== undefined ? [{ pid: Number(m[1]), ppid: Number(m[2]), ageMs, cmd: m[4] }] : [];
  });

/** playwright 的 chromium (headless shell / 它的 profile 目录 / ms-playwright 安装目录)。 */
export const isPlaywrightChrome = (cmd) => /chrome-headless-shell|\/ms-playwright\/|playwright_chromiumdev_profile/.test(cmd);

/**
 * 该回收的残留 pid: playwright chromium 且存活 ≥ minAgeMs 且「孤儿」(ppid 为 1, 或父进程已不在表里) 的根, 连同它们的全部后代。
 * keep = 不可动的 pid (活着的持锁者 / 调用方自己): 其整棵子树一律豁免, 即使它们看上去符合条件。
 */
export const planReap = (procs, { minAgeMs, keep = [] }) => {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const childrenOf = (pid) => procs.filter((p) => p.ppid === pid);
  const subtree = (pid) => [pid, ...childrenOf(pid).flatMap((c) => subtree(c.pid))];
  const protectedPids = new Set(keep.flatMap(subtree));
  const orphan = (p) => p.ppid <= 1 || !byPid.has(p.ppid);
  const roots = procs.filter((p) => isPlaywrightChrome(p.cmd) && orphan(p) && p.ageMs >= minAgeMs);
  // 孤儿主进程的 gpu / renderer 子进程 (parent 还活着, 所以自己不算孤儿) 跟着根一起走
  return [...new Set(roots.flatMap((r) => subtree(r.pid)))].filter((pid) => !protectedPids.has(pid));
};

// ── 薄 IO ───────────────────────────────────────────────────────────────────────────

const aliveDefault = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };
const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

/** 状态目录规则同 shared/home.ts ($CORPS_HOME → $WEZARD_HOME → ~/.corps, 没迁的老机器回落 ~/.wezard); 锁放 <home>/state。 */
export const defaultLockDir = () => {
  if (process.env.CORPS_BROWSER_LOCK_DIR) return resolve(process.env.CORPS_BROWSER_LOCK_DIR);
  const envHome = [process.env.CORPS_HOME, process.env.WEZARD_HOME].find(Boolean);
  const home = envHome
    ? resolve(envHome.replace(/^~(?=\/|$)/, homedir()))
    : ([".corps", ".wezard"].map((d) => join(homedir(), d)).find(existsSync) ?? join(homedir(), ".corps"));
  return join(home, "state");
};

export const readProcTable = () => {
  try { return parsePs(execFileSync("ps", ["-eo", "pid=,ppid=,etime=,args="], { encoding: "utf8", maxBuffer: 16 << 20 })); } catch { return []; }
};

/** 杀掉残留 chromium; keep 默认含本进程。返回被杀 (dry-run: 将被杀) 的 pid。 */
export const reapOrphans = ({ procs = readProcTable(), minAgeMs = DEFAULTS.reapMinAgeMs, keep = [], dryRun = false, kill = (pid) => process.kill(pid, "SIGKILL") } = {}) => {
  const pids = planReap(procs, { minAgeMs, keep: [process.pid, ...keep] });
  if (!dryRun) pids.forEach((pid) => { try { kill(pid); } catch { /* 已退 */ } });
  return pids;
};

const readLock = (file) => { try { return parseLock(readFileSync(file, "utf8")); } catch { return undefined; } };

/** O_EXCL 建锁文件并写入内容; 已存在 → false。 */
const tryCreate = (file, content) => {
  try {
    const fd = openSync(file, "wx");
    try { writeFileSync(fd, content); } finally { closeSync(fd); }
    return true;
  } catch (e) {
    if (e?.code === "EEXIST") return false;
    throw e;
  }
};

/**
 * 排队拿全机唯一的浏览器锁。陈旧锁直接抢; 活着的持有者 → 每 pollMs 重试, 超过 waitMs 抛 BROWSER_GATE_TIMEOUT。
 * 注入口 (now / sleep / alive / reap) 只为测试; 取到锁后顺手回收一次残留 chromium。
 */
export const acquireBrowserGate = async ({
  tag = "", dir = defaultLockDir(),
  ttlMs = envMs("CORPS_BROWSER_LOCK_TTL_SEC", DEFAULTS.ttlMs),
  waitMs = envMs("CORPS_BROWSER_LOCK_WAIT_SEC", DEFAULTS.waitMs),
  pollMs = DEFAULTS.pollMs, now = Date.now, sleep = sleepDefault, alive = aliveDefault,
  reap = () => reapOrphans(), heartbeatMs = HEARTBEAT_MS, log = (m) => console.error(m),
} = {}) => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "browser.lock");
  // 重入: 祖先 `run` 已持锁 (锁文件里确是它, 且它活着) → 本层不再取, 只在退出时清自己登记的浏览器
  const heldBy = Number(process.env[HELD_ENV]);
  if (Number.isInteger(heldBy) && heldBy > 0 && alive(heldBy) && readLock(file)?.pid === heldBy) {
    const cleanups = [];
    const release = () => { cleanups.splice(0).forEach((fn) => { try { fn(); } catch { /* 已退 */ } }); process.off("exit", release); };
    process.on("exit", release);
    return {
      file, release, reentrant: true,
      onCleanup: (fn) => { cleanups.push(fn); },
      guard: (browser) => { cleanups.push(() => browser.process?.()?.kill("SIGKILL")); return browser; },
    };
  }
  const mine = () => JSON.stringify({ pid: process.pid, ts: now(), tag });
  const deadline = now() + waitMs;
  let announced = false;
  for (;;) {
    if (tryCreate(file, mine())) break;
    const seen = readLock(file);
    if (isStale(seen, { now: now(), ttlMs, alive })) {
      // 只删「刚才判陈旧的那一份」: 重读一次仍是同一内容才 unlink, 缩小与另一个抢占者的竞态窗口
      const again = readLock(file);
      if (JSON.stringify(again) === JSON.stringify(seen)) { try { unlinkSync(file); } catch { /* 已被清 */ } }
      continue;
    }
    if (now() >= deadline) {
      const err = new Error(`等浏览器锁超时 (${Math.round(waitMs / 1000)}s): 被 pid ${seen.pid}${seen.tag ? ` (${seen.tag})` : ""} 占着`);
      err.code = "BROWSER_GATE_TIMEOUT";
      throw err;
    }
    if (!announced) { announced = true; log(`browser-gate: 排队中, 被 pid ${seen.pid}${seen.tag ? ` (${seen.tag})` : ""} 占着 (全机同时只许 1 个浏览器任务)`); }
    await sleep(pollMs);
  }

  const cleanups = [];
  let released = false;
  const ownsLock = () => readLock(file)?.pid === process.pid;
  const beat = setInterval(() => { if (ownsLock()) { try { writeFileSync(file, mine()); } catch { /* 下一拍再试 */ } } }, heartbeatMs);
  beat.unref?.();
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(beat);
    cleanups.splice(0).forEach((fn) => { try { fn(); } catch { /* 已退 */ } });
    if (ownsLock()) { try { unlinkSync(file); } catch { /* 已无 */ } }
    process.off("exit", release);
    signals.forEach(([sig, h]) => process.off(sig, h));
  };
  // 信号: 先收浏览器与锁再按惯例退出码退; 'exit' 兜底 (含未捕获异常 / process.exit)
  const signals = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]].map(([sig, code]) => {
    const h = () => { release(); process.exit(code); };
    process.on(sig, h);
    return [sig, h];
  });
  process.on("exit", release);

  try { reap(); } catch { /* 回收是顺手, 失败不挡拿锁 */ }
  return {
    file, release,
    onCleanup: (fn) => { cleanups.push(fn); },
    /** 登记一个 playwright browser: 退出路径上同步 SIGKILL 它的进程 (正常路径照旧 browser.close())。 */
    guard: (browser) => { cleanups.push(() => browser.process?.()?.kill("SIGKILL")); return browser; },
  };
};

/**
 * 通用包装: 排队取锁 → 在新进程组里跑 cmd → 无论怎么退出都放锁并杀掉整组子进程。返回退出码 (被信号杀 = 128+n; 等锁超时 = TIMEOUT_EXIT)。
 * 注入口 (spawnFn / acquire) 只为测试。
 */
export const runGated = async (argv, { tag = "", acquire = acquireBrowserGate, spawnFn = spawn, log = (m) => console.error(m), ...gateOpts } = {}) => {
  const [cmd, ...args] = argv;
  if (!cmd) { log("用法: node scripts/browser-gate.mjs run [--tag 名] -- <cmd…>"); return 2; }
  let gate;
  try { gate = await acquire({ tag: tag || cmd.split("/").pop(), log, ...gateOpts }); } catch (e) {
    if (e?.code === "BROWSER_GATE_TIMEOUT") { log(`browser-gate: ${e.message}; 未执行: ${argv.join(" ")}`); return TIMEOUT_EXIT; }
    throw e;
  }
  try {
    return await new Promise((done) => {
      // detached = 自成进程组, 取消时 kill(-pid) 能带走 npm → sh → tsc 整条链; 子进程环境带 HELD_ENV 让其内部再过闸门时重入放行
      const child = spawnFn(cmd, args, { stdio: "inherit", detached: true, env: { ...process.env, [HELD_ENV]: String(process.pid) } });
      let exited = false; // 子进程已退就别再 kill(-pid): pid 可能已被复用
      gate.onCleanup(() => { if (exited) return; try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* 已退 */ } } });
      child.on("error", (e) => { exited = true; log(`browser-gate: 启动失败 ${cmd}: ${e.message}`); done(127); });
      child.on("exit", (code, sig) => { exited = true; done(code ?? (sig ? 128 + (os.constants.signals[sig] ?? 0) : 1)); });
    });
  } finally { gate.release(); }
};

// ── CLI ─────────────────────────────────────────────────────────────────────────────
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (n) => rest.includes(n);
  const val = (n) => rest[rest.indexOf(n) + 1];
  if (cmd === "run") {
    const dd = rest.indexOf("--");
    const head = dd < 0 ? rest : rest.slice(0, dd);
    const ti = head.indexOf("--tag");
    const code = await runGated(dd < 0 ? [] : rest.slice(dd + 1), { tag: ti >= 0 ? head[ti + 1] : "" });
    process.exit(code);
  } else if (cmd === "reap") {
    const min = Number(val("--min-age-min"));
    const pids = reapOrphans({ dryRun: flag("--dry-run"), ...(Number.isFinite(min) && min >= 0 && flag("--min-age-min") ? { minAgeMs: min * 60_000 } : {}) });
    console.log(`${flag("--dry-run") ? "将回收" : "已回收"} ${pids.length} 个残留 chromium 进程${pids.length ? `: ${pids.join(" ")}` : ""}`);
  } else if (cmd === "status") {
    const lock = readLock(join(defaultLockDir(), "browser.lock"));
    const stale = isStale(lock, { now: Date.now(), ttlMs: envMs("CORPS_BROWSER_LOCK_TTL_SEC", DEFAULTS.ttlMs), alive: aliveDefault });
    console.log(lock ? `${stale ? "陈旧锁" : "持有中"}: pid ${lock.pid} tag=${lock.tag ?? ""} ${Math.round((Date.now() - lock.ts) / 1000)}s 前心跳` : "空闲");
  } else {
    console.error(`用法: node ${fileURLToPath(import.meta.url)} run [--tag 名] -- <cmd…> | reap [--dry-run] [--min-age-min N] | status`);
    process.exit(2);
  }
}
