// svr 热更新: 常驻进程 (index.ts) 里重新载入请求处理模块 (app.ts) 及其依赖, 不重启进程。
//
// 做法: Node 的 ESM 模块表按 URL 缓存 —— 入口带一个内容键 query (?corps-svr-reload=<键>),
// module.registerHooks 的 resolve 钩子给它 import 的项目内模块也各挂上**它自己的**内容键。
// 内容键 = 自身内容 + 各静态依赖的键: 自己或任一传递依赖变了才换新 URL (= 新实例), 没变的沿用旧实例。
// 为什么不用递增代号: ESM 模块一旦载入永不回收 (Node 没有卸载), 每代整图新实例 = 每次重载常驻
// 整张图 (≈80 个模块, 实测每代 +5.5MB heap / +13MB RSS, 22h 涨到 983MB); 而 tsc 每次 build 都重写
// 全部 dist, 按 mtime 判变 = 只改 daemon 的 build 也整图重载。按内容寻址后, 内容没变不重载,
// 变了只有变动模块及其上游换新实例。
// 进程级单例 (logger / store / 快照表) 由 supervisor 持有, 不受影响。
// 只在 Node >=22.15 (有 registerHooks) 上启用; 旧版退化为只读启动时版本, 照常服务。
// 监听 dist/svr 与 dist/shared (或 tsx 跑时的 src/svr 与 src/shared): mtime/size 签名变了才去算内容键,
// 正在写一半导致的 import 失败只 warning 并保留上一版, 下一次文件变化再试 (半截文件的内容键与写完的不同)。
import * as nodeModule from "node:module";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, watch, type Dirent, type FSWatcher } from "node:fs";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Logger } from "pino";

const QUERY = "corps-svr-reload";

interface ResolveContext { parentURL?: string }
interface ResolveResult { url: string; format?: string; shortCircuit?: boolean; [k: string]: unknown }

let hooksInstalled = false;
/** 当前这次载入的内容键表 (真实路径 → 键); 钩子查不到 (运行时动态 import 的) 就现算一个补进来。 */
let activeKeys = new Map<string, string>();
let activeRoot = "";

const hash = (s: string): string => createHash("sha1").update(s).digest("hex").slice(0, 16);

const readOr = (path: string): string => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

/** 源码里的相对静态 import / export-from / 裸 import / 字面量动态 import 的说明符 (tsc 产物与 TS 源码都认; type-only 的多算无害)。 */
const IMPORT_RE = /\bimport\s*\(\s*["'](\.[^"']*)["']\s*\)|(?:^|[\n;])\s*(?:import|export)\b[^;"']*?\bfrom\s*["'](\.[^"']*)["']|(?:^|[\n;])\s*import\s*["'](\.[^"']*)["']/g;
export const localSpecifiers = (src: string): string[] =>
  [...src.matchAll(IMPORT_RE)].map((m) => (m[1] ?? m[2] ?? m[3])!.split("?")[0]!);

/** 说明符落到哪个文件 (tsx 跑源码时 `./x.js` 实为 x.ts); 不在 rootDir 下 / 在 node_modules / 找不到 = undefined。 */
const localFile = (from: string, spec: string, rootDir: string): string | undefined => {
  const p = resolvePath(dirname(from), spec);
  const hit = [p, p.replace(/\.js$/, ".ts"), p.replace(/\.mjs$/, ".mts")].find((c) => existsSync(c));
  if (!hit) return undefined;
  const real = (() => { try { return realpathSync(hit); } catch { return hit; } })();
  return real.startsWith(rootDir + "/") && !real.includes("/node_modules/") ? real : undefined;
};

/** 从 entry 沿静态 import 走一遍, 给每个项目内模块算内容键 (自身内容 + 依赖的键; 环上的回边只取对方内容)。
 *  自己或任一传递依赖的内容变了, 键就变; 全没变, 键就与上次相同。 */
export const contentKeys = (entry: string, rootDir: string, read: (path: string) => string = readOr, into = new Map<string, string>()): Map<string, string> => {
  const onStack = new Set<string>();
  const visit = (path: string): string => {
    const done = into.get(path);
    if (done) return done;
    const src = read(path);
    const self = hash(src);
    if (onStack.has(path)) return self;
    onStack.add(path);
    const deps = localSpecifiers(src).flatMap((spec) => {
      const f = localFile(path, spec, rootDir);
      return f ? [visit(f)] : [];
    });
    onStack.delete(path);
    const key = hash(self + ":" + deps.join(","));
    into.set(path, key);
    return key;
  };
  visit(entry);
  return into;
};

const realRoot = (rootDir: string): string => {
  try { return realpathSync(rootDir); } catch { return rootDir; }
};

/** 给「父模块带内容键」的 import 挂上目标自己的内容键; 只限项目根目录下的文件, node_modules 保持单例。 */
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
      if (!parent.searchParams.get(QUERY)) return resolved;
      let target: URL;
      try { target = new URL(resolved.url); } catch { return resolved; }
      if (target.protocol !== "file:" || target.searchParams.has(QUERY)) return resolved;
      let path: string;
      try { path = realpathSync(fileURLToPath(target)); } catch { return resolved; }
      if (path.includes("/node_modules/")) return resolved;
      if (!pathToFileURL(path).href.startsWith(rootUrl)) return resolved;
      const key = activeKeys.get(path) ?? contentKeys(path, activeRoot, readOr, activeKeys).get(path)!;
      target.searchParams.set(QUERY, key);
      return { ...resolved, url: target.href, shortCircuit: true };
    },
  });
  hooksInstalled = true;
};

export interface HotModuleOptions<T> {
  /** 入口模块的绝对路径 (app.js / app.ts)。每次重载以它的内容键 import 它。 */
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
  /** 立即重载一次 (不等 watch; 内容没变时沿用已载入的模块, 只重跑 build); 测试与手动触发用。 */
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

  const rootDir = realRoot(opts.rootDir);
  const entryFile = (() => {
    try { return realpathSync(opts.entryPath); } catch { return opts.entryPath; }
  })();
  const entryUrl = pathToFileURL(entryFile).href;
  let loadedKeys = new Map<string, string>();

  /** 按当前内容键载入入口; 键没变的模块 Node 直接给缓存里的旧实例。 */
  const loadOnce = async (keys: Map<string, string>): Promise<boolean> => {
    const gen = ++generation;
    activeRoot = rootDir;
    activeKeys = keys;
    try {
      const mod = (await import(entryUrl + "?" + QUERY + "=" + keys.get(entryFile)!)) as Record<string, unknown>;
      const next = await opts.build(mod);
      if (stopped) return false;
      current = next;
      loadedKeys = keys;
      return true;
    } catch (e) {
      opts.log.warn({ err: (e as Error).message, gen }, "svr hot reload failed; keeping previous version");
      return false;
    }
  };
  const keysNow = (): Map<string, string> => contentKeys(entryFile, rootDir);
  /** 这组键里有几个模块会是新实例 (键与已载入的不同)。 */
  const freshCount = (keys: Map<string, string>): number => [...keys].filter(([p, k]) => loadedKeys.get(p) !== k).length;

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
    const keys = keysNow();
    // 只动了 mtime (tsc 重写了没变的产物) = 入口键不变: 不重载, 也不重跑 build (保住各路由的热缓存)。
    if (keys.get(entryFile) === loadedKeys.get(entryFile)) return false;
    const fresh = freshCount(keys);
    inFlight = (async () => {
      const ok = await loadOnce(keys);
      if (ok) opts.log.info({ generation, fresh, modules: keys.size }, "svr hot reloaded");
      return ok;
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  };

  const initialSig = scanSig();
  const initialOk = await loadOnce(keysNow());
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
      const ok = await loadOnce(keysNow());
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
