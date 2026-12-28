// chat (web 接入点) 的 CLI: corps chat code [--as <principal>] [--json]
// 本机签发一批登录码 (不必先在 IM 里发 /chat): 走 daemon 控制面 unix socket + daemon 口令 (POST /web/code)。
// 缺省签发人 = 全局 defaultChat (须是 user: principal); `--as` 的 principal 必须在其实例 allowFrom 里 (daemon 判, 契约 §4.1 ⚑1)。
// 输出: 回执文字 (短码 / 页面地址 / 带码链接) 到 stdout; --json 原样给 daemon 的回包。失败 → stderr + 非 0 退出。
import { loadConfig, type Config } from "../shared/config.js";
import { clientSocketPath } from "../shared/daemon-addr.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { DAEMON_TOKEN_HEADER, readDaemonToken } from "../shared/daemon-token.js";

const cfg: Config | undefined = ((): Config | undefined => {
  try { return loadConfig().config; } catch { return undefined; }
})();

const die = (reason: string, code = 1): never => {
  process.stderr.write(reason.endsWith("\n") ? reason : reason + "\n");
  process.exit(code);
};

const USAGE = "corps chat code [--as <principal>] [--json]\n  签发 web 登录码 (5 分钟内有效、一次性)。--as 形如 user:<id> / feishu:ou_… / slack:U… / wecom@<名>:<id>; 缺省 = defaultChat。\n";

/** `--as x` / `--as=x` / `--json`; 认不出的参数 = undefined (整行当用法错)。 */
export const parseChatArgs = (argv: readonly string[]): { as?: string; json: boolean } | undefined => {
  let as: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") json = true;
    else if (a === "--as") { const v = argv[++i]; if (!v || v.startsWith("--")) return undefined; as = v; }
    else if (a.startsWith("--as=") && a.length > 5) as = a.slice(5);
    else return undefined;
  }
  return { ...(as ? { as } : {}), json };
};

const main = async (): Promise<void> => {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") { process.stdout.write(USAGE); return; }
  const args = sub === "code" ? parseChatArgs(rest) : undefined;
  if (!args) return die(USAGE, 2);
  let r: Awaited<ReturnType<typeof daemonRequest>>;
  try {
    r = await daemonRequest("POST", "/web/code", {
      body: { ...(args.as ? { as: args.as } : {}) },
      headers: { [DAEMON_TOKEN_HEADER]: readDaemonToken() },
      socketPath: clientSocketPath(cfg),
      timeoutMs: 10_000,
    });
  } catch (e) { return die("连不上 daemon (corps status 看看是否在跑): " + (e as Error).message); }
  const j = (r.json ?? {}) as { ok?: boolean; reason?: string; text?: string };
  if (r.status < 200 || r.status >= 300 || !j.ok) return die(`HTTP ${r.status}: ${j.reason ?? r.text}`);
  process.stdout.write(args.json ? JSON.stringify(j) + "\n" : String(j.text ?? "") + "\n");
};

// 被 tests import 时不跑 main (只取 parseChatArgs)
if (process.argv[1] && /chat\.(?:js|ts)$/.test(process.argv[1])) void main();
