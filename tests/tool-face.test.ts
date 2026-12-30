// 受限会话的工具面电池 —— 对 tool-face.ts 里注册的**每一个** face 自动跑同一组断言。
// 新注册一个 face 就自动获得全套 (不用再写一遍「REPL 里能调什么」)。
import assert from "node:assert/strict";
import { GUIDE_DESC } from "../src/daemon/onboarding.js";
import { FACE_META_TOOLS, TOOL_FACES, faceOf, faceRefusal, faceTargetOf } from "../src/daemon/tool-face.js";
import { makeStewardGuard } from "../src/daemon/steward-guard.js";
import type { WizardRecord } from "../src/daemon/wizard.js";

/** 每个 face 一个能匹配它的记录 (新增 face 时在这里补一条)。 */
const REC_FOR: Record<string, () => WizardRecord> = {
  guide: () => ({ target: "chat:wrG#guide", name: "guide", description: GUIDE_DESC, bornAt: 1 }) as WizardRecord,
  monitor: () => ({ target: "chat:wrG#monitor", name: "mon", description: "", bornAt: 1, kind: "monitor" }) as WizardRecord,
};

// 注册表自检: 名字唯一、白名单非空、都能造出匹配的记录。
assert.ok(TOOL_FACES.length > 0);
assert.equal(new Set(TOOL_FACES.map((f) => f.name)).size, TOOL_FACES.length, "face 名字唯一");
for (const face of TOOL_FACES) {
  assert.ok(face.tools.size > 0, face.name + " 白名单不能为空");
  assert.ok(REC_FOR[face.name], face.name + " 缺测试记录 (REC_FOR)");
  assert.equal(faceOf(REC_FOR[face.name]!())?.name, face.name, face.name + " 的记录能被 match");
  assert.equal(faceRefusal(undefined, "Bash"), "", "没有记录 = 不受限");
  assert.equal(faceRefusal({ target: "chat:wrG", name: "x", description: "", bornAt: 1 } as WizardRecord, "Bash"), "", "没有 face = 不受限");
}

for (const face of TOOL_FACES) {
  const rec = REC_FOR[face.name]!();
  const tools = [...face.tools];
  const other = TOOL_FACES.find((f) => f.name !== face.name);
  const otherTool = other ? [...other.tools].find((t) => !face.tools.has(t)) : undefined;

  // ① 外层白名单: 裸名与 mcp__corps__ 前缀都放行。
  for (const t of tools) {
    assert.equal(faceRefusal(rec, t), "", face.name + " 外层放行 " + t);
    assert.equal(faceRefusal(rec, "mcp__corps__" + t), "", face.name + " 外层放行 mcp__corps__" + t);
  }

  // ② REPL 里调本 face 的白名单 → 放行 (含解构别名)。
  for (const t of tools) {
    assert.equal(faceRefusal(rec, "REPL", { code: "const r = await mcp.corps." + t + "({}); return r;" }), "", face.name + " REPL 放行 " + t);
  }
  assert.equal(faceRefusal(rec, "REPL", { code: "const { " + tools[0] + " } = mcp.corps; await " + tools[0] + "({});" }), "", face.name + " REPL 解构别名放行");

  // ③ REPL 里调别的 face 的工具 → 拒。
  if (otherTool) {
    assert.ok(faceRefusal(rec, "REPL", { code: "await mcp.corps." + otherTool + "({});" }).length > 0, face.name + " REPL 拒别的 face 工具 " + otherTool);
  }

  // ④ 认不出的调用 / new / import / 解析失败 / 无 toolInput → 拒 (fail-closed)。
  assert.ok(faceRefusal(rec, "REPL", { code: "await doSomething();" }).length > 0, face.name + " 认不出的调用拒");
  assert.ok(faceRefusal(rec, "REPL", { code: "await new Foo();" }).length > 0, face.name + " new 拒");
  assert.ok(faceRefusal(rec, "REPL", { code: "await import('fs');" }).length > 0, face.name + " import 拒");
  assert.ok(faceRefusal(rec, "REPL", { code: "await mcp.corps." + tools[0] + "({" }).length > 0, face.name + " 解析失败拒");
  assert.ok(faceRefusal(rec, "REPL").length > 0, face.name + " 无 toolInput 的 REPL 拒");
  assert.ok(faceRefusal(rec, "REPL", {}).length > 0, face.name + " 没有 code 的 REPL 拒");

  // ⑤ 非 REPL、非白名单 → 拒, 理由里点名那个工具。
  const bad = "Bash";
  const why = faceRefusal(rec, bad);
  assert.ok(why.length > 0, face.name + " 非白名单拒 " + bad);
  assert.ok(why.includes(bad), face.name + " 拒绝理由带工具名: " + why);
}

// ⑥ ToolSearch (2026-12-27): 受限会话的 corps 工具也是延迟加载的, 元调用放行 —— 与宪章
// 「看不到某个工具时先 ToolSearch」、steward-guard 的 FREE 同口径; 只认精确的内置名。
{
  assert.deepEqual([...FACE_META_TOOLS], ["ToolSearch"], "元调用白名单只有 ToolSearch");
  for (const face of TOOL_FACES) {
    const rec = REC_FOR[face.name]!();
    assert.equal(faceRefusal(rec, "ToolSearch", { query: "select:mcp__corps__room_activate" }), "", face.name + " 放行 ToolSearch");
    assert.ok(!face.tools.has("ToolSearch"), face.name + " 白名单本身不收 ToolSearch (它不是 corps 工具)");
    assert.ok(faceRefusal(rec, "mcp__evil__ToolSearch").length > 0, face.name + " 别家同名的 mcp 工具不算元调用");
    assert.ok(faceRefusal(rec, "ToolSearchX").length > 0, face.name + " 前缀相同的工具名不放行");
  }
  assert.equal(faceRefusal(undefined, "ToolSearch"), "", "没有记录照旧不受限");
  const guard = makeStewardGuard();
  assert.equal(guard({ sessionId: "s", turn: "t", toolName: "ToolSearch", toolInput: {}, budget: 0 }), undefined, "steward-guard 同样把 ToolSearch 当免费元调用");
}

// tools/list 认调用方: 新 pane 的 MCP 握手早于 attach (pane 未绑) 时回落 sessionId, 受限会话才拿得到 ROLE_TOOLS (room_activate / onboard_bind)。
{
  const bound = { "%1": "chat:wrG#old", "%9": "chat:wrG#monitor" } as Record<string, string>;
  const bySid = { sidM: "chat:wrG#monitor", sidG: "chat:wrG#guide", sidOld: "chat:wrG#old" } as Record<string, string>;
  const lookup = { byPane: (p: string) => bound[p], bySession: (s: string) => bySid[s] };
  assert.equal(faceTargetOf({ tmuxPane: "%77", sessionId: "sidM" }, lookup), "chat:wrG#monitor", "pane 未绑 → 回落 sessionId");
  assert.equal(faceTargetOf({ tmuxPane: "%1", sessionId: "sidM" }, lookup), "chat:wrG#old", "pane 已绑: pane 优先 (原生 /clear 后 sessionId 陈旧)");
  assert.equal(faceTargetOf({ sessionId: "sidG" }, lookup), "chat:wrG#guide", "只有 sessionId");
  assert.equal(faceTargetOf({ tmuxPane: " %9 " }, lookup), "chat:wrG#monitor", "pane 去空白");
  assert.equal(faceTargetOf({ tmuxPane: "%77", sessionId: "nope" }, lookup), "", "两边都认不出 = 空 (默认面)");
  assert.equal(faceTargetOf({}, lookup), "");
  // 端到端: 未绑 pane 的 monitor / 引导会话最终拿到的就是各自的白名单 (含 role 工具)。
  const recs: Record<string, WizardRecord> = { "chat:wrG#monitor": REC_FOR.monitor!(), "chat:wrG#guide": REC_FOR.guide!() };
  const toolsOf = (id: { tmuxPane?: string; sessionId?: string }) => faceOf(recs[faceTargetOf(id, lookup)])?.tools;
  assert.ok(toolsOf({ tmuxPane: "%77", sessionId: "sidM" })?.has("room_activate"), "新 pane 未绑的 monitor 仍拿到 room_activate");
  assert.ok(toolsOf({ tmuxPane: "%78", sessionId: "sidG" })?.has("onboard_bind"), "新 pane 未绑的引导仍拿到 onboard_bind");
}

console.log("tool-face ok: " + TOOL_FACES.map((f) => f.name + "(" + f.tools.size + ")").join(", "));
