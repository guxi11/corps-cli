// 锚点索引 (anchorIndex / identityWorkspaceIndex) 与逐个 anchorOf / identityWorkspaceOf 结果一致:
// target === identity 优先, 否则 bornAt 最早, 同分取表序在前; 有领主时工作区取领主行。
import assert from "node:assert/strict";
import { anchorIndex, anchorOf, identityOf, identityWorkspaceIndex, identityWorkspaceOf, type WizardRecord, type WizardStore } from "../src/daemon/wizard.js";

// 确定性伪随机 (LCG): 失败可复现。
let seed = 42;
const rnd = (n: number): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n);

const IDS = ["chat:a", "chat:b", "chat:c", "chat:d", "chat:e"];
const rows: WizardRecord[] = Array.from({ length: 400 }, (_, i) => {
  const identity = IDS[rnd(IDS.length)]!;
  // 约 1/8 的记录 target 就是 identity (锚点优先); 同一 target 只出现一次 (表的键)。
  const target = rnd(8) === 0 && i < 40 ? `${identity}` : `${identity}#s${i}`;
  return {
    target, identity, name: `n${i}`, description: "", memory: [], bornAt: rnd(20), // 小值域: 大量 bornAt 同分, 考验「表序在前」
    ...(rnd(3) ? { workspace: `/w/${i}` } : {}),
  } as WizardRecord;
}).filter((w, i, a) => a.findIndex((x) => x.target === w.target) === i);
// 没写 identity 的旧记录: identityOf 回落 target。
rows.push({ target: "chat:legacy", name: "old", description: "", memory: [], bornAt: 3, workspace: "/legacy" } as WizardRecord);

const byTarget = new Map(rows.map((w) => [w.target, w] as const));
const classes = new Map([["chat:c", { id: "chat:c", name: "Lord", role: "steward", workspace: "/lord" }]]);
const store = {
  all: () => rows.slice(),
  get: (t: string) => byTarget.get(t),
  classes: { get: (id: string) => classes.get(id) },
} as unknown as WizardStore;

const idx = anchorIndex(rows);
for (const id of [...IDS, "chat:legacy", "chat:none"]) {
  assert.equal(idx.get(id)?.target, anchorOf(store, id)?.target, `anchor(${id})`);
}
assert.equal(idx.size, new Set(rows.map(identityOf)).size, "每个身份恰一条");

const ws = identityWorkspaceIndex(store);
for (const w of [...rows, { target: "chat:missing" } as WizardRecord]) {
  assert.equal(ws(w.target), identityWorkspaceOf(store, w.target), `workspace(${w.target})`);
}
assert.equal(ws(rows.find((w) => identityOf(w) === "chat:c")!.target), "/lord", "有领主取领主工作区");
assert.equal(identityWorkspaceIndex(undefined)("chat:a"), "", "无名册 → 空串");
console.log("anchor-index: ok");
