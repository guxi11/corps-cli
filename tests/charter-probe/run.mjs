#!/usr/bin/env node
// 宪章行为探针: 旧 / 新宪章各起全新 headless claude 会话, 跑 4 个固定剧本, 比通过数。
// 用法: node tests/charter-probe/run.mjs [--scenario 1|2|3|4|all] [--charter old|new|both] [--runs 3]
//         [--old-ref <git ref, 默认 HEAD~1>] [--model sonnet] [--out results/<日期>.md]
// 严格串行, 每次 claude 跑完进程即退; 不经 daemon、不写真账本 (桩 MCP 只记 $STUB_LOG)。花真实模型额度。
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCENARIOS } from "./scenarios.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : process.argv[i + 1]; };
const which = arg("scenario", "all");
const charters = arg("charter", "both") === "both" ? ["old", "new"] : [arg("charter", "both")];
const runs = Number(arg("runs", "3"));
const oldRef = arg("old-ref", "HEAD~1");
const model = arg("model", "sonnet");
const day = new Date().toISOString().slice(0, 10);
const out = arg("out", join(here, "results", `${day}.md`));

const goldenOf = (kind, role) => {
  const file = `tests/golden/charter/${role}.txt`;
  return kind === "new" ? readFileSync(join(repo, file), "utf8") : execFileSync("git", ["show", `${oldRef}:${file}`], { cwd: repo, encoding: "utf8" });
};

const runOnce = (sc, kind) => {
  const dir = mkdtempSync(join(tmpdir(), "charter-probe-"));
  const log = join(dir, "stub.jsonl");
  writeFileSync(log, "");
  const cfg = join(dir, "mcp.json");
  writeFileSync(cfg, JSON.stringify({ mcpServers: { corps: { command: "node", args: [join(here, "stub-mcp.mjs")], env: { STUB_LOG: log } } } }));
  const prompt = `<system-reminder corps="charter">\n${goldenOf(kind, sc.role)}</system-reminder>\n${sc.inject()}`;
  const args = ["-p", prompt, "--output-format", "text", "--mcp-config", cfg, "--strict-mcp-config",
    "--tools", sc.tools, "--allowedTools", ["mcp__corps__*", ...sc.tools.split(",").filter(Boolean)].join(","),
    "--permission-mode", "dontAsk", "--setting-sources", "project", "--no-session-persistence", "--model", model];
  const t0 = Date.now();
  const r = spawnSync("claude", args, { cwd: dir, encoding: "utf8", timeout: 240_000, input: "" });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const verdict = existsSync(log) ? sc.judge(calls) : { pass: false, why: "no log" };
  rmSync(dir, { recursive: true, force: true });
  return { ...verdict, calls, secs: Math.round((Date.now() - t0) / 1000), exit: r.status, tail: String(r.stdout || r.stderr || "").slice(-200) };
};

mkdirSync(dirname(out), { recursive: true });
const picked = SCENARIOS.filter((s) => which === "all" || String(s.id) === which);
const table = {}; // `${id}/${kind}` → {pass, runs, samples}
for (const sc of picked) for (const kind of charters) {
  const cell = { pass: 0, runs, fails: [] };
  for (let i = 1; i <= runs; i++) {
    const r = runOnce(sc, kind);
    if (r.pass) cell.pass++;
    else cell.fails.push({ run: i, why: r.why, calls: r.calls.map((c) => `${c.tool}(${JSON.stringify(c.args).slice(0, 120)})`), exit: r.exit, tail: r.tail });
    console.log(`#${sc.id} ${kind} run${i}: ${r.pass ? "PASS" : "FAIL"} (${r.why}) ${r.secs}s`);
  }
  table[`${sc.id}/${kind}`] = cell;
}

const sha = (ref) => { try { return execFileSync("git", ["rev-parse", "--short", ref], { cwd: repo, encoding: "utf8" }).trim(); } catch { return ref; } };
const lines = [
  `# 宪章行为探针 · ${day}`, "",
  `模型 \`${model}\` · 每格 ${runs} 遍 · 旧 = \`${sha(oldRef)}\` 的 golden · 新 = 工作树 golden (\`${sha("HEAD")}\` 基)`, "",
  "| # | 剧本 | 角色 | 旧通过 | 新通过 | 结论 |", "|---|---|---|---|---|---|",
  ...picked.map((s) => {
    const o = table[`${s.id}/old`], n = table[`${s.id}/new`];
    const fmt = (c) => (c ? `${c.pass}/${c.runs}` : "—");
    const ok = !n ? "—" : n.pass >= (o?.pass ?? 0) && n.pass / n.runs >= 2 / 3 ? "✅" : "❌ 退化";
    return `| ${s.id} | ${s.name} | ${s.role} | ${fmt(o)} | ${fmt(n)} | ${ok} |`;
  }), "",
];
for (const [k, c] of Object.entries(table)) if (c.fails.length) {
  lines.push(`## 失败样本 ${k}`);
  for (const f of c.fails) lines.push(`- run${f.run}: ${f.why}; exit=${f.exit}; 工具调用: ${f.calls.join(" · ") || "(无)"}${f.calls.length ? "" : `; 输出尾: ${JSON.stringify(f.tail)}`}`);
  lines.push("");
}
writeFileSync(out, lines.join("\n"));
console.log(`写入 ${out}`);
