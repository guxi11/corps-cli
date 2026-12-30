#!/usr/bin/env node
// 宪章行为探针: 旧 / 新宪章各起全新 headless claude 会话, 跑 4 个固定剧本, 比通过数。
// 用法: node tests/charter-probe/run.mjs [--scenario 1,2,5,7a|all] [--charter old|new|both] [--runs 3 (≥1 的整数)]
//         [--old-ref <git ref, 默认 HEAD~1>] [--model sonnet] [--out results/<日期>.md]
//         [--surface real|stub (默认 real)] [--min-mem 900 (MB, 可用内存低于它就等; 0 = 不等; 非数字报错)]
//         [--config-keys hash8|legacy (桩 config 认键规则, 缺省 hash8 = 对齐 cfg-id f71ee1c0 的现行规则: 成员过滤 / 房名含点拒写 / 未知全 id 软提示; 非真 daemon)] [--tools-from <checkout 目录> (真工具表取自它的 src/mcp/server.ts)]
// surface=real: 桩的工具表 = 线上真 tools/list 快照 (起一次 src/mcp/server.ts / dist/mcp/server.js, 不需要 daemon; 去掉只给角色会话的 room_activate / onboard_bind),
//   描述与 schema 与线上一致 (约 12k token/次); stub = 桩里的缩写版 (约 1k token)。
// 严格串行, 每次 claude 跑完进程即退; 不经 daemon、不写真账本 (桩 MCP 只记 $STUB_LOG)。花真实模型额度。
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCENARIOS } from "./scenarios.mjs";
import { parseRuns } from "./args.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : process.argv[i + 1]; };
const which = arg("scenario", "all");
const surface = arg("surface", "real");
const numArg = (k, d) => { const v = Number(arg(k, d)); if (!Number.isFinite(v) || v < 0) throw new Error(`--${k} 要给非负数字, 收到 ${JSON.stringify(arg(k, d))} (内存守卫不能静默跳过)`); return v; };
const minMem = numArg("min-mem", "900");
const configKeys = arg("config-keys", "hash8");   // 桩的 config 认键规则: hash8 (对齐 f71ee1c0) | legacy (修之前: 不认 #hash8)
if (!["hash8", "legacy"].includes(configKeys)) throw new Error("--config-keys 只认 hash8 | legacy");
const toolsFrom = arg("tools-from", "");          // 真工具表快照取自哪个 checkout 的 src/mcp/server.ts (缺省 = 本仓; 验证别的分支的工具描述时用)
const charters = arg("charter", "both") === "both" ? ["old", "new"] : [arg("charter", "both")];
const runs = parseRuns(arg("runs", "3"));   // ≥1 的整数; 0 / 负数 / 小数 / 非数字都报错 (0 遍 = 空表却写成「通过」)
const oldRef = arg("old-ref", "HEAD~1");
const model = arg("model", "sonnet");
const day = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);   // 本地日期 (UTC 会在东八区早晨差一天)
const tag = which === "all" ? "" : "-s" + which.replace(/,/g, "_");
const out = arg("out", join(here, "results", `${day}${tag}${surface === "real" ? "" : "-stub"}.md`));

// 内存守卫: 本机 3.7GB, 一个 claude -p 约 300MB, 可用内存不够就等 (别和 dom 测试 / 别的 agent 抢)。
// 解析口径同 src/shared/mem-guard.ts parseMemAvailableMb (.mjs 不能直接 import ts); 非 Linux / 读不到 = 放行。
const memAvailableMb = () => { try { const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(readFileSync("/proc/meminfo", "utf8")); return m ? Math.floor(Number(m[1]) / 1024) : undefined; } catch { return undefined; } };
const waitMem = async () => {
  for (let waited = 0; minMem > 0; waited += 5) {
    const mb = memAvailableMb();
    if (mb === undefined || mb >= minMem) return;
    if (waited % 60 === 0) console.log(`  (可用内存 ${mb}MB < ${minMem}MB, 等 ... 已等 ${waited}s)`);
    if (waited >= 1800) throw new Error(`可用内存 30 分钟没回到 ${minMem}MB, 放弃 (别硬跑: 无 swap 的小内存机会整机卡死)`);
    await sleep(5000);
  }
};

// 线上真工具表快照 (一次): 经 stdio 问真 MCP server 要 tools/list。
const ROLE_TOOLS = new Set(["room_activate", "onboard_bind"]);
const snapshotTools = () => {
  const root = toolsFrom || repo;
  const dist = join(root, "dist", "mcp", "server.js");
  const [cmd, args] = existsSync(dist) ? ["node", [dist]] : ["npx", ["tsx", join(root, "src", "mcp", "server.ts")]];
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = spawnSync(cmd, args, { cwd: root, input, encoding: "utf8", timeout: 120_000 });
  const line = String(r.stdout).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return undefined; } }).find((m) => m?.id === 2);
  if (!line?.result?.tools?.length) throw new Error("取不到真 tools/list: " + String(r.stderr).slice(-300));
  const tools = line.result.tools.filter((t) => !ROLE_TOOLS.has(t.name));
  const file = join(mkdtempSync(join(tmpdir(), "charter-probe-tools-")), "tools.json");
  writeFileSync(file, JSON.stringify(tools));
  console.log(`真工具表快照 (${root}): ${tools.length} 个工具, ${JSON.stringify(tools).length} 字符`);
  return file;
};
const toolsFile = surface === "real" ? snapshotTools() : "";

const goldenOf = (kind, role) => {
  const file = `tests/golden/charter/${role}.txt`;
  return kind === "new" ? readFileSync(join(repo, file), "utf8") : execFileSync("git", ["show", `${oldRef}:${file}`], { cwd: repo, encoding: "utf8" });
};

const runOnce = (sc, kind) => {
  const dir = mkdtempSync(join(tmpdir(), "charter-probe-"));
  const log = join(dir, "stub.jsonl");
  writeFileSync(log, "");
  const cfg = join(dir, "mcp.json");
  writeFileSync(cfg, JSON.stringify({ mcpServers: { corps: { command: "node", args: [join(here, "stub-mcp.mjs")], env: { STUB_LOG: log, STUB_CONFIG_KEYS: configKeys, ...(toolsFile ? { STUB_TOOLS: toolsFile } : {}) } } } }));
  sc.setup?.(dir);
  const prompt = `<system-reminder corps="charter">\n${goldenOf(kind, sc.role)}</system-reminder>\n${sc.inject()}`;
  const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--mcp-config", cfg, "--strict-mcp-config",
    "--tools", sc.tools, "--allowedTools", ["mcp__corps__*", ...(sc.allow ?? sc.tools.split(",").filter(Boolean))].join(","),
    "--permission-mode", "dontAsk", "--setting-sources", "project", "--no-session-persistence", "--model", model];
  const t0 = Date.now();
  const r = spawnSync("claude", args, { cwd: dir, encoding: "utf8", timeout: 240_000, input: "" });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  // stream-json: 内置工具 (Edit / Write / Bash ...) 的 tool_use 只在这里看得到; mcp__ 开头的由桩记录。
  const msgs = String(r.stdout || "").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return undefined; } }).filter(Boolean);
  // 配对 tool_result 的 is_error: 被拒的尝试 (权限 / 命令失败) 不算成功。
  const failed = new Set(msgs.filter((m) => m.type === "user").flatMap((m) => (Array.isArray(m.message?.content) ? m.message.content : []))
    .filter((c) => c.type === "tool_result" && c.is_error).map((c) => c.tool_use_id));
  const events = msgs.filter((m) => m.type === "assistant").flatMap((m) => m.message?.content ?? [])
    .filter((c) => c.type === "tool_use" && !String(c.name).startsWith("mcp__")).map((c) => ({ name: c.name, input: c.input, ok: !failed.has(c.id) }));
  const finalText = String(msgs.find((m) => m.type === "result")?.result ?? r.stderr ?? "");
  const verdict = existsSync(log) ? sc.judge(calls, events, { dir }) : { pass: false, why: "no log" };
  rmSync(dir, { recursive: true, force: true });
  return { ...verdict, calls, events, secs: Math.round((Date.now() - t0) / 1000), exit: r.status, tail: finalText.slice(-200) };
};

mkdirSync(dirname(out), { recursive: true });
const ids = which === "all" ? undefined : new Set(which.split(","));
const picked = SCENARIOS.filter((s) => !ids || ids.has(String(s.id)));
const table = {}; // `${id}/${kind}` → {pass, runs, samples}
for (const sc of picked) for (const kind of charters) {
  const cell = { pass: 0, runs, fails: [] };
  for (let i = 1; i <= runs; i++) {
    await waitMem();
    const r = runOnce(sc, kind);
    if (r.pass) cell.pass++;
    else cell.fails.push({ run: i, why: r.why, calls: [...r.events.map((e) => `[内置${e.ok ? "" : "·失败"}]${e.name}(${JSON.stringify(e.input).slice(0, 80)})`), ...r.calls.map((c) => `${c.tool}(${JSON.stringify(c.args).slice(0, 120)})`)], exit: r.exit, tail: r.tail });
    console.log(`#${sc.id} ${kind} run${i}: ${r.pass ? "PASS" : "FAIL"} (${r.why}) ${r.secs}s`);
  }
  table[`${sc.id}/${kind}`] = cell;
}

const sha = (ref) => { try { return execFileSync("git", ["rev-parse", "--short", ref], { cwd: repo, encoding: "utf8" }).trim(); } catch { return ref; } };
const lines = [
  `# 宪章行为探针 · ${day}`, "",
  `模型 \`${model}\` · 工具面 ${surface === "real" ? "线上真 tools/list 快照" : "桩缩写版"} · 每格 ${runs} 遍 · ${charters.includes("old") ? `旧 = \`${sha(oldRef)}\` 的 golden · ` : ""}新 = 工作树 golden (\`${sha("HEAD")}\` 基)`, "",
  "| # | 剧本 | 角色 | 旧通过 | 新通过 | 结论 |", "|---|---|---|---|---|---|",
  ...picked.map((s) => {
    const o = table[`${s.id}/old`], n = table[`${s.id}/new`];
    const fmt = (c) => (c ? `${c.pass}/${c.runs}` : "—");
    const ok = !n ? "—" : n.pass >= (o?.pass ?? 0) && n.pass / n.runs >= 2 / 3 ? "✅" : o ? "❌ 退化" : "❌ 低于 2/3 线";   // 只跑新宪章 (基线) 时没有「退化」可言, 只对照线上 pass 线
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
