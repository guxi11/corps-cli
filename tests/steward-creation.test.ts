import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { present } from "../src/mcp/output.js";

// Execute the production creation and handoff functions, stopping at the process boundary.
const extract = (file: string, start: string, end: string, name: string) => {
  const source = readFileSync(file, "utf8");
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert(a >= 0 && b > a);
  return ts.transpileModule(`${source.slice(a, b)}\nreturn ${name};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
};
const clear = extract("src/daemon/index.ts", "    const clearForHandoff = (target:", "    /** 交接自己", "clearForHandoff");
const handoff = extract("src/daemon/index.ts", "    const handoffSelf = async (self: string, brief: string):", "    http.register(\"POST /handoff\"", "handoffSelf");
// 新建会话的 spawn 规格 (router / steward 档位): 对真 startMirror 的行为用例见 tests/inject-gate.test.ts ④。
let recorded: { jsonlPath: string; model: string; effort: string } | undefined = { jsonlPath: "/old.jsonl", model: "gpt-6-luna", effort: "high" };
const restartEnv = {
  handoffAllowed: () => true,
  m: { sessionInfo: () => ({ ...recorded, cli: "codex", contextTokens: 123 }), getCwd: () => ({}), nativeClearSupport: async () => ({ ok: true }) },
  inPlaceClearRefusal: (why?: string) => why ?? "",
  handoffs: { self: (target: string, brief: string) => ({ ok: target === "user:test" && brief.length >= 40 }) },
};
const handoffSelf = new Function(...Object.keys(restartEnv), handoff)(...Object.values(restartEnv));
const handoffResult = await handoffSelf("user:test", "A sufficiently detailed handoff brief for this session.");
assert.equal(handoffResult.status, 200, "self handoff routes through the production handoff coordinator");
assert.equal(handoffResult.body.scheduled, true);
let cleared: unknown[] | undefined;
const clearArgs = {
  handoffAllowed: () => true,
  m: {
    sessionInfo: () => ({ sessionId: "sid-current" }),
    clearContext: (...args: unknown[]) => { cleared = args; return Promise.resolve({ ok: true }); },
  },
};
const clearForHandoff = new Function(...Object.keys(clearArgs), clear)(...Object.values(clearArgs));
const submitted = () => undefined;
assert.deepEqual(await clearForHandoff("user:test", { sid: "sid-current" }, submitted), { ok: true });
assert.equal(cleared?.[0], "user:test");
assert.equal(cleared?.[1], undefined);
assert.equal(cleared?.[2], submitted);
assert.equal((cleared?.[3] as () => boolean)(), true, "handoff clear rechecks permission");
const spawnResponse = present("spawn_wizard", { ok: true, name: "x", model: "m", tierNote: "legacy" }) as Record<string, unknown>;
assert.equal("tierNote" in spawnResponse, false, "spawn_wizard presentation omits the removed tierNote field");
assert.deepEqual(spawnResponse, { ok: true, name: "x", model: "m", said: "已起了 .x" }, "spawn_wizard presentation retains normal response fields");
console.log("Steward creation: creation model routing, handoff coordination, and spawn response presentation");
