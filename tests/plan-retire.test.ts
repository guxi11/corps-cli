// plan → duty 统一的一次性迁移: 未结束的 plan 通知 owner, 账本改名 .retired, 幂等。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldLegacyPlans, retireNotice, retirePlanJournal, unfinishedLegacyPlans } from "../src/daemon/plan-retire.js";

const plan = (id: string, state: string, tasks: object[]) => ({ id, owner: "chat:a#Olive", title: "T-" + id, state, tasks });
const line = (op: string, p: object) => JSON.stringify({ op, plan: p });
const journal = [
  line("create", plan("p1", "active", [{ id: "a", title: "第一步", status: "completed", dependsOn: [] }, { id: "b", title: "第二步", status: "pending", dependsOn: ["a"], executor: "Jack" }])),
  line("update", plan("p1", "paused", [{ id: "a", title: "第一步", status: "completed", dependsOn: [] }, { id: "b", title: "第二步", status: "pending", dependsOn: ["a"], executor: "Jack" }])),
  line("create", plan("p2", "active", [{ id: "x", title: "x", status: "pending", dependsOn: [] }])),
  line("update", plan("p2", "completed", [{ id: "x", title: "x", status: "completed", dependsOn: [] }])),
  "{坏行",
  "",
].join("\n");

// 折叠: 每个 plan 取最新一版; 坏行跳过; 只留 active / paused
assert.equal(foldLegacyPlans(journal).length, 2);
assert.deepEqual(unfinishedLegacyPlans(journal).map((p) => [p.id, p.state]), [["p1", "paused"]]);

// 通知正文: 只列没做完的步, 带前置 / 执行者, 指向新写法
const text = retireNotice(unfinishedLegacyPlans(journal)[0]!);
assert.match(text, /剩 1\/2 步/);
assert.match(text, /- \[待做\] b: 第二步 \(前置 a\) \(执行者 Jack\)/);
assert.ok(!text.includes("第一步"), "已完成的步不列");
assert.match(text, /plan_create\(\{steps/);

// IO: 触发一次、改名 .retired、重跑不再触发
const dir = mkdtempSync(join(tmpdir(), "plan-retire-"));
const file = join(dir, "plans.jsonl");
writeFileSync(file, journal);
const fired: Array<[string, string]> = [];
const log = { info: () => {}, warn: () => {} };
retirePlanJournal(file, (owner, _t, ext) => fired.push([owner, ext]), log);
assert.deepEqual(fired, [["chat:a#Olive", "plan-retire:p1"]]);
assert.ok(!existsSync(file) && existsSync(file + ".retired"), "改名不删");
retirePlanJournal(file, (o, _t, e) => fired.push([o, e]), log);
assert.equal(fired.length, 1, "幂等");

console.log("plan-retire ok");
