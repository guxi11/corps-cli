// 品牌硬规则守卫: 品牌字面量 / 环境变量名 (`CORPS_*` / 旧前缀) / 品牌与档位 emoji 只许写在 shared/home.ts 与 shared/brand-ids.ts (CLAUDE.md「Naming / brand」)。
// 扫 src/ 下全部 .ts / .js / .mjs 的代码行 (跳过以 `//` `*` `/*` 起头的注释行), 命中即失败并列出 文件:行。
// 规则全部从 brand-ids / home 的名单生成 —— 本文件自己也不写品牌字面量。
// 唯一豁免: 会话 key 命名空间 (INTERNAL_BASE 及认它的 `group|<旧名>` 前缀交替), CLAUDE.md 写明它故意不改名。
// 运行: npx tsx tests/brand-literals.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { BRAND_ALT, BRAND_EMOJI, LEGACY_BRANDS, TIER_EMOJI } from "../src/shared/brand-ids.js";
import { ENV_PREFIXES } from "../src/shared/home.js";
import { INTERNAL_BASE } from "../src/shared/session-label.js";

const ROOT = join(import.meta.dirname, "..");
const SRC = join(ROOT, "src");
const ALLOW = new Set(["src/shared/home.ts", "src/shared/brand-ids.ts"]);
const LEGACY_MAGE = "\u{1F9D9}";

const LEGACY_ALT = LEGACY_BRANDS.join("|");
const RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["系统行头 (用 SYSTEM_HEAD / systemHeadRe)", new RegExp(`\\[(?:${BRAND_ALT})\\] `)],
  ["请求头名 (用 header / headerNames)", new RegExp(`x-(?:${BRAND_ALT})-[a-z]`)],
  ["pane 标记 (用 PANE_MARK / PANE_MARKS)", new RegExp(`@(?:${BRAND_ALT})_managed`)],
  ["MCP server 名 (用 mcpToolName / TOOL_SPELLINGS)", new RegExp(`mcp_{1,2}(?:${BRAND_ALT})(?:__|\\.)|mcp_servers\\.(?:${BRAND_ALT})\\b`)],
  ["环境变量名 (用 home.ts 的 ENV.X / envKey)", new RegExp(`(?<![A-Za-z0-9_])(?:${ENV_PREFIXES.join("|")})`)],
  ["旧代品牌名 (用 BRANDS / LEGACY_BRANDS / home.ts)", new RegExp(`(?<![A-Za-z])(?:${LEGACY_ALT})(?![a-z])`, "i")],
];
// emoji 比对去掉 VS16: 源码里带不带 U+FE0F 都算。
const EMOJI = [...Object.values(TIER_EMOJI), BRAND_EMOJI, LEGACY_MAGE].map((e) => e.replace(/\uFE0F/g, ""));
const EXEMPT = [INTERNAL_BASE, ...LEGACY_BRANDS.map((b) => `group|${b}`)];

const isComment = (line: string): boolean => /^\s*(?:\/\/|\*|\/\*)/.test(line);
const violations = (line: string): string[] => {
  if (isComment(line)) return [];
  const code = EXEMPT.reduce((s, x) => s.split(x).join(""), line);
  const bare = code.replace(/\uFE0F/g, "");
  return [
    ...RULES.filter(([, re]) => re.test(code)).map(([why]) => why),
    ...(EMOJI.some((e) => bare.includes(e)) ? ["品牌 / 档位 emoji (用 BRAND_EMOJI / tierEmoji / SIGIL_SRC)"] : []),
  ];
};

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(join(dir, d.name)) : /\.(?:ts|js|mjs)$/.test(d.name) ? [join(dir, d.name)] : []);

// 守卫本身不能是空转的: 每条规则都要能抓到一行样例, 注释行与豁免不算。
const head = `[${LEGACY_BRANDS[0]}] `;
for (const sample of [`x = "${head}hi"`, `h["x-${LEGACY_BRANDS[0]}-web"]`, `"@${LEGACY_BRANDS[0]}_managed"`, `"mcp__${LEGACY_BRANDS[0]}__x"`, `const n = "${LEGACY_BRANDS[0]}"`, `envOf("${ENV_PREFIXES[0]}HOME")`, `process.env.${ENV_PREFIXES[0]}DAEMON_SOCK = s`, "`" + ENV_PREFIXES[0] + "${n}`", `const ${ENV_PREFIXES[0]}MCP_RE = 1`, `"${BRAND_EMOJI} me"`, `"${TIER_EMOJI.hard}"`])
  assert.ok(violations(sample).length > 0, `样例没被抓到: ${sample}`);
assert.deepEqual(violations(`  // "${head}" 注释里提一句没事`), []);
assert.deepEqual(violations(`  * $${ENV_PREFIXES[0]}HOME 注释里提一句没事`), []);
assert.deepEqual(violations(`envOf(ENV.HOME)`), []);
assert.deepEqual(violations(`export const K = "${INTERNAL_BASE}";`), []);

const hits = walk(SRC)
  .map((f) => [relative(ROOT, f).split("\\").join("/"), f] as const)
  .filter(([rel]) => !ALLOW.has(rel))
  .flatMap(([rel, f]) => readFileSync(f, "utf8").split("\n").flatMap((line, i) => violations(line).map((why) => `${rel}:${i + 1} ${why}: ${line.trim().slice(0, 120)}`)));
assert.deepEqual(hits, [], `品牌字面量只许写在 ${[...ALLOW].join(" / ")}:\n${hits.join("\n")}`);
console.log("brand-literals: ok");
