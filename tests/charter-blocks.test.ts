// 宪章共享规矩块: 单源块在每份宪章里至多出现一次 (防再出现"同一条规矩在几个章里各抄一遍"),
// 各角色配方该带哪些块由角色决定; explainCharter 能报出选了哪些块 (等价 read_prompt --explain)。
import assert from "node:assert/strict";
import { renderCharter, explainCharter, type CharterArgs } from "../src/daemon/wizard.js";
import { CHARTER_BLOCKS as CB, charterBlockIds, type CharterBlockId } from "../src/daemon/charter-blocks.js";

const base: CharterArgs = {
  self: { name: "worker", address: "worker", description: "test role", cwd: "/workspace" },
  chat: "team", principal: "user:admin", inherited: false,
  siblings: [], memory: [], chatMemory: "", workspaceMemory: "", steward: false,
  stewardBudget: 4, lead: false, tiers: [],
};
const cases: Record<string, CharterArgs> = {
  executor: base,
  host: { ...base, steward: true },
  lead: { ...base, lead: true },
  ultra: { ...base, tier: "ultra" },
  me: { ...base, self: { ...base.self, kind: "me" } },
  hostLead: { ...base, steward: true, lead: true },
};
const count = (text: string, s: string): number => text.split(s).length - 1;
// 所有角色都带的 room 协议块
const SHARED: CharterBlockId[] = ["noRoute", "statusRule", "mustReply", "needRule", "deliveryFormat", "noRestate", "roomVisible", "topicComment"];
const expectBlocks = (name: string): CharterBlockId[] => {
  const out = [...SHARED];
  if (name === "host" || name === "lead" || name === "hostLead" || name === "me") out.push("fourQuestions", "ultraPairing", "jsonReply", "verifyEvidence");
  // host 的成本估算并进了「先判续篇还是新活」那条 (2026-12-31 宪章瘦身), 不再单挂 dispatchCost 块
  if (name === "lead" || name === "me") out.push("dispatchCost");
  return out;
};

for (const [name, a] of Object.entries(cases)) {
  const text = renderCharter(a);
  // 每个登记块至多出现一次 (单源不重复)
  for (const id of charterBlockIds) {
    const n = count(text, CB[id]);
    assert.ok(n <= 1, `${name}: 共享块 ${id} 在宪章里出现 ${n} 次 (应 ≤1)`);
  }
  // 该角色配方该带的块都在
  const want = expectBlocks(name);
  const got = explainCharter(a).blocks;
  for (const id of want) assert.ok(got.includes(id), `${name}: 缺共享块 ${id}`);
  for (const id of got) assert.ok(want.includes(id), `${name}: 不该带共享块 ${id}`);
  // 长句逐行查重: 同一行 (≥40 字) 不许在一份宪章里出现两次
  const seen = new Set<string>();
  for (const line of text.split("\n").map((l) => l.trim()).filter((l) => l.length >= 40)) {
    assert.ok(!seen.has(line), `${name}: 宪章里长句重复: ${line.slice(0, 60)}…`);
    seen.add(line);
  }
  // explain 自洽
  const ex = explainCharter(a);
  assert.equal(ex.chars, text.length);
  assert.equal(ex.sections.reduce((n, s) => n + s.chars + 1, -1), text.length, "各章字符数 + 分隔换行 = 全文");
}
console.log("charter-blocks ok");
