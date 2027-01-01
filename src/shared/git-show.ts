// CommitReader 的本机实现: spawn git (augmentedPath, launchd / systemd 的 PATH 常缺 homebrew / nvm),
// 超时 + 输出上限 —— 超了就杀掉子进程, 回前面那一截并标 truncated。daemon (daemon/detail.ts) 与同机 svr (svr/app.ts) 都挂它。
import { spawn } from "node:child_process";
import { augmentedPath } from "./exec-path.js";
import { showArgs, type CommitReader, type GitShowOut } from "./commit-diff.js";

export const GIT_TIMEOUT_MS = 5000;
export const GIT_MAX_BYTES = 1 << 20;

/** 跑一次 git: 退出码 0 = 全文; 超上限 / 超时但已读到东西 = 截断的那一截; 其余 (ENOENT / 非 0 / 什么都没读到) = undefined。 */
export const runGit = (args: readonly string[], o: { timeoutMs?: number; maxBytes?: number } = {}): Promise<GitShowOut | undefined> =>
  new Promise((done) => {
    const max = o.maxBytes ?? GIT_MAX_BYTES;
    const chunks: Buffer[] = [];
    let size = 0, cut = false, settled = false;
    const finish = (v: GitShowOut | undefined): void => { if (!settled) { settled = true; clearTimeout(timer); done(v); } };
    const text = (): string => Buffer.concat(chunks).toString("utf8");
    const child = spawn("git", [...args], {
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, PATH: augmentedPath(process.env.PATH), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", LC_ALL: "C" },
    });
    const timer = setTimeout(() => { cut = true; child.kill("SIGKILL"); }, o.timeoutMs ?? GIT_TIMEOUT_MS);
    child.stdout.on("data", (b: Buffer) => {
      if (cut) return;
      const room = max - size;
      chunks.push(b.length > room ? b.subarray(0, room) : b);
      size += Math.min(b.length, room);
      if (b.length >= room) { cut = true; child.kill("SIGKILL"); }
    });
    child.on("error", () => finish(undefined));
    child.on("close", (code) => finish(cut ? (size ? { out: text(), truncated: true } : undefined) : code === 0 ? { out: text(), truncated: false } : undefined));
  });

export const createGitCommitReader = (o: { timeoutMs?: number; maxBytes?: number } = {}): CommitReader => ({
  show: (dir, sha, patch) => runGit(showArgs(dir, sha, patch), o),
});
