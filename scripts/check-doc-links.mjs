#!/usr/bin/env node
// 文档链接检查 (只用 node 内建): 防止挪文档 / 改名后留下死链。
//   ① 每个已跟踪 *.md 里的相对 markdown 链接 (`[x](path#anchor)` 与 `[x]: path`), 目标文件必须存在;
//   ② 已跟踪的 .ts/.mjs/.sh/.jsonc/.md/.html 里写到的 `docs/<path>.md|mjs`, 该路径必须存在。
// 忽略 http(s) / mailto / 纯锚点, 以及 node_modules / dist 下的路径。exit 1 = 有死链 (逐条打印)。
// 用法: node scripts/check-doc-links.mjs
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 })
  .split("\0").filter(Boolean).filter((f) => existsSync(path.join(root, f)));

// 有意悬空的路径: 别人未入库的草稿 (docs/evolve 在 .gitignore 里保持白名单, 好让草稿可见)。
const KNOWN_UNTRACKED = new Set(["docs/evolve/perf-parallel-wizards.md"]);

// 不是本仓路径的 docs/ 字样: 测试夹具里的假路径、别的项目的文档、示例里举的文件名 (按「文件 → 路径」登记, 别放宽成全局忽略)。
const NOT_OUR_PATHS = {
  "docs/archive/evolve/research/openclaw-dsh.md": ["docs/architecture.md"],
  "docs/archive/evolve/research/primitives-lisp.md": ["docs/evolve/research/claw.md"],
  "scripts/task-template.test.mjs": ["docs/qa/t1.md"],
  "tests/danger-tighten.test.ts": ["docs/guide.md"],
  "tests/danger-word-position.test.ts": ["docs/deploy.md"],
  "tests/room-search-tool.test.ts": ["docs/rollback.md"],
  "src/shared/evidence.ts": ["docs/x.md"],
  "tests/evidence.test.ts": ["docs/x.md", "docs/nope.md"],
};

const ignored = (p) => /(^|\/)(node_modules|dist)(\/|$)/.test(p);
const external = (t) => /^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(t);
const okPath = (rel) => ignored(rel) || KNOWN_UNTRACKED.has(rel) || existsSync(path.join(root, rel));
const lineOf = (text, idx) => text.slice(0, idx).split("\n").length;

const mdLinks = (text) => [
  ...[...text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => [m[1], m.index]),
  ...[...text.matchAll(/^\s*\[[^\]]+\]:\s*(\S+)/gm)].map((m) => [m[1], m.index]),
];
// URL 里的 `docs/…` (`https://x.com/docs/a.md`) 是别人站点的路径: 所在的非空白串里 `docs/` 之前出现过 `://` 就跳过。
const inUrl = (text, idx) => /:\/\//.test(text.slice(0, idx).match(/\S*$/)[0]);
const docMentions = (text) => [...text.matchAll(/(?<![\w.-])docs\/[\w./-]+\.(?:md|mjs)\b/g)]
  .filter((m) => !inUrl(text, m.index)).map((m) => [m[0], m.index]);

const broken = tracked.flatMap((f) => {
  const text = readFileSync(path.join(root, f), "utf8");
  const dir = path.posix.dirname(f);
  const links = f.endsWith(".md")
    ? mdLinks(text).flatMap(([raw, idx]) => {
        const target = raw.replace(/^<|>$/g, "").split("#")[0];
        // 只认「像文件路径」的目标 (带扩展名、无括号 / 空格): `[x](url)` / `[x](<image_url>)` 这类占位不是链接。
        if (!target || external(target) || /[$<>{}[\]()\s]/.test(target) || !/\.\w+$/.test(target)) return [];
        const rel = target.startsWith("/") ? target.slice(1) : path.posix.normalize(path.posix.join(dir, target));
        return okPath(rel) ? [] : [{ file: f, line: lineOf(text, idx), what: `link ${raw}`, resolved: rel }];
      })
    : [];
  const mentions = f !== "scripts/check-doc-links.mjs" && /\.(ts|mjs|sh|jsonc|md|html)$/.test(f)
    ? docMentions(text).flatMap(([p, idx]) =>
        okPath(p) || (NOT_OUR_PATHS[f] ?? []).includes(p) ? [] : [{ file: f, line: lineOf(text, idx), what: `path ${p}`, resolved: p }])
    : [];
  return [...links, ...mentions];
});

broken.forEach((b) => console.log(`${b.file}:${b.line}  ${b.what}  (→ ${b.resolved})`));
console.log(`check-doc-links: ${broken.length} broken (${tracked.length} tracked files scanned)`);
process.exit(broken.length ? 1 : 0);
