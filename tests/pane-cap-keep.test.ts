// pane 上限的保护口径 (wrc.mirror.overflowKeep): cacheTtl = 只留 prompt cache 还热的; 缺省 reaper 行为 (24h) 不变。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createReaper } from "../src/daemon/session/reap.js";
import { createSessionTable } from "../src/daemon/session/table.js";
import { ConfigSchema } from "../src/shared/config.js";

const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" } });
assert.equal(cfg.wrc.mirror.overflowKeep, "cacheTtl", "默认按 cache TTL 回收");
assert.equal(ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { mirror: { overflowKeep: "recentTalk" } } }).wrc.mirror.overflowKeep, "recentTalk", "旧行为可切回");
assert.match(readFileSync(new URL("../src/shared/config.ts", import.meta.url), "utf8"), /overflowKeep: hot\(/, "热生效");

const MIN = 60_000;
const store = { get: () => undefined, all: () => ({}), drop: () => {} } as never;
const table = createSessionTable(store);
const targets = ["t-cold", "t-warm", "t-hour"];
for (const t of targets) table.byTarget.set(t, { target: t, sessionId: `sid-${t}`, jsonlPath: `/p/${t}.jsonl` } as never);
// 空闲分钟: t-cold 30 分 (5min TTL 已凉), t-warm 2 分 (5min TTL 内), t-hour 30 分 (但按 1h TTL 写, 还热)
const ageMin: Record<string, number> = { "t-cold": 30, "t-warm": 2, "t-hour": 30 };
const detached: string[] = [];
const mk = () => createReaper(table, {
  cfg, log: { info: () => {}, warn: () => {} } as never, store,
  seenAt: new Map(), transcriptActiveAt: (t: string) => Date.now() - (ageMin[t] ?? 0) * MIN, spawningPanes: new Set<string>(),
  detach: (a: { target: string }, why: string) => { detached.push(`${a.target}:${why}`); },
  paneSnapshot: async () => ({ rows: targets.map((t, i) => [`%${i}`, "", "", String(i)]), watchedBy: new Map(targets.map((_, i) => [`%${i}`, false])) }),
  putDownPane: async () => undefined,
  allTargets: () => targets, paneOf: (t: string) => `%${targets.indexOf(t)}`,
} as never);
const ttl = (_t: string, jsonl: string): number => (jsonl.includes("t-hour") ? 3600_000 : 300_000);

let r = await mk().reapOverflow(1, undefined, { keepMs: ttl });
assert.deepEqual(r.reaped, ["t-cold"], "缓存凉了 (30min > 5min TTL) 的收; 热的 (2min / 按 1h 写的 30min) 宁可超上限");
assert.ok(r.skipped["t-warm"]?.startsWith("recent (<5min)"), `warm 记成 recent: ${r.skipped["t-warm"]}`);
assert.ok(r.skipped["t-hour"]?.startsWith("recent (<1h)"), `1h TTL 的 30min 仍热: ${r.skipped["t-hour"]}`);
assert.deepEqual(detached, ["t-cold:pane cap"], "只收 pane 并 detach 被收的, 另两个不动");

detached.length = 0;
r = await mk().reapOverflow(1, undefined, { keepMs: () => 300_000 });
assert.deepEqual(r.reaped.sort(), ["t-cold", "t-hour"].sort(), "全按 5min: 两个超过的都收, 直到 over=0 为止 (3 个活 → 上限 1 → 收 2 个, warm 受保护)");

// 不传 opts = 旧行为: 24h 内的一个都不收
detached.length = 0;
r = await mk().reapOverflow(1);
assert.deepEqual(r.reaped, [], "缺省 24h 窗口: 30 分钟前说过话的都不收");

// veto 仍然生效 (duty in hand 等)
r = await mk().reapOverflow(1, (t) => (t === "t-cold" ? "duty in hand" : undefined), { keepMs: ttl });
assert.deepEqual(r.reaped, [], "被否决的不收, 其余都还热");
assert.equal(r.skipped["t-cold"], "duty in hand");
console.log("pane-cap-keep ok");
