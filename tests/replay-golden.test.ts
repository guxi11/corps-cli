// mirror-bridge 重放 golden (docs/design/architecture-target.md §4.0, 迁移步 4 的 oracle):
// tests/fixtures/replay/<case>.jsonl 逐批喂给真 startMirror, 录下出站调用序列 + turn 记录 + 回调事件, 与 <case>.golden.json 逐字节比较。
// 重构 mirror-bridge 的任何一步, 只要这里的输出变了一个字节, 就是行为变了。
//
// 运行:  npx tsx tests/replay-golden.test.ts            比对 (不一致 → 打印 diff, 退出 1)
//        UPDATE_GOLDEN=1 npx tsx tests/replay-golden.test.ts   重新生成 golden (git diff 即行为变更清单)
//        npx tsx tests/replay-golden.test.ts codex             只跑名字含 "codex" 的 case
// 夹具格式与替身的说明见 tests/support/replay.ts 开头。夹具全部脱敏: 正文 / 路径 / 名字 / id 都是占位, 只留结构与时序。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runReplay, serialize, type ReplayResult } from "./support/replay.js";

const dir = fileURLToPath(new URL("./fixtures/replay/", import.meta.url));
const update = process.env.UPDATE_GOLDEN === "1";
const all = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -".jsonl".length)).sort();
assert.ok(all.length >= 6, `fixtures missing under ${dir}`);
for (const prefix of ["claude-", "codebuddy-", "codex-"]) assert.ok(all.some((c) => c.startsWith(prefix)), `no ${prefix}* case`);
// 可选: 命令行参数只跑名字含它的 case (排障用; UPDATE_GOLDEN 时同样只重写这几个)。
const only = process.argv[2];
const cases = only ? all.filter((c) => c.includes(only)) : all;
assert.ok(cases.length > 0, `no case matches "${only}"`);

/** 与 golden 无关的硬断言 (golden 被误更新也拦得住): 终句零语义 —— 终句 (FINAL-TEXT-*) 的正文绝不出站; brief 下企微 WSClient 一个字节都不碰。 */
const invariants = (name: string, r: ReplayResult): void => {
  const sent = JSON.stringify(r.outbound);
  assert.ok(!/FINAL-TEXT/.test(sent), `${name}: a final line went outbound: ${sent.match(/.{0,40}FINAL-TEXT.{0,40}/)?.[0]}`);
  assert.deepEqual(r.wsClient, [], `${name}: brief mode must not touch the WeCom WSClient`);
  const open = r.records.filter((x) => (x as { kind?: string }).kind === "turn" && (x as { closed?: boolean }).closed !== true);
  assert.equal(open.length, 0, `${name}: a turn was left open at the end`);
};

const diffOf = (want: string, got: string, label: string): string => {
  const tmp = mkdtempSync(join(tmpdir(), "replay-diff-"));
  writeFileSync(join(tmp, "golden"), want);
  writeFileSync(join(tmp, "actual"), got);
  const r = spawnSync("diff", ["-u", "--label", `${label}.golden.json`, "--label", `${label} (actual)`, join(tmp, "golden"), join(tmp, "actual")], { encoding: "utf8" });
  return r.stdout || `(diff unavailable) golden ${want.length}B vs actual ${got.length}B`;
};

let failed = 0;
for (const name of cases) {
  const result = await runReplay(join(dir, `${name}.jsonl`));
  invariants(name, result);
  const got = serialize(result);
  const goldenPath = join(dir, `${name}.golden.json`);
  if (update) { writeFileSync(goldenPath, got); console.log(`  ✎ ${name}: golden written`); continue; }
  if (!existsSync(goldenPath)) { console.log(`  ✗ ${name}: no golden (run with UPDATE_GOLDEN=1)`); failed++; continue; }
  const want = readFileSync(goldenPath, "utf8");
  if (want === got) { console.log(`  ✓ ${name}`); continue; }
  failed++;
  console.log(`  ✗ ${name}: output differs from golden\n${diffOf(want, got, name)}`);
}
if (failed) { console.log(`replay-golden: ${failed} case(s) failed`); process.exit(1); }
console.log(update ? "replay-golden: golden regenerated" : "replay-golden: all ok");
process.exit(0);
