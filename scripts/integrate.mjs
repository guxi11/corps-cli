#!/usr/bin/env node
// 集成脚本 (只用 node 内建): 把并行执行者的 worktree 分支在一个临时 integration worktree 里按序合并,
// 合并后自动 typecheck + 跑测试, 出一份短报告; `--land` 时全绿才把集成头 ff 到主工作区的 base。
// 设计: docs/design/worktree-parallel.md 「集成脚本」。
//
// 用法: node scripts/integrate.mjs [--base main] [--all] [--land] [--by <名字>] [--timeout <秒>] [--union <路径>]... <分支...>
//   冲突文件全落在 union 白名单 (缺省 CHANGELOG.md, `--union` 追加) 里时用 `git merge-file --union` 自动解并继续; 白名单外还有冲突就停。
//   缺省测试 = 受影响的 tests/*.test.ts (改动文件被 import / 引用到的; 动了宪章加 charter-golden / charter-blocks;
//   动了 .md 跑 scripts/check-doc-links.mjs, 只报相对 base 新增的断链); --all = tests/*.test.ts 全量。串行跑, 各带超时。
// 退出码: 0 全绿 (land 了也是 0) · 1 测试 / typecheck 红 · 2 合并冲突 · 3 land 被拒 · 64 参数错。
// 永不 push、不 build、不 reload, 不 stash、不 checkout 主工作区的文件 —— 那些由 lead 决定。
//
// 纯逻辑 (选测试 / 渲染报告 / land 判定 / 事件行 / stateDir 解析) 导出给 tests/integrate-script.test.ts;
// IO (git / 子进程 / 文件) 只在 main 里。
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, lstatSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** 可 union 自动解的文件: 并行分支几乎都在 [Unreleased] 同处加条目, 两边都留就是对的解。 */
export const UNION_DEFAULT = ["CHANGELOG.md"];

/** 冲突文件 → 能否整体自动解: 全在白名单里才 union (白名单外还有冲突就一个都不碰, 现场原样留给人)。 */
export const unionPlan = (conflicts, whitelist) => {
  const rest = conflicts.filter((f) => !whitelist.includes(f));
  return rest.length || !conflicts.length ? { auto: [], rest: conflicts } : { auto: conflicts, rest: [] };
};

export const EXIT = { ok: 0, red: 1, conflict: 2, landRefused: 3, usage: 64 };

// ── 参数 ────────────────────────────────────────────────────────────────

/** argv → 选项; 出错抛 Error (main 打印用法退出 64)。 */
export const parseCli = (argv) => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      base: { type: "string", default: "main" },
      all: { type: "boolean", default: false },
      land: { type: "boolean", default: false },
      by: { type: "string", default: "" },
      timeout: { type: "string", default: "300" },
      union: { type: "string", multiple: true, default: [] },
    },
  });
  const timeoutSec = Number(values.timeout);
  if (!positionals.length) throw new Error("至少给一个要合并的分支");
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error(`--timeout 要正数秒, 收到 ${values.timeout}`);
  return { base: values.base, all: values.all, land: values.land, by: values.by, timeoutSec, union: [...UNION_DEFAULT, ...values.union], branches: positionals };
};

// ── 选测试 ──────────────────────────────────────────────────────────────

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 改动文件 → 测试里引用它的写法: 去掉 src/ (tests 写 `../src/x/y.js`) 或 tests/ (同目录 `./y.js`) 前缀与扩展名,
 *  前面是路径分隔 / 引号 / 行首, 后面是一个源码扩展名。 */
export const refPattern = (file) => {
  const stem = file.replace(/^(src|tests)\//, "").replace(/\.[^./]+$/, "");
  return new RegExp(`(?:^|[/"'\`\\s])${escapeRe(stem)}\\.(?:js|ts|mjs|cjs|sh|json|jsonc)(?![\\w])`, "m");
};

const CHARTER_TESTS = ["tests/charter-golden.test.ts", "tests/charter-blocks.test.ts"];
const touchesCharter = (f) => /charter/.test(path.basename(f)) || f === "src/daemon/wizard.ts";
export const isTestFile = (f) => /^tests\/[^/]+\.test\.ts$/.test(f);
export const touchesDocs = (changed) => changed.some((f) => f.endsWith(".md"));

/** 受影响的测试: 改动的测试本身 ∪ 引用了改动文件的测试 ∪ 动了宪章时的两份宪章测试; 只从 `tests` (有序全集) 里取, 保持其顺序。
 *  `tests` = [{file, text}]。 */
export const selectTests = (changed, tests) => {
  const pats = changed.filter((f) => !isTestFile(f)).map(refPattern);
  const want = new Set([
    ...changed.filter(isTestFile),
    ...(changed.some(touchesCharter) ? CHARTER_TESTS : []),
    ...tests.filter((t) => pats.some((p) => p.test(t.text))).map((t) => t.file),
  ]);
  return tests.map((t) => t.file).filter((f) => want.has(f));
};

/** check-doc-links 的输出 → 断链键集合 (去掉行号: 改文档会挪行, 不能把老断链算成新增)。 */
export const brokenLinkKeys = (out) =>
  new Set(out.split("\n").filter((l) => /^\S+:\d+ {2}/.test(l)).map((l) => l.replace(/^(\S+?):\d+ {2}/, "$1  ")));

/** 头上新增的断链 (base 没有的)。 */
export const newBrokenLinks = (baseOut, headOut) => {
  const old = brokenLinkKeys(baseOut);
  return [...brokenLinkKeys(headOut)].filter((k) => !old.has(k));
};

// ── land 判定 ───────────────────────────────────────────────────────────

/** 主工作区 `git status --porcelain=v1 -z --untracked-files=no` → 有未提交改动的 tracked 路径 (改名两边都算)。 */
export const dirtyTracked = (porcelainZ) => {
  const parts = porcelainZ.split("\0");
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.length < 4) continue;
    out.push(p.slice(3));
    if (/^[RC]/.test(p)) out.push(parts[++i]); // 改名 / 复制: 下一段是原路径
  }
  return out.filter(Boolean);
};

/** 能不能落 main (纯判定, 事实由 main 收集):
 *  green 全绿 · branch 主工作区当前分支 · baseIsAncestor base 现头仍是集成头的祖先 (没被别人推进) ·
 *  dirty 主工作区未提交的 tracked 路径 · changed 本次集成相对 base 改动的路径。 */
export const landVerdict = ({ green, base, branch, baseIsAncestor, dirty, changed }) => {
  if (!green) return { ok: false, reason: "测试 / typecheck 没全绿, 不落" };
  if (branch !== base) return { ok: false, reason: `主工作区当前在 ${branch || "(detached)"}, 不是 ${base}; ff 会推错分支` };
  if (!baseIsAncestor) return { ok: false, reason: `${base} 在集成期间被推进了 (现头不是集成头的祖先), 重跑本脚本在新头上集成` };
  const hit = changed.filter((f) => dirty.includes(f));
  if (hit.length) return { ok: false, reason: `主工作区有与本次改动重叠的未提交改动 (不 stash、不 checkout 别人的文件, 请本人先处理):\n  ${hit.join("\n  ")}` };
  return { ok: true, reason: "" };
};

// ── 事件行 / stateDir ───────────────────────────────────────────────────

/** stats 「r」行 (字段与 stats 侧约定, 别改): 每次合并一行, n = 冲突文件数 (0 = 干净)。 */
// n 口径: 自动 union 解掉的不算, 只计要人手解的冲突文件数。
export const mergeEvent = ({ t, by, branch, conflicts, ms }) =>
  ({ k: "r", t, e: "merge", w: by || "", src: branch, n: conflicts, ms });

/** home 目录 (同 scripts/home-lib.sh corps_resolve_home): $CORPS_HOME → $WEZARD_HOME → ~/.corps (在) → ~/.wezard (是目录) → ~/.corps。
 *  `exists(p)` / `isDir(p)` 注入, 便于测试。 */
export const resolveHome = (env, userHome, exists, isDir) => {
  const h = env.CORPS_HOME || env.WEZARD_HOME;
  if (h) return h.replace(/^~(?=$|\/)/, userHome);
  const corps = path.join(userHome, ".corps");
  if (exists(corps)) return corps;
  const legacy = path.join(userHome, ".wezard");
  return isDir(legacy) ? legacy : corps;
};

/** 统计文件: <home>/state/stats/<UTC 日>.jsonl (daemon.stateDir 缺省 = <home>/state, 与 shared/stats-store.ts 同一处)。 */
export const statsFileOf = (home, t) => path.join(home, "state", "stats", new Date(t).toISOString().slice(0, 10) + ".jsonl");

// ── 报告 ────────────────────────────────────────────────────────────────

const secs = (ms) => (ms / 1000).toFixed(1) + "s";
const indentTail = (tail) => tail.map((l) => "    | " + l);

/** 结果 → 报告文本 (纯)。r = { base, baseSha, head, merges:[{branch, ok, conflicts:[], ms}], typecheck?, tests:[{file, ok, code, ms, tail}],
 *  testMode, docs?: {ok, added:[]}, verdict: "GREEN"|"RED"|"CONFLICT", land?: {ok, reason}, worktree, kept } */
export const renderReport = (r) => {
  const lines = [`integrate: ${r.base} @ ${r.baseSha.slice(0, 8)}${r.head ? ` → ${r.head.slice(0, 8)}` : ""}`];
  for (const m of r.merges)
    lines.push(m.ok ? `merge ${m.branch}  ok (${secs(m.ms)})${m.unioned?.length ? `, ${m.unioned.join(", ")} union 自动解` : ""}` : `merge ${m.branch}  CONFLICT (${m.conflicts.length}): ${m.conflicts.join(", ")}`);
  if (r.typecheck) lines.push(`typecheck  ${r.typecheck.ok ? "ok" : "FAIL"} (${secs(r.typecheck.ms)})`, ...(r.typecheck.ok ? [] : indentTail(r.typecheck.tail)));
  if (r.typecheck) lines.push(`tests (${r.testMode}): ${r.tests.length ? `${r.tests.filter((t) => t.ok).length}/${r.tests.length} ok` : "无受影响的测试"}`);
  for (const t of r.tests) lines.push(`  ${t.ok ? "ok  " : "FAIL"} ${t.file} (${t.timedOut ? "超时" : secs(t.ms)})`, ...(t.ok ? [] : indentTail(t.tail)));
  if (r.docs) lines.push(r.docs.ok ? "docs  ok (无新增断链)" : `docs  FAIL ${r.docs.added.length} 条新增断链`, ...indentTail(r.docs.added));
  lines.push(`result: ${r.verdict}`);
  if (r.land) lines.push(r.land.ok ? `land: ${r.base} → ${r.head.slice(0, 8)} (ff)` : `land: 拒绝 — ${r.land.reason}`);
  if (r.kept) lines.push(`worktree: ${r.worktree} (保留${r.verdict === "CONFLICT" ? ", 冲突在此手工解" : ""}; 用完 git worktree remove --force ${r.worktree})`);
  return lines.join("\n");
};

// ── IO ──────────────────────────────────────────────────────────────────

const tailOf = (s, n = 8) => s.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-n);

/** 失败输出 → 尾行: 末 n 行; 首条 `XxxError: …` (断言原文常在栈上方, 尾行只剩对象 dump) 不在其中就补在最前。 */
export const failTail = (out, n = 6) => {
  const lines = out.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  const tail = lines.slice(-n);
  const err = lines.find((l) => /^\s*\w*Error\b.*:/.test(l));
  return err && !tail.includes(err) ? [err, ...tail] : tail;
};

const run = (cmd, args, opts = {}) => {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  return { code: r.status ?? (r.error ? 127 : 1), out, ms: Date.now() - t0, timedOut: r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM" };
};

const gitIn = (cwd) => (...args) => {
  const r = run("git", args, { cwd });
  return { ...r, stdout: r.out.trim() };
};

/** 必须成功的 git 查询: 失败抛, 成功给去空白的输出。 */
const must = (r, what) => {
  if (r.code !== 0) throw new Error(`${what} 失败: ${r.stdout}`);
  return r.stdout;
};

const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

const appendEvent = (ev) => {
  try {
    const home = resolveHome(process.env, homedir(), (p) => existsSync(p) || isLink(p), (p) => { try { return statSync(p).isDirectory(); } catch { return false; } });
    const file = statsFileOf(home, ev.t);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(ev) + "\n");
  } catch (e) {
    console.warn(`integrate: 统计行没写成 (不影响集成): ${e.message}`);
  }
};

const mainWorktreeOf = (git) => must(git("worktree", "list", "--porcelain"), "git worktree list").split("\n")[0].replace(/^worktree /, "");

const linkNodeModules = (mainWt, wt) => {
  const src = path.join(mainWt, "node_modules");
  if (existsSync(src)) symlinkSync(realpathSync(src), path.join(wt, "node_modules"));
};

const removeWorktree = (git, wt) => {
  rmSync(path.join(wt, "node_modules"), { force: true }); // 软链: 删链不删目标
  const r = git("worktree", "remove", "--force", wt);
  if (r.code !== 0) console.warn(`integrate: 临时 worktree 没删掉 (${wt}): ${r.out.trim()}`);
};

const listTests = (wt) =>
  readdirSync(path.join(wt, "tests")).filter((f) => f.endsWith(".test.ts")).sort().map((f) => ({ file: `tests/${f}`, text: readFileSync(path.join(wt, "tests", f), "utf8") }));

const tsxOf = (wt) => {
  const local = path.join(wt, "node_modules", ".bin", "tsx");
  return existsSync(local) ? [local, []] : ["npx", ["tsx"]];
};

/** 冲突文件某 stage 的内容 (1 base / 2 ours / 3 theirs); 没有这个 stage (增删冲突) → null。 */
const stageOf = (wt, stage, f) => {
  const r = spawnSync("git", ["show", `:${stage}:${f}`], { cwd: wt, encoding: "utf8", maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout : null;
};

/** `git merge-file --union` 解一个冲突文件并 git add; 两边任一缺 (删改冲突) 解不了 → false。base 缺 (两边都新增) 当空。 */
const unionResolve = (wt, git, f) => {
  const [base, ours, theirs] = [1, 2, 3].map((n) => stageOf(wt, n, f));
  if (ours === null || theirs === null) return false;
  const dir = mkdtempSync(path.join(tmpdir(), "corps-union-"));
  try {
    const [b, o, t] = [["base", base ?? ""], ["ours", ours], ["theirs", theirs]].map(([n, text]) => { const p = path.join(dir, n); writeFileSync(p, text); return p; });
    const r = spawnSync("git", ["merge-file", "--union", "-p", o, b, t], { cwd: wt, encoding: "utf8", maxBuffer: 1 << 28 });
    if (r.status !== 0 || r.error) return false;
    writeFileSync(path.join(wt, f), r.stdout);
    return git("add", "--", f).code === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** 冲突全在白名单里就 union 解掉并提交这次 merge; 返回仍要人解的文件 (空 = 已解完)。 */
const autoResolve = (wt, git, conflicts, whitelist) => {
  const plan = unionPlan(conflicts, whitelist);
  if (!plan.auto.length) return { unioned: [], rest: plan.rest };
  const failed = plan.auto.filter((f) => !unionResolve(wt, git, f));
  if (failed.length) return { unioned: [], rest: conflicts };
  const c = git("commit", "--no-edit", "-q");
  return c.code === 0 ? { unioned: plan.auto, rest: [] } : { unioned: [], rest: conflicts };
};

/** 合并一个分支; 冲突能 union 就自动解, 否则不 abort (留现场)。 */
const mergeOne = (wt, git, branch, by, whitelist) => {
  const t0 = Date.now();
  const tip = git("log", "-1", "--format=%s", branch);
  const subject = tip.code === 0 ? tip.stdout : "";
  const r = git("merge", "--no-ff", "-m", `merge ${branch}: ${subject}`, branch);
  const conflicts = r.code === 0 ? [] : git("diff", "--name-only", "--diff-filter=U").stdout.split("\n").filter(Boolean);
  // 合并失败但不是冲突 (分支不存在 / 未提交改动挡路): 当一处冲突报, 正文给 git 原话。
  const { unioned, rest } = r.code === 0 ? { unioned: [], rest: [] }
    : conflicts.length ? autoResolve(wt, git, conflicts, whitelist)
    : { unioned: [], rest: [`(git: ${tailOf(r.out, 1)[0] ?? "merge 失败"})`] };
  const ms = Date.now() - t0;
  const m = { branch, ok: rest.length === 0, conflicts: rest, unioned, ms };
  appendEvent(mergeEvent({ t: Date.now(), by, branch, conflicts: rest.length, ms }));
  return m;
};

const runChecks = (wt, git, baseSha, all, timeoutSec) => {
  const changed = git("diff", "--name-only", baseSha, "HEAD").stdout.split("\n").filter(Boolean);
  const tc = run("npm", ["run", "-s", "typecheck"], { cwd: wt, timeout: Math.max(timeoutSec, 600) * 1000 });
  const typecheck = { ok: tc.code === 0, ms: tc.ms, tail: failTail(tc.out, 8) };
  const pool = listTests(wt);
  const files = all ? pool.map((t) => t.file) : selectTests(changed, pool);
  const [tsx, pre] = tsxOf(wt);
  const tests = files.map((file) => {
    const r = run(tsx, [...pre, file], { cwd: wt, timeout: timeoutSec * 1000 });
    return { file, ok: r.code === 0 && !r.timedOut, code: r.code, ms: r.ms, timedOut: r.timedOut, tail: failTail(r.out) };
  });
  const docs = touchesDocs(changed) ? checkDocs(wt, git, baseSha) : undefined;
  return { changed, typecheck, tests, docs };
};

/** 断链只报新增: 头上跑一遍, 再在 base 的临时检出上跑一遍, 取差集。 */
const checkDocs = (wt, git, baseSha) => {
  const script = path.join(wt, "scripts", "check-doc-links.mjs");
  if (!existsSync(script)) return undefined;
  const head = run(process.execPath, [script], { cwd: wt });
  if (head.code === 0) return { ok: true, added: [] };
  const baseWt = mkdtempSync(path.join(tmpdir(), "corps-integrate-base-"));
  try {
    git("worktree", "add", "--detach", baseWt, baseSha);
    const baseOut = existsSync(path.join(baseWt, "scripts", "check-doc-links.mjs")) ? run(process.execPath, [path.join(baseWt, "scripts", "check-doc-links.mjs")], { cwd: baseWt }).out : "";
    const added = newBrokenLinks(baseOut, head.out);
    return { ok: added.length === 0, added };
  } finally {
    git("worktree", "remove", "--force", baseWt);
  }
};

const land = (git, mainWt, opts, head, changed) => {
  const mgit = gitIn(mainWt);
  const branch = mgit("symbolic-ref", "--short", "-q", "HEAD").stdout;
  const baseIsAncestor = git("merge-base", "--is-ancestor", opts.base, head).code === 0;
  const dirty = dirtyTracked(run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=no"], { cwd: mainWt }).out);
  const v = landVerdict({ green: true, base: opts.base, branch, baseIsAncestor, dirty, changed });
  if (!v.ok) return v;
  const ff = mgit("merge", "--ff-only", head);
  const now = git("rev-parse", opts.base).stdout;
  if (ff.code !== 0 || now !== head) return { ok: false, reason: `ff 没成 (${opts.base} = ${now.slice(0, 8)}, 期望 ${head.slice(0, 8)}): ${tailOf(ff.out, 3).join(" / ")}` };
  return { ok: true, reason: "" };
};

const main = (argv) => {
  let opts;
  try { opts = parseCli(argv); } catch (e) {
    console.error(`integrate: ${e.message}\n用法: node scripts/integrate.mjs [--base main] [--all] [--land] [--by <名字>] [--timeout <秒>] [--union <路径>]... <分支...>`);
    return EXIT.usage;
  }
  const git = gitIn(process.cwd());
  const baseSha = must(git("rev-parse", "--verify", `${opts.base}^{commit}`), `解析 base ${opts.base}`);
  const mainWt = mainWorktreeOf(git);
  const wt = mkdtempSync(path.join(tmpdir(), "corps-integrate-"));
  must(git("worktree", "add", "--detach", wt, baseSha), "建临时 integration worktree");
  linkNodeModules(mainWt, wt);
  const wgit = gitIn(wt);

  const merges = [];
  for (const b of opts.branches) {
    const m = mergeOne(wt, wgit, b, opts.by, opts.union);
    merges.push(m);
    if (!m.ok) break; // 冲突即停: 后面的分支不再合, 现场留给人
  }
  const base = { base: opts.base, baseSha, merges, tests: [], testMode: opts.all ? "全量" : "受影响", worktree: wt };
  if (!merges.every((m) => m.ok)) {
    console.log(renderReport({ ...base, verdict: "CONFLICT", kept: true }));
    return EXIT.conflict;
  }
  const head = wgit("rev-parse", "HEAD").stdout;
  const checks = runChecks(wt, wgit, baseSha, opts.all, opts.timeoutSec);
  const green = checks.typecheck.ok && checks.tests.every((t) => t.ok) && (checks.docs?.ok ?? true);
  const landed = !opts.land ? undefined : green ? land(wgit, mainWt, opts, head, checks.changed) : landVerdict({ green });
  const kept = !green;
  console.log(renderReport({ ...base, ...checks, head, verdict: green ? "GREEN" : "RED", land: landed, kept }));
  if (!kept) removeWorktree(git, wt); // 全绿不留现场; 没 --land 时集成头 sha 在报告首行
  return !green ? EXIT.red : landed && !landed.ok ? EXIT.landRefused : EXIT.ok;
};

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`integrate: ${e.message}`); process.exitCode = EXIT.red; }
}
