// scripts/integrate.mjs: 纯逻辑 (选测试 / 断链差集 / land 判定 / 事件行 / home 解析 / 报告) + 临时 git 仓真跑 (干净 / 红 / 冲突 / land 拒绝 / land)。
// 跑: npx tsx tests/integrate-script.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error — 纯 JS 脚本, 无类型声明
import * as I from "../scripts/integrate.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(repoRoot, "scripts", "integrate.mjs");

// ── 纯逻辑 ──
assert.deepEqual(I.parseCli(["--land", "--by", "Bob", "wt/a", "wt/b"]), { base: "main", all: false, land: true, by: "Bob", timeoutSec: 300, union: ["CHANGELOG.md"], branches: ["wt/a", "wt/b"] });
assert.deepEqual(I.parseCli(["--union", "guide/x.md", "b"]).union, ["CHANGELOG.md", "guide/x.md"], "--union 追加到缺省白名单");
assert.deepEqual(I.unionPlan(["CHANGELOG.md"], I.UNION_DEFAULT), { auto: ["CHANGELOG.md"], rest: [] });
assert.deepEqual(I.unionPlan(["CHANGELOG.md", "src/a.ts"], I.UNION_DEFAULT), { auto: [], rest: ["CHANGELOG.md", "src/a.ts"] }, "白名单外还有冲突就一个都不自动解");
assert.deepEqual(I.unionPlan([], I.UNION_DEFAULT), { auto: [], rest: [] });
assert.throws(() => I.parseCli([]), /至少给一个/);
assert.throws(() => I.parseCli(["--timeout", "0", "x"]), /--timeout/);

const pool = [
  { file: "tests/a.test.ts", text: 'import { a } from "../src/daemon/wizard.js";' },
  { file: "tests/b.test.ts", text: 'import x from "../src/daemon/wizard-memory.js";' },
  { file: "tests/c.test.ts", text: 'import { h } from "./allow-rules-helper.js";\nspawnSync("sh", ["hooks/pre-tool-use.sh"]);' },
  { file: "tests/charter-blocks.test.ts", text: "" },
  { file: "tests/charter-golden.test.ts", text: "" },
  { file: "tests/d.test.ts", text: 'readFileSync("src/daemon/wizard.jsonl")' },
];
assert.deepEqual(I.selectTests(["src/daemon/wizard-memory.ts"], pool), ["tests/b.test.ts"], "前缀相同的别的模块不误选");
assert.deepEqual(I.selectTests(["src/daemon/wizard.ts"], pool), ["tests/a.test.ts", "tests/charter-blocks.test.ts", "tests/charter-golden.test.ts"], "wizard.ts 带两份宪章测试; .jsonl 不算引用");
assert.deepEqual(I.selectTests(["tests/allow-rules-helper.ts", "hooks/pre-tool-use.sh"], pool), ["tests/c.test.ts"], "测试 helper 与 hook 脚本");
assert.deepEqual(I.selectTests(["tests/d.test.ts", "README.md"], pool), ["tests/d.test.ts"], "改了测试本身就跑它");
assert.deepEqual(I.selectTests(["src/daemon/charter-blocks.ts"], pool), ["tests/charter-blocks.test.ts", "tests/charter-golden.test.ts"]);
assert.deepEqual(I.failTail("x\nAssertionError [ERR_ASSERTION]: boom\n  at a\n  at b\n}\n", 2), ["AssertionError [ERR_ASSERTION]: boom", "  at b", "}"]);
assert.deepEqual(I.failTail("a\nb\n", 6), ["a", "b"]);
assert.equal(I.touchesDocs(["guide/a.md"]), true);
assert.equal(I.touchesDocs(["src/a.ts"]), false);

const baseOut = "guide/a.md:3  link x.md  (→ guide/x.md)\ncheck-doc-links: 1 broken (9 tracked files scanned)";
const headOut = "guide/a.md:5  link x.md  (→ guide/x.md)\nguide/b.md:1  link y.md  (→ guide/y.md)\ncheck-doc-links: 2 broken (9 tracked files scanned)";
assert.deepEqual(I.newBrokenLinks(baseOut, headOut), ["guide/b.md  link y.md  (→ guide/y.md)"], "老断链挪了行不算新增");

assert.deepEqual(I.dirtyTracked(" M src/a.ts\0M  src/b.ts\0R  new.ts\0old.ts\0"), ["src/a.ts", "src/b.ts", "new.ts", "old.ts"]);
assert.deepEqual(I.dirtyTracked(""), []);

const lv = (o: object) => I.landVerdict({ green: true, base: "main", branch: "main", baseIsAncestor: true, dirty: [], changed: ["src/a.ts"], ...o });
assert.equal(lv({}).ok, true);
assert.match(lv({ green: false }).reason, /全绿/);
assert.match(lv({ branch: "dev" }).reason, /dev/);
assert.match(lv({ branch: "" }).reason, /detached/);
assert.match(lv({ baseIsAncestor: false }).reason, /被推进/);
assert.equal(lv({ dirty: ["src/other.ts"] }).ok, true, "不重叠的未提交改动不挡 land");
assert.match(lv({ dirty: ["src/a.ts"] }).reason, /src\/a\.ts/);

assert.deepEqual(I.mergeEvent({ t: 1, by: "", branch: "wt/a", conflicts: 2, ms: 30 }), { k: "r", t: 1, e: "merge", w: "", src: "wt/a", n: 2, ms: 30 });
const no = () => false, yes = () => true;
assert.equal(I.resolveHome({ CORPS_HOME: "~/x" }, "/h", no, no), "/h/x");
assert.equal(I.resolveHome({ WEZARD_HOME: "/w" }, "/h", no, no), "/w");
assert.equal(I.resolveHome({}, "/h", yes, yes), "/h/.corps");
assert.equal(I.resolveHome({}, "/h", no, yes), "/h/.wezard");
assert.equal(I.resolveHome({}, "/h", no, no), "/h/.corps");
assert.equal(I.statsFileOf("/h/.corps", Date.UTC(2026, 11, 31, 23, 59)), "/h/.corps/state/stats/2026-12-31.jsonl");

const rep = I.renderReport({
  base: "main", baseSha: "a".repeat(40), head: "b".repeat(40), testMode: "受影响", worktree: "/tmp/w", kept: true, verdict: "RED",
  merges: [{ branch: "wt/a", ok: true, conflicts: [], ms: 120 }],
  typecheck: { ok: true, ms: 1000, tail: [] },
  tests: [{ file: "tests/a.test.ts", ok: true, ms: 10, tail: [] }, { file: "tests/b.test.ts", ok: false, ms: 20, tail: ["AssertionError: boom"] }],
});
for (const frag of ["main @ aaaaaaaa → bbbbbbbb", "merge wt/a  ok", "typecheck  ok", "1/2 ok", "FAIL tests/b.test.ts", "| AssertionError: boom", "result: RED", "worktree: /tmp/w"])
  assert.ok(rep.includes(frag), `报告缺 ${frag}:\n${rep}`);

// ── 临时仓真跑 ──
const tmp = mkdtempSync(join(tmpdir(), "integrate-test-"));
const repo = join(tmp, "repo");
const home = join(tmp, "home");
const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (rel: string, text: string) => { mkdirSync(dirname(join(repo, rel)), { recursive: true }); writeFileSync(join(repo, rel), text); };
const commitOn = (branch: string, files: Record<string, string>) => {
  sh(repo, "checkout", "-q", "-b", branch, "main");
  for (const [f, t] of Object.entries(files)) put(f, t);
  sh(repo, "commit", "-qam", `change on ${branch}`);
  sh(repo, "checkout", "-q", "main");
};
const integrate = (...args: string[]) => {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, CORPS_HOME: home, TMPDIR: tmp } });
  return { code: r.status, out: r.stdout + r.stderr };
};
const keptPath = (out: string) => out.match(/^worktree: (\S+)/m)?.[1];

try {
  mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.email", "t@example.invalid"); sh(repo, "config", "user.name", "t"); sh(repo, "config", "commit.gpgsign", "false");
  put("package.json", JSON.stringify({ name: "t", private: true, type: "module", scripts: { typecheck: "node -e 0" } }));
  put(".gitignore", "node_modules\n");
  put("CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\n### Added\n\n## [0.1.0]\n");
  put("src/a.ts", "export const a = 1;\n");
  put("src/b.ts", "export const b = 2;\n");
  put("tests/a.test.ts", 'import assert from "node:assert/strict";\nimport { a } from "../src/a.js";\nassert.ok(a > 0);\n');
  put("tests/b.test.ts", 'import assert from "node:assert/strict";\nimport { b } from "../src/b.js";\nassert.equal(b, 2, "b must stay 2");\n');
  sh(repo, "add", "-A"); sh(repo, "commit", "-qm", "init");
  symlinkSync(join(repoRoot, "node_modules"), join(repo, "node_modules")); // tsx 从这里来 (脚本软链主工作区的 node_modules)

  commitOn("wt/x", { "src/a.ts": "export const a = 5;\n" });
  commitOn("wt/bad", { "src/b.ts": "export const b = 3;\n" });
  commitOn("wt/c1", { "src/a.ts": "export const a = 7;\n" });
  commitOn("wt/c2", { "src/a.ts": "export const a = 8;\n" });
  const entry = (x: string) => "# Changelog\n\n## [Unreleased]\n\n### Added\n- " + x + "\n\n## [0.1.0]\n";
  commitOn("wt/cl1", { "CHANGELOG.md": entry("条目一") });
  commitOn("wt/cl2", { "CHANGELOG.md": entry("条目二"), "src/b.ts": "export const b = 2; // cl2\n" });
  commitOn("wt/cs1", { "CHANGELOG.md": entry("条目三"), "src/a.ts": "export const a = 10;\n" });
  commitOn("wt/cs2", { "CHANGELOG.md": entry("条目四"), "src/a.ts": "export const a = 11;\n" });
  const main0 = sh(repo, "rev-parse", "main");

  // 干净 + 绿: 只跑受影响的 a.test.ts, 不留 worktree, 不动 main
  const g = integrate("--by", "Bob", "wt/x");
  assert.equal(g.code, 0, g.out);
  assert.match(g.out, /merge wt\/x {2}ok/);
  assert.match(g.out, /ok {3}tests\/a\.test\.ts/);
  assert.doesNotMatch(g.out, /b\.test\.ts/);
  assert.match(g.out, /result: GREEN/);
  assert.equal(keptPath(g.out), undefined);
  assert.equal(sh(repo, "rev-parse", "main"), main0, "没 --land 不动 main");
  assert.equal(sh(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1, "临时 worktree 已清");
  console.log("--- 报告样例 (绿) ---\n" + g.out.trim());

  // 红: b.test.ts 挂, 留现场
  const r = integrate("wt/bad");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /FAIL tests\/b\.test\.ts/);
  assert.match(r.out, /b must stay 2/);
  const redWt = keptPath(r.out);
  assert.ok(redWt && existsSync(redWt));
  sh(repo, "worktree", "remove", "--force", redWt!);

  // 冲突: 第二个分支停下, 列冲突文件, 留现场
  const c = integrate("--by", "Bob", "wt/c1", "wt/c2");
  assert.equal(c.code, 2, c.out);
  assert.match(c.out, /merge wt\/c1 {2}ok/);
  assert.match(c.out, /merge wt\/c2 {2}CONFLICT \(1\): src\/a\.ts/);
  const cWt = keptPath(c.out);
  assert.ok(cWt && readFileSync(join(cWt, "src/a.ts"), "utf8").includes("<<<<<<<"), "冲突现场保留");
  sh(repo, "worktree", "remove", "--force", cWt!);
  console.log("--- 报告样例 (冲突) ---\n" + c.out.trim());

  // 统计行: 每次合并一行
  const day = new Date().toISOString().slice(0, 10);
  const rows = readFileSync(join(home, "state", "stats", `${day}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((x) => [x.k, x.e, x.w, x.src, x.n]), [["r", "merge", "Bob", "wt/x", 0], ["r", "merge", "", "wt/bad", 0], ["r", "merge", "Bob", "wt/c1", 0], ["r", "merge", "Bob", "wt/c2", 1]]);
  assert.ok(rows.every((x) => typeof x.t === "number" && typeof x.ms === "number"));

  // CHANGELOG 同处冲突 → union 自动解, 两条都在, 继续测 (b.test.ts 受影响, 绿); n 只计未自动解的
  const u = integrate("--by", "Bob", "wt/cl1", "wt/cl2");
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, /merge wt\/cl2 {2}ok \([\d.]+s\), CHANGELOG\.md union 自动解/);
  assert.match(u.out, /ok {3}tests\/b\.test\.ts/);
  assert.match(u.out, /result: GREEN/);
  const uHead = u.out.match(/→ ([0-9a-f]{8})/)![1];
  const merged = sh(repo, "show", `${uHead}:CHANGELOG.md`);
  assert.ok(merged.includes("- 条目一") && merged.includes("- 条目二") && !merged.includes("<<<<<<<"), merged);
  console.log("--- 报告样例 (CHANGELOG union) ---\n" + u.out.trim());
  // 同时还有 src 冲突 → 照旧停, CHANGELOG 也不动
  const us = integrate("wt/cs1", "wt/cs2");
  assert.equal(us.code, 2, us.out);
  assert.match(us.out, /merge wt\/cs2 {2}CONFLICT \(2\): CHANGELOG\.md, src\/a\.ts/);
  const usWt = keptPath(us.out)!;
  assert.match(readFileSync(join(usWt, "CHANGELOG.md"), "utf8"), /<<<<<<</, "白名单外有冲突时 CHANGELOG 也留给人");
  sh(repo, "worktree", "remove", "--force", usWt);
  const rows2 = readFileSync(join(home, "state", "stats", `${day}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l)).slice(rows.length);
  assert.deepEqual(rows2.map((x) => [x.src, x.n]), [["wt/cl1", 0], ["wt/cl2", 0], ["wt/cs1", 0], ["wt/cs2", 2]]);

  // land 拒绝: 主工作区有重叠的未提交改动 → 不碰它
  put("src/a.ts", "export const a = 99; // 别人的未提交改动\n");
  const lr = integrate("--land", "wt/x");
  assert.equal(lr.code, 3, lr.out);
  assert.match(lr.out, /land: 拒绝 — 主工作区有与本次改动重叠的未提交改动/);
  assert.match(lr.out, /src\/a\.ts/);
  assert.equal(sh(repo, "rev-parse", "main"), main0);
  assert.match(readFileSync(join(repo, "src/a.ts"), "utf8"), /别人的未提交改动/, "别人的改动原样在");
  sh(repo, "checkout", "--", "src/a.ts");

  // land 成功: 不重叠的未提交改动不挡, ff 后 main = 集成头 (一个 merge commit)
  put("src/b.ts", "export const b = 2; // 不相干的未提交改动\n");
  const ok = integrate("--land", "wt/x");
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /land: main → [0-9a-f]{8} \(ff\)/);
  assert.equal(sh(repo, "rev-parse", "main^1"), main0);
  assert.equal(sh(repo, "rev-parse", "main^2"), sh(repo, "rev-parse", "wt/x"));
  assert.match(readFileSync(join(repo, "src/b.ts"), "utf8"), /不相干的未提交改动/);
  assert.equal(sh(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log("integrate-script ok");
