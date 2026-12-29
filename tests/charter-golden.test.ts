// 宪章 golden 快照: 按角色 × 关键出生标志锁整份正文, 改宪章时一眼看 diff。
// 重新生成: UPDATE_CHARTER_GOLDEN=1 npx tsx tests/charter-golden.test.ts
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderCharter, explainCharter, type CharterArgs } from "../src/daemon/wizard.js";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "golden", "charter");
const base: CharterArgs = {
  self: { name: "worker", address: "worker", description: "核实与修复", cwd: "/workspace" },
  chat: "team", principal: "chat:wrTEST",
  siblings: [{ name: "helper", address: "helper", description: "跑腿" }],
  memory: ["记住的一条"], chatMemory: "", workspaceMemory: "", steward: false,
  stewardBudget: 4, lead: false, tiers: ["light=haiku·low", "standard=sonnet·high"],
};
const cases: Record<string, CharterArgs> = {
  executor: base,
  host: { ...base, steward: true },
  lead: { ...base, lead: true },
  ultra: { ...base, tier: "ultra" },
  me: { ...base, self: { ...base.self, kind: "me" } },
  "host-lead": { ...base, steward: true, lead: true },
};
const update = process.env.UPDATE_CHARTER_GOLDEN === "1";
for (const [name, a] of Object.entries(cases)) {
  const file = join(dir, name + ".txt");
  const got = renderCharter(a) + "\n";
  if (update || !existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, got);
    continue;
  }
  assert.equal(got, readFileSync(file, "utf8"), `${name} 宪章与 golden 不一致 — 改宪章后跑 UPDATE_CHARTER_GOLDEN=1 重新生成并看 diff`);
  assert.ok(explainCharter(a).blocks.length > 0);
}
console.log("charter-golden ok");
