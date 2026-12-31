// 派活 advisory 的 git 探针: cwd → 它所在 linked worktree 与相对基线的改动文件集。
// 基线 = 主 worktree 当前分支 (detached 则它的 HEAD); 改动 = merge-base..HEAD ∪ git status。
// 任何失败 / 超时 = undefined (advisory 省略这一段); 结果按 cwd 缓存 ttlMs, 同一轮多次派活不重复跑 git。

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { augmentedPath } from "../shared/exec-path.js";
import { linkedWorktreeOf, parseNamesZ, parseStatusZ, parseWorktreeList } from "../shared/dispatch-advisory.js";

export interface TreeChanges { tree: string; files: string[] }

const git = (cwd: string, args: string[], timeoutMs: number): Promise<string> =>
  new Promise((done, fail) => {
    execFile("git", ["-C", cwd, ...args], { timeout: timeoutMs, maxBuffer: 4 << 20, env: { ...process.env, PATH: augmentedPath(process.env.PATH) } },
      (err, out) => (err ? fail(err) : done(String(out))));
  });

const probe = async (cwd: string, timeoutMs: number): Promise<TreeChanges | undefined> => {
  const real = await realpath(cwd);
  const list = parseWorktreeList(await git(real, ["worktree", "list", "--porcelain"], timeoutMs));
  const wt = linkedWorktreeOf(list, real);
  if (!wt) return undefined;
  const base = list[0]?.branch ?? list[0]?.head;
  if (!base) return undefined;
  const mb = (await git(wt.path, ["merge-base", "HEAD", base], timeoutMs)).trim();
  const [committed, dirty] = await Promise.all([
    git(wt.path, ["diff", "--name-only", "-z", mb, "HEAD"], timeoutMs),
    git(wt.path, ["status", "--porcelain", "-z"], timeoutMs),
  ]);
  return { tree: wt.path, files: [...new Set([...parseNamesZ(committed), ...parseStatusZ(dirty)])] };
};

export const createWorktreeProbe = (opts: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {}) => {
  const ttl = opts.ttlMs ?? 20_000, timeout = opts.timeoutMs ?? 800, now = opts.now ?? Date.now;
  const cache = new Map<string, { at: number; p: Promise<TreeChanges | undefined> }>();
  return (cwd: string): Promise<TreeChanges | undefined> => {
    const hit = cache.get(cwd);
    if (hit && now() - hit.at < ttl) return hit.p;
    const p = probe(cwd, timeout).catch(() => undefined);
    cache.set(cwd, { at: now(), p });
    return p;
  };
};

/** p 在 ms 内没落定 = undefined; 派活回包不为 advisory 多等。 */
export const within = <T>(p: Promise<T | undefined>, ms: number): Promise<T | undefined> =>
  new Promise((done) => {
    const t = setTimeout(() => done(undefined), ms);
    p.then((v) => { clearTimeout(t); done(v); }, () => { clearTimeout(t); done(undefined); });
  });
