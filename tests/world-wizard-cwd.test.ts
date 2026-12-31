// world 快照的 wizard cwd: live 的 pane 目录优先, 冷记录回落 workspace (领地名靠它, 不能退回分身名)。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { snapshotWizardCwd } from "../src/shared/world.js";

assert.equal(snapshotWizardCwd("/Users/zyy/develop/Guxi11/cc-wecom", undefined), "/Users/zyy/develop/Guxi11/cc-wecom", "live cwd 原样用");
assert.equal(snapshotWizardCwd("", "/repo/cc-wecom", undefined), "/repo/cc-wecom", "冷记录无 live cwd → 回落 workspace");
assert.equal(snapshotWizardCwd(undefined, "/repo/cc-wecom", undefined), "/repo/cc-wecom", "undefined 同一路回落");
assert.equal(snapshotWizardCwd("  ", "/repo/cc-wecom", undefined), "/repo/cc-wecom", "空白 cwd 也回落");
assert.equal(snapshotWizardCwd("", "", undefined), "", "无 workspace 时仍为空");
assert.equal(snapshotWizardCwd(undefined, undefined, undefined), "", "全都没有 → 空串");
assert.equal(snapshotWizardCwd("/live", "/identity", "/record"), "/live", "live 优先于 workspace");

const idx = readFileSync(new URL("../src/daemon/index.ts", import.meta.url), "utf8");
assert.match(idx, /const workspaceOf = identityWorkspaceIndex\(wizards\);/, "一次采集建一份锚点索引");
assert.match(idx, /cwd: snapshotWizardCwd\(p\.cwd, workspaceOf\(p\.target\), w\?\.workspace\)/, "live 分支走回落");
assert.match(idx, /cwd: snapshotWizardCwd\(workspaceOf\(w\.target\), w\.workspace\), model:/, "cold 分支走回落");
console.log("world-wizard-cwd: ok");
