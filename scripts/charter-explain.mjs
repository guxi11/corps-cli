#!/usr/bin/env node
// 宪章的 dry-render / explain (等价 risk skill read_prompt 的 --explain):
// 按角色用占位身份渲染一份宪章, 打印选了哪些共享块、各章字符数、总字数; --full 连正文一起打。
// 用法: node scripts/charter-explain.mjs [executor|host|lead|ultra|me] [--full]   (先 npm run build)
import { renderCharter, explainCharter } from "../dist/daemon/wizard.js";

const args = process.argv.slice(2);
const role = args.find((a) => !a.startsWith("-")) ?? "executor";
const full = args.includes("--full");
const base = {
  self: { name: "worker", address: "worker", description: "核实与修复", cwd: "/workspace" },
  chat: "team", principal: "chat:wrTEST", siblings: [], memory: [], chatMemory: "", workspaceMemory: "",
  steward: false, stewardBudget: 4, lead: false, tiers: ["light=haiku·low", "standard=sonnet·high"],
};
const cases = {
  executor: base,
  host: { ...base, steward: true },
  lead: { ...base, lead: true },
  ultra: { ...base, tier: "ultra" },
  me: { ...base, self: { ...base.self, kind: "me" } },
  "host-lead": { ...base, steward: true, lead: true },
};
const a = cases[role];
if (!a) { console.error("unknown role: " + role + " (executor|host|lead|ultra|me|host-lead)"); process.exit(2); }
const ex = explainCharter(a);
console.log(JSON.stringify({ role, chars: ex.chars, blocks: ex.blocks, sections: ex.sections }, null, 2));
if (full) console.log("\n" + renderCharter(a));
