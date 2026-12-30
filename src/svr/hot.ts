// svr 热更新: 常驻进程 (index.ts) 里重新载入请求处理模块 (app.ts) 及其依赖, 不重启进程。
//
// 做法: Node 的 ESM 模块表按 URL 缓存 —— 每次重载给入口加一个代号 query (?corps-svr-reload=N),
// 再用 module.registerHooks 的 resolve 钩子把同一代号传给入口自己 import 的项目内模块,
// 于是整张依赖图都是新实例; 进程级单例 (logger / store / 快照表) 由 supervisor 持有, 不受影响。
// 只在 Node >=22.15 (有 registerHooks) 上启用; 旧版退化为只读启动时版本, 照常服务。
// 监听 dist/svr 与 dist/shared (或 tsx 跑时的 src/svr 与 src/shared): tsc 写完 dist 就自动换,
// 正在写一半导致的 import 失败只 warning 并保留上一版, 下一次文件变化再试。
import * as nodeModule from "node:module";
import { existsSync, readdirSync, realpathSync, statSync, watch, type Dirent, type FSWatcher } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Logger } from "pino";

const QUERY = "corps-svr-reload";

interface ResolveContext { parentURL?: string }
interface ResolveResult { url: string; format?: string; shortCircuit?: boolean; [k: string]: unknown }

let hooksInstalled = false;

/** 给「父模块带代号」的 import 传播同一个代号; 只限项目根目录下的文件, node_modules 保持单例。 */
const installResolveHook = (rootDir: string): void => {
  if (hooksInstalled) return;
  const register = (nodeModule as unknown as { registerHooks?: (h: unknown) => void }).registerHooks;
  if (typeof register !== "function") return;
  let rootHref: string;
  try { rootHref = pathToFileURL(realpathSync(rootDir)).href; }
  catch { rootHref = pathToFileURL(rootDir).href; }
  const rootUrl = rootHref.endsWith("/") ? rootHref : rootHref + "/";
  register({
    resolve(specifier: string, context: ResolveContext, nextResolve: (s: string, c: ResolveContext) => ResolveResult): ResolveResult {
      const resolved = nextResolve(specifier, context);
      const parentURL = context?.parentURL;
      if (!parentURL || !parentURL.includes(QUERY + "=")) return resolved;
      let parent: URL;
      try { parent = new URL(parentURL); } catch { return resolved; }
      const gen = parent.searchParams.get(QUERY);
      if (!gen) return resolved;
      let target: URL;
      try { target = new URL(resolved.url); } catch { return resolved; }
      if (target.protocol !== "file:" || target.searchParams.has(QUERY)) return resolved;
      let path: string;
      try { path = realpathSync(fileURLToPath(target)); } catch { return resolved; }
      if (path.includes("/node_modules/")) return resolved;
      if (!pathToFileURL(path).href.startsWith(rootUrl)) return resolved;
      target.searchParams.set(QUERY, gen);
      return { ...resolved, url: target.href, shortCircuit: true };
    },
  });
  hooksInstalled = true;
};

export interface HotModuleOptions<T> {
  /** 入口模块的绝对路径 (app.js / app.ts)。每次重载以新代号 import 它。 */
  entryPath: string;
  /** 项目根目录 (dist/ 或 src/): 只有它下面的模块跟着换代号 (不含 node_modules)。 */
  rootDir: string;
  /** 需要监听的目录 (递归); 里面任何 .js/.mjs/.cjs/.ts 变化都触发重载。 */
  watchDirs: readonly string[];
  log: Logger;
  /** 把新载入的模块命名空间变成可用值 (通常调用 createApp)。抛错 = 保留上一版。 */
  build: (mod: Record<string, unknown>) => Promise<T> | T;
  debounceMs?: number;
  pollMs?: number;
}
export interface HotModule<T> {
  value: () => T;
  /** 立即重载一次 (不等 watch); 测试与手动触发用。 */
  reload: () => Promise<boolean>;
  stop: () => void;
}

const CODE_EXT = /\.(?:[cm]?js|ts)$/;

export const openHotModule = async <T>(opts: HotModuleOptions<T>): Promise<HotModule<T>> => {
  installResolveHook(opts.rootDir);
  let generation = 0;
  let current: T | undefined;
  let loadedSig = "";
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<boolean> | undefined;

  const entryUrl = (() => {
    try { return pathToFileURL(realpathSync(opts.entryPath)).href; }
    catch { return pathToFileURL(opts.entryPath).href; }
  })();

  const loadOnce = async (): Promise<boolean> => {
    const gen = ++generation;
    try {
      const mod = (await import(entryUrl + "?" + QUERY + "=" + gen)) as Record<string, unknown>;
      const next = await opts.build(mod);
      if (stopped) return false;
      current = next;
      return true;
    } catch (e) {
      opts.log.warn({ err: (e as Error).message, gen }, "svr hot reload failed; keeping previous version");
      return false;
    }
  };

  const scanSig = (): string => {
    const parts: string[] = [];
    const walk = (dir: string): void => {
      const entries: Dirent[] = (() => {
        try { return readdirSync(dir, { withFileTypes: true }); } catch { return [] as Dirent[]; }
      })();
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const p = join(dir, ent.name);
        if (ent.isDirectory()) { walk(p); continue; }
        if (!CODE_EXT.test(ent.name)) continue;
        try {
          const st = statSync(p);
          parts.push(relative(opts.rootDir, p) + ":" + st.mtimeMs + ":" + st.size);
        } catch { /* 文件在跑路中: 下次再扫 */ }
      }
    };
    for (const d of opts.watchDirs) walk(d);
    return parts.join("|");
  };

  const reloadIfChanged = async (): Promise<boolean> => {
    if (stopped) return false;
    const sig = scanSig();
    if (sig === loadedSig) return false;
    if (inFlight) return inFlight;
    // 先记住这次尝试的签名: 失败 (比如 tsc 正在写一半) 不紧循环重试, 等下一次文件变化。
    loadedSig = sig;
    inFlight = (async () => {
      const ok = await loadOnce();
      if (ok) opts.log.info({ generation }, "svr hot reloaded");
      return ok;
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  };

  const initialSig = scanSig();
  const initialOk = await loadOnce();
  if (!initialOk || current === undefined) throw new Error("failed to load svr app module: " + opts.entryPath);
  loadedSig = initialSig;

  const onWatchEvent = (): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void reloadIfChanged(); }, opts.debounceMs ?? 200);
    timer.unref?.();
  };
  const watchers: FSWatcher[] = [];
  for (const dir of opts.watchDirs) {
    if (!existsSync(dir)) continue;
    try {
      const w = watch(dir, { recursive: true, persistent: false }, onWatchEvent);
      w.on("error", () => { try { w.close(); } catch { /* ignore */ } });
      watchers.push(w);
    } catch (e) {
      opts.log.warn({ dir, err: (e as Error).message }, "svr hot reload watch failed; polling only");
    }
  }
  // fs.watch 在某些挂载点不报事件: 轮询兜底 (只扫 mtime/size, 没变不重载)。
  const poll = setInterval(() => { void reloadIfChanged(); }, opts.pollMs ?? 1000);
  poll.unref();

  return {
    value: () => current as T,
    reload: async () => {
      const ok = await loadOnce();
      if (ok) loadedSig = scanSig();
      return ok;
    },
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      clearInterval(poll);
      for (const w of watchers) { try { w.close(); } catch { /* ignore */ } }
    },
  };
};
