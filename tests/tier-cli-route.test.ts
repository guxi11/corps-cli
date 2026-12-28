import assert from "node:assert/strict";
import { ConfigSchema } from "../src/shared/config.js";
import { pickTier, tierOfModel } from "../src/shared/model-tiers.js";

const bot = { botId: "test", secret: "test" };
const routedCfg = ConfigSchema.parse({
  bot,
  models: { backends: { claude: { tiers: { standard: { model: "deepseek-flash[1m]", effort: "high", cli: "tclaude" } } } } },
});
const plain = ConfigSchema.parse({ bot });

// 向后兼容: 没写 cli 字段 = 行为不变 (后端取 defaultCli, via.cli = config)
for (const t of ["mini", "light", "standard", "hard", "ultra"]) {
  const p = pickTier(plain, t, {});
  assert(p.ok);
  assert.equal(p.cli, "claude");
  assert.equal(p.via.cli, "config");
}

// 只有 standard 改道, 其余档位仍是 claude
const std = pickTier(routedCfg, "standard", {});
assert(std.ok);
assert.equal(std.cli, "tclaude");
assert.equal(std.model, "deepseek-flash[1m]");
assert.equal(std.effort, "high");
assert.equal(std.via.cli, "tier");
for (const t of ["mini", "light", "hard", "ultra"]) {
  const p = pickTier(routedCfg, t, {});
  assert(p.ok);
  assert.equal(p.cli, "claude", `${t} 不受影响`);
}
// 不带档位 (没点名 tier) 不改道
const none = pickTier(routedCfg, undefined, {});
assert(none.ok);
assert.equal(none.cli, "claude");

// 显式后端 (clone 的 forkBackend / 领主 / monitor 的当前后端) 不被档位改道, 也不吃路由行的 model
const forked = pickTier(routedCfg, "standard", {}, "claude");
assert(forked.ok);
assert.equal(forked.cli, "claude");
assert.equal(forked.via.cli, "config");
// 显式 model / effort 仍压过档位, cli 仍按档位走
const explicit = pickTier(routedCfg, "standard", { model: "x", effort: "low" });
assert(explicit.ok);
assert.equal(explicit.cli, "tclaude");
assert.equal(explicit.model, "x");
assert.equal(explicit.effort, "low");

// cli 写成默认后端自己 = 不算改道
const self = ConfigSchema.parse({ bot, models: { backends: { claude: { tiers: { standard: { model: "sonnet", cli: "claude" } } } } } });
const sp = pickTier(self, "standard", {});
assert(sp.ok);
assert.equal(sp.cli, "claude");
assert.equal(sp.via.cli, "config");

// defaultCli 换成 codex: 路由行读的是 codex 自己的档位表, claude 表里的 cli 字段不串
const codexDefault = ConfigSchema.parse({ bot, wrc: { defaultCli: "codex" }, models: { backends: { claude: { tiers: { standard: { model: "m", cli: "tclaude" } } } } } });
const cp = pickTier(codexDefault, "standard", {});
assert(cp.ok);
assert.equal(cp.cli, "codex");

// 非法 cli 名拒绝
assert.throws(() => ConfigSchema.parse({ bot, models: { backends: { claude: { tiers: { standard: { cli: "nope" } } } } } }));

// 反查: 路由出去的成员 (tclaude · deepseek-flash) 能认回 standard, 不被清成未知
const probe = tierOfModel(routedCfg, "tclaude", "deepseek-flash[1m]", "high", "standard");
assert.equal(probe.tier, "standard");
assert.equal(probe.exact, true);
// 没有路由时 tclaude 的 deepseek 模型反查不出 (表外) —— 原行为
assert.equal(tierOfModel(plain, "tclaude", "deepseek-flash", "high").tier, undefined);
// claude pane 上跑 sonnet·medium: 落到仍是 sonnet 的 light 档, 不会被路由行吞掉
assert.equal(tierOfModel(routedCfg, "claude", "sonnet", "medium").tier, "light");

console.log("tier→cli routing passed");
