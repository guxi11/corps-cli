// MirrorBridge 窄视图 (daemon/session/views.ts, 设计步骤 7): 键表与真 startMirror 返回的对象一一对应。
// 类型层的完整性守卫 (`_complete`) 只管「接口有、键表没有」; 这里补它管不到的三件事, 全对着运行时的真对象:
//   ① 同一个成员不在两个视图里 (类型层查不出重复);
//   ② 键表里每个名字真是 bridge 上的成员 (类型层的 `Unknown` 管编译期, 这里管「接口声明了但实现漏了」);
//   ③ bridge 上的每个成员都归了某个视图 (实现多出来的成员, 接口没声明它也会在这里被抓)。
// 运行: npx tsx tests/bridge-views.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { installFakeTmux } from "./support/fake-tmux.js";
import { ConfigSchema } from "../src/shared/config.js";
import { bindCliBackends } from "../src/shared/cli-backends.js";
import type { MirrorPorts } from "../src/daemon/session/ensure-pane.js";

installFakeTmux();
const { loadMirrorStore } = await import("../src/daemon/mirror-store.js");
const { startMirror } = await import("../src/daemon/mirror-bridge.js");
const approvalFlows = await import("../src/daemon/approval.js");
const { NO_IDENTITY } = await import("../src/daemon/session/types.js");
const { VIEW_KEYS } = await import("../src/daemon/session/views.js");
const { inboundViewOf } = await import("../src/daemon/inbound.js");

const root = mkdtempSync(join(tmpdir(), "bridge-views-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(root, "state") },
  wrc: { allowFrom: ["user:tester"], cwd: root },
});
bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
const transport = { id: "feishu", caps: { placeholder: { windowMs: 0 } }, owns: () => true } as never;
const registry = { of: () => transport, byId: () => transport, send: async () => ({ ok: true }), sendCard: async () => ({ ok: true }) };
const ports = { probePane: (async () => ({ state: "none" })) as never, spawnTmuxClaude: (async () => ({ ok: false })) as never, inject: (async () => ({ ok: true })) as never } as MirrorPorts;
const bridge = startMirror({ cfg, log: pino({ level: "silent" }), transports: registry as never, store: loadMirrorStore(join(root, "store.json")), approvalFlows, identity: NO_IDENTITY, ports } as never);

const all = Object.values(VIEW_KEYS).flat() as string[];
const real = Object.keys(bridge);

// ① 无重复
const dup = all.filter((k, i) => all.indexOf(k) !== i);
assert.deepEqual(dup, [], `成员只归一个视图, 重复: ${dup.join(", ")}`);
// ② 键表里的名字都是真成员
const ghost = all.filter((k) => !(k in bridge));
assert.deepEqual(ghost, [], `键表里有 bridge 上不存在的成员: ${ghost.join(", ")}`);
// ③ bridge 上的成员都归了视图
const orphan = real.filter((k) => !all.includes(k));
assert.deepEqual(orphan, [], `bridge 上有成员没归任何视图 (去 views.ts 的 VIEW_KEYS 里补): ${orphan.join(", ")}`);
assert.equal(all.length, real.length, "键表总数 = bridge 成员总数");
console.log(`  ✓ ${real.length} 个成员, 7 个视图: 无重复 / 无幽灵 / 无孤儿`);

// ④ inbound 的 14 项窄视图仍是同一批函数引用 (视图只是类型, 不包一层)
const inb = inboundViewOf(bridge) as Record<string, unknown>;
assert.equal(Object.keys(inb).length, 14);
assert.ok(Object.entries(inb).every(([k, v]) => v === (bridge as unknown as Record<string, unknown>)[k]), "inbound 视图里每项就是 bridge 上同一个函数");
console.log("  ✓ inboundViewOf: 14 项, 与 bridge 同一引用");

bridge.shutdown();
console.log("bridge-views: all ok");
process.exit(0);
