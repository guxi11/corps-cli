#!/usr/bin/env node
// corps svr — 独立的 detail 中转服务。部署到 chat + cli 都可达的网络机器上,
// cli/daemon 端把 tool/approval 详情 POST 过来, chat 用户点卡片链接直连本机浏览。
//
// 只有三条业务路由:
//   • POST /d           bearer 鉴权, body = DetailRecord JSON → 存入 store
//   • POST /w           bearer 鉴权, body = 一台 daemon 的注册表快照 (WorldFacts)
//   • GET  /detail?id=  从 store 取, 用 shared/detail-render 渲染 HTML
// 加上 GET /healthz 便于反代/监控探活。
//
// 为什么要 POST /w: turn 记录里只有"谁跑了一轮", 身份 / 家谱 / plans / 日程全在
// daemon 那侧的注册表里。没有它, 远端浏览的关系图退化成「名册缺席」, 日程栏更是
// 永远空的 —— 而那恰恰是最该被远程看一眼的东西。快照按**来源机器**分开存: 一个
// svr 可能同时接着几台 daemon, 覆盖式写会让先推的那台凭空消失; 读的时候合并,
// 过了 FACTS_TTL_MS 没再推的来源自动淡出 (那台机器下线了)。
//
// 存储直接复用 daemon 的 createDetailStore (append-only JSONL + LRU + 24h TTL)。
// 信任模型: token 相同 = 可写; 读端不签名 (拿到 id 即可读)。id 是 uuid, 不可枚举。
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { expandHome } from "../shared/paths.js";
import { loadOrCreateSvrToken } from "../shared/svr-token.js";
import { createDetailStore } from "../shared/detail-store.js";
import { resolvePublicHost } from "../shared/lan-ip.js";
import { loadFacts } from "./facts-store.js";
import { loadConfig } from "../shared/config.js";
import { roomsDirOf } from "../shared/room.js";
import { statsDirOf } from "../shared/stats-store.js";
import { DEFAULT_PORT_SPAN, EXIT_CONFIG, listenWithFallback, portsFileOf, writePorts } from "../shared/ports.js";
import { envOf, homeRef } from "../shared/home.js";
import { clientSocketPath, socketFromEnv } from "../shared/daemon-addr.js";
import { FACTS_TTL_MS, type SvrArgs, type SvrState } from "./runtime.js";
import { openHotModule } from "./hot.js";
import type { SvrHandler } from "./app.js";

export type { SvrArgs as Args } from "./runtime.js";

// Defaults: config.svr.* > 硬编码兜底。CLI 参数在 parseArgs 里再覆盖上去。
// Config 加载失败 (缺 bot.botId 之类) 不该阻塞 svr 启动 —— svr 与 daemon 解耦。
const buildDefaults = (): SvrArgs => {
  const fallback: SvrArgs = {
    host: "0.0.0.0",
    port: 17891,
    portSpan: DEFAULT_PORT_SPAN,
    stateDir: homeRef("svr"),
    roomsDir: homeRef("state", "rooms"),
    statsDir: homeRef("state", "stats"),
    daemonSock: socketFromEnv(),
    tokenFile: homeRef("svr-token"),
    logLevel: "info",
  };
  try {
    const { config } = loadConfig();
    const s = config.svr;
    return {
      host: s.host || fallback.host,
      port: s.port || fallback.port,
      portSpan: s.portSpan ?? fallback.portSpan,
      stateDir: s.stateDir || fallback.stateDir,
      // 账本目录跟着同一份配置里 daemon 的 stateDir 走 (以前写死 ~/.corps/state/rooms, daemon 换了 stateDir 就读空)。
      roomsDir: envOf("CORPS_ROOMS_DIR") || s.roomsDir || roomsDirOf(config.daemon.stateDir),
      statsDir: envOf("CORPS_STATS_DIR") || s.statsDir || statsDirOf(config.daemon.stateDir),
      daemonSock: clientSocketPath(config),
      tokenFile: s.tokenFile || fallback.tokenFile,
      token: s.token || undefined,
      logLevel: (s.logLevel as SvrArgs["logLevel"]) || fallback.logLevel,
    };
  } catch {
    return fallback;
  }
};

const parseArgs = (argv: readonly string[]): SvrArgs => {
  const a: SvrArgs = buildDefaults();
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    switch (k) {
      case "--host": a.host = v!; i++; break;
      case "--port": a.port = Number(v!); i++; break;
      case "--port-span": a.portSpan = Number(v!); i++; break;
      case "--state": a.stateDir = v!; i++; break;
      case "--rooms": a.roomsDir = v!; i++; break;
      case "--stats": a.statsDir = v!; i++; break;
      case "--daemon-sock": a.daemonSock = v!; i++; break;
      case "--token": a.token = v!; i++; break;
      case "--token-file": a.tokenFile = v!; i++; break;
      case "--log-level": a.logLevel = v!; i++; break;
      case "--help": case "-h":
        printHelp();
        process.exit(0);
    }
  }
  return a;
};

const printHelp = (): void => {
  // eslint-disable-next-line no-console
  console.log(`corps svr — standalone detail relay

Defaults come from ~/.corps/config.jsonc (svr.*) when present; CLI overrides.

  --host <ip>        bind address (default 0.0.0.0)
  --port <n>         listen port  (default 17891)
  --port-span <n>    port taken → try +1 … +n (default ${DEFAULT_PORT_SPAN}); all taken → exit ${EXIT_CONFIG}
  --state <dir>      state dir    (default ~/.corps/svr)
  --rooms <dir>      daemon 的 room 账本 (只读, default <daemon.stateDir>/rooms)
  --daemon-sock <p>  同机 daemon 的控制 socket (chat 的 web 写入口转给它; default <daemon.stateDir>/run/daemon.sock)
  --token <t>        bearer token (default: generate + persist to --token-file)
  --token-file <p>   token persist path (default ~/.corps/svr-token)
  --log-level <lvl>  pino level   (default info)
`);
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  const log = pino({ level: args.logLevel as pino.Level, name: "corps-svr" });
  const stateDir = expandHome(args.stateDir);
  mkdirSync(stateDir, { recursive: true });
  const token = loadOrCreateSvrToken(args.tokenFile, args.token);
  // 跨热重载存活的状态 (详情 store 含 SSE 订阅, 快照表, 合并缓存)。
  const factsPath = join(stateDir, "facts.json");
  const state: SvrState = {
    store: createDetailStore({ stateDir, log }),
    factsBySource: loadFacts(factsPath, Date.now(), FACTS_TTL_MS),
    factsPath,
    mergeMemo: new Map(),
  };
  // 请求处理逻辑在 app.ts: 每次 tsc 写完 dist (或改 src 后由 tsx 跑时) 自动重新载入, 不重启进程。
  const selfPath = fileURLToPath(import.meta.url);
  const appDir = dirname(selfPath);
  const entryPath = join(appDir, "app" + extname(selfPath));
  const rootDir = resolve(appDir, "..");
  const hot = await openHotModule<SvrHandler>({
    entryPath,
    rootDir,
    watchDirs: [appDir, join(rootDir, "shared")],
    log,
    build: (mod) => {
      const create = mod.createApp;
      if (typeof create !== "function") throw new Error("svr app module missing createApp");
      return (create as (deps: { args: SvrArgs; log: pino.Logger; token: string; state: SvrState }) => SvrHandler)({ args, log, token, state });
    },
  });

  const server = createServer((req, res) => {
    void (async () => {
      try { await hot.value()(req, res); }
      catch (e) {
        log.error({ err: (e as Error).message, method: req.method, path: req.url?.split("?")[0] }, "handler failed");
        if (!res.headersSent) {
          try {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: false, error: (e as Error).message }));
          } catch { /* ignore */ }
        } else { try { res.destroy(); } catch { /* ignore */ } }
      }
    })();
  });

  // 首选口被占就 +1 再试; 全被占 = 配置问题, 再重拉也一样: 一行原因 + 退出码 78, systemd 单元
  // RestartPreventExitStatus=78 停止重拉 (以前是无 error 监听的 listen 崩掉, 每 5s 一次崩溃循环)。
  // launchd 的 KeepAlive 不认退出码 (SuccessfulExit=false 时任何非 0 都重拉), 在它下面以 0 退出。
  const r = await listenWithFallback(server, args.host, args.port, args.portSpan);
  const portsFile = portsFileOf(stateDir);
  if (!r.ok) {
    const last = Math.min(65535, args.port + Math.max(0, args.portSpan));
    // eslint-disable-next-line no-console
    console.error(`[corps-svr] cannot listen on ${args.host}:${args.port}${last > args.port ? `..${last}` : ""} (${r.code}: ${r.message}); free a port or change svr.port / svr.portSpan`);
    try { writePorts(portsFile, { svr: null }); } catch { /* 起不来时写不了也无妨 */ }
    process.exit(process.env.XPC_SERVICE_NAME && process.env.XPC_SERVICE_NAME !== "0" ? 0 : EXIT_CONFIG);
  }
  const port = r.port;
  try { writePorts(portsFile, { svr: { host: args.host, port, pid: process.pid, at: Date.now() } }); }
  catch (e) { log.warn({ file: portsFile, err: (e as Error).message }, "ports.json write failed"); }
  {
    const displayHost = resolvePublicHost(args.host);
    const base = `http://${displayHost}:${port}`;
    if (port !== args.port) log.warn({ preferred: args.port, port }, "preferred port taken, listening on the next free one");
    // eslint-disable-next-line no-console
    console.log(`[corps-svr] listening on ${args.host}:${port}`);
    // eslint-disable-next-line no-console
    console.log(`[corps-svr] base URL: ${base}`);
    // eslint-disable-next-line no-console
    console.log(`[corps-svr] token:    ${token}`);
    // eslint-disable-next-line no-console
    console.log(`\nAdd to ~/.corps/config.jsonc on every daemon host:
  "daemon": {
    "detailRemoteBase":  "${base}",
    "detailRemoteToken": "${token}"
  }
`);
  }

  const shutdown = (sig: string): void => {
    log.info({ sig }, "shutdown");
    hot.stop();
    // 重启空窗 = 关停 + 启动: 关停要快。close() 立刻停收新连接并断掉空闲 keep-alive; 还在飞的请求 (浏览器轮询 / daemon 推送) 给 500ms 收尾,
    // 再硬断 —— 以前干等到 3s 的兜底定时器, 单这一项就占空窗的大头 (浏览器的重试在断开后立刻接上, 不吃亏)。
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 500).unref();
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
};

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error("[corps-svr] fatal:", e);
  process.exit(1);
});
