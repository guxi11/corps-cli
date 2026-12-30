#!/usr/bin/env node
// 提醒体量普查 (docs/design/charter-slimming.md §8.1 的口径, 可复跑): 扫最近 N 份会话转录里
// 「带 <system-reminder corps=…> 的用户行」, 按种类报 次数 / 平均字符 / 最大 / 占比, 以及名册两项验收指标:
//   · roster 变动行出现率 = 带名册变动行的注入 / 带任何提醒的注入   (目标 52% → ≤25%)
//   · roster 整表平均字符                                           (目标 518 → ≤350)
// 阶段一 B 前后各跑一次; 用 --since / --until 按时间切前后两段。
//   node scripts/reminder-census.mjs [--last 150] [--since 2026-12-01] [--until 2026-12-31] [--root DIR]… [--json]
// 默认根: ~/.claude/projects ~/.claude-internal/projects ~/.codebuddy/projects (不存在的跳过)。
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i < 0 ? d : argv[i + 1]; };
const many = (k) => argv.flatMap((a, i) => (a === `--${k}` ? [argv[i + 1]] : []));
const last = Number(opt("last", 150));
const since = opt("since") ? Date.parse(opt("since")) : -Infinity;
const until = opt("until") ? Date.parse(opt("until")) + 86_400_000 : Infinity;
const asJson = argv.includes("--json");
const H = homedir();
const roots = (many("root").length ? many("root") : [".claude", ".claude-internal", ".codebuddy"].map((d) => join(H, d, "projects"))).filter(existsSync);

// 与 src/shared/reminder.ts REMINDER_RE 同口径: 开标签锚定行首。
const RE = /^<system-reminder(\s[^>]*)?>([\s\S]*?)<\/system-reminder>/gm;
const kindOf = (attrs = "") => /(?:corps|wezard)="([^"]*)"/.exec(attrs)?.[1] ?? "(other)";

const files = roots.flatMap((r) => readdirSync(r).flatMap((d) => {
  const dir = join(r, d);
  try { return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f)); } catch { return []; }
})).map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t).slice(0, last).map((x) => x.f);

const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x && typeof x.text === "string" ? x.text : "")).join("\n") : "");
// 种类键: roster 拆成整表 / 变动行 (整表带 "Members now")。
const keyOf = (kind, body) => (kind === "roster" ? (body.includes("Members now") ? "roster:full" : "roster:delta") : kind);

const stat = new Map();
let injections = 0, withRoster = 0, withDelta = 0, totalChars = 0;
for (const f of files) {
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.includes("system-reminder")) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.type !== "user") continue;
    const ts = d.timestamp ? Date.parse(d.timestamp) : NaN;
    if (!Number.isNaN(ts) && (ts < since || ts >= until)) continue;
    const blocks = [...textOf(d.message?.content).matchAll(RE)].map((m) => ({ k: keyOf(kindOf(m[1]), m[2] ?? ""), n: m[0].length }));
    if (!blocks.length) continue;
    injections++;
    if (blocks.some((b) => b.k.startsWith("roster"))) withRoster++;
    if (blocks.some((b) => b.k === "roster:delta")) withDelta++;
    for (const b of blocks) {
      const s = stat.get(b.k) ?? { n: 0, sum: 0, max: 0 };
      stat.set(b.k, { n: s.n + 1, sum: s.sum + b.n, max: Math.max(s.max, b.n) });
      totalChars += b.n;
    }
  }
}
const rows = [...stat].map(([kind, s]) => ({ kind, count: s.n, avg: Math.round(s.sum / s.n), max: s.max, share: s.sum / (totalChars || 1) })).sort((a, b) => b.count * b.avg - a.count * a.avg);
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const out = {
  files: files.length, injections, totalChars, rows,
  rosterDeltaRate: injections ? withDelta / injections : 0,
  rosterFullAvg: rows.find((r) => r.kind === "roster:full")?.avg ?? 0,
};
if (asJson) console.log(JSON.stringify(out, null, 2));
else {
  console.log(`transcripts=${out.files} injections-with-reminder=${injections} reminder-chars=${totalChars}`);
  console.log("kind\tcount\tavg\tmax\tshare");
  rows.forEach((r) => console.log(`${r.kind}\t${r.count}\t${r.avg}\t${r.max}\t${pct(r.share)}`));
  console.log(`roster-delta-rate=${pct(out.rosterDeltaRate)} (injections carrying a roster delta / injections with any reminder)`);
  console.log(`roster-full-avg=${out.rosterFullAvg}`);
}
