// svr 热更新验收:
//   1) openHotModule 用代号 query 重新载入整张模块图 (不用重启进程), 失败保留上一版;
//   2) 真起一个 svr 子进程 (tsx 跑 src): 改 web 资源 / shared 模块 / svr app 后同一个 PID 生效。
// 运行: npx tsx tests/svr-hot-reload.test.ts
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { openHotModule } from "../src/svr/hot.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const waitFor = async <T>(what: string, fn: () => Promise<T | undefined>, ms = 8000): Promise<T> => {
  const deadline = Date.now() + ms;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (e) { lastError = (e as Error).message; }
    await sleep(100);
  }
  throw new Error("timeout waiting for " + what + (lastError ? " (last: " + lastError + ")" : ""));
};

const freePort = (): Promise<number> => new Promise((res, rej) => {
  const s = createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => {
    const port = (s.address() as { port: number }).port;
    s.close(() => res(port));
  });
});

// ── 1) 模块图重载机制 ──────────────────────────────────────────────────
const runUnit = async (): Promise<void> => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "svr-hot-unit-")));
  try {
    writeFileSync(join(dir, "app.mjs"), "import { v } from './dep.mjs';\nexport const createApp = () => () => v;\n");
    writeFileSync(join(dir, "dep.mjs"), "export const v = 1;\n");
    const hot = await openHotModule<() => number>({
      entryPath: join(dir, "app.mjs"),
      rootDir: dir,
      watchDirs: [dir],
      log: pino({ level: "silent" }),
      build: (mod) => (mod.createApp as () => () => number)(),
      debounceMs: 20,
      pollMs: 50,
    });
    try {
      assert.equal(hot.value()(), 1, "初始版本");
      writeFileSync(join(dir, "dep.mjs"), "export const v = 20;\n");
      await waitFor("依赖改动自动重载", async () => (hot.value()() === 20 ? true : undefined));
      // 改坏 (import 失败) 保留上一版, 修好后继续热重载
      writeFileSync(join(dir, "dep.mjs"), "export const v = ;\n");
      await sleep(400);
      assert.equal(hot.value()(), 20, "重载失败保留上一版");
      writeFileSync(join(dir, "dep.mjs"), "export const v = 30;\n");
      await waitFor("修好后再重载", async () => (hot.value()() === 30 ? true : undefined));
    } finally { hot.stop(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

// ── 2) 真 svr 进程端到端 ────────────────────────────────────────────────
const runIntegration = async (): Promise<void> => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "svr-hot-int-")));
  let child: ChildProcess | undefined;
  let out = "";
  try {
    cpSync(join(REPO, "src"), join(tmp, "src"), { recursive: true });
    cpSync(join(REPO, "package.json"), join(tmp, "package.json"));
    cpSync(join(REPO, "tsconfig.json"), join(tmp, "tsconfig.json"));
    symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"), "dir");
    const port = await freePort();
    const args = [
      "--import", "tsx", join(tmp, "src/svr/index.ts"),
      "--host", "127.0.0.1", "--port", String(port), "--port-span", "0",
      "--state", join(tmp, "svr"), "--rooms", join(tmp, "rooms"), "--stats", join(tmp, "stats"),
      "--daemon-sock", join(tmp, "daemon.sock"), "--token", "t", "--token-file", join(tmp, "token"),
      "--log-level", "info",
    ];
    const env = { ...process.env, CORPS_CONFIG: join(tmp, "no-config.jsonc") };
    delete env.XPC_SERVICE_NAME;
    child = spawn(process.execPath, args, { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", (b) => { out += String(b); });
    child.stderr?.on("data", (b) => { out += String(b); });
    const base = "http://127.0.0.1:" + port;
    const get = async (path: string): Promise<{ status: number; body: string }> => {
      const r = await fetch(base + path);
      return { status: r.status, body: await r.text() };
    };
    const pid = child.pid;
    const alive = (): boolean => !!child && child.exitCode === null && child.pid === pid;
    try {
      await waitFor("svr 起监听", async () => {
        try { const r = await get("/healthz"); return r.status === 200 ? true : undefined; } catch { return undefined; }
      }, 10000);
    } catch (e) {
      throw new Error((e as Error).message + "\n--- svr output ---\n" + out.slice(-2000));
    }

    // (a) src/web 静态资源: 改文件即生效, 不用 build, 不用重启
    const chatPath = join(tmp, "src/web/chat.js");
    const chatSrc = readFileSync(chatPath, "utf8");
    const first = await get("/chat/app.js");
    assert.ok(first.body.endsWith(chatSrc), "初始 /chat/app.js = 注入头 + src/web/chat.js");
    const marker = "/* hot-reload-" + Date.now() + " */";
    writeFileSync(chatPath, chatSrc + "\n" + marker + "\n");
    await waitFor("web 资源改动无需重启即生效", async () => {
      const r = await get("/chat/app.js");
      return r.body.includes(marker) ? true : undefined;
    });
    assert.ok(alive(), "静态资源生效期间进程没重启");

    // (b) shared 模块 (chat-render.ts): 改 TS 后自动换模块图, /role 页面标题跟着变
    const renderPath = join(tmp, "src/shared/chat-render.ts");
    const renderSrc = readFileSync(renderPath, "utf8");
    const oldTitle = "`Corps v${version}`";
    assert.ok(renderSrc.includes(oldTitle), "fixture 里找得到页面标题模板");
    writeFileSync(renderPath, renderSrc.replace(oldTitle, "`CorpsHOT v${version}`"));
    await waitFor("shared 模块热重载生效", async () => {
      const r = await get("/role");
      return r.body.includes("CorpsHOT v") ? true : undefined;
    });
    assert.ok(alive(), "shared 模块热重载期间进程没重启");

    // (c) svr 入口 app.ts: 改 /healthz 响应, 同一个进程直接返回新 JSON
    const appPath = join(tmp, "src/svr/app.ts");
    const appSrc = readFileSync(appPath, "utf8");
    const oldHz = 'url.pathname === "/healthz") {\n        json(res, 200, { ok: true });';
    assert.ok(appSrc.includes(oldHz), "fixture 里找得到 healthz 分支");
    writeFileSync(appPath, appSrc.replace(oldHz, 'url.pathname === "/healthz") {\n        json(res, 200, { ok: true, hot: "v2" });'));
    await waitFor("app 入口热重载生效", async () => {
      const r = await get("/healthz");
      try { return JSON.parse(r.body).hot === "v2" ? true : undefined; } catch { return undefined; }
    });
    assert.ok(alive(), "app 热重载期间进程没重启");
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await sleep(150);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    rmSync(tmp, { recursive: true, force: true });
  }
};

runUnit()
  .then(runIntegration)
  .then(() => console.log("ok svr-hot-reload"))
  .catch((e) => { console.error(e); process.exitCode = 1; });
