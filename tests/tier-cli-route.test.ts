import assert from "node:assert/strict";
import { ConfigSchema, tiersForBackend } from "../src/shared/config.js";
import { pickTier, pickRouter, tierOfModel } from "../src/shared/model-tiers.js";

const bot = { botId: "test", secret: "test" };
const route = { cli: "tclaude", model: "deepseek-flash[1m]" };
const routedCfg = ConfigSchema.parse({
  bot,
  models: { router: "light", backends: { claude: { tiers: { light: { model: "sonnet", effort: "medium", route } } } } },
});
const plain = ConfigSchema.parse({ bot });

// 向后兼容: 没写 route = 行为不变 (后端取 defaultCli, via.cli = config)
for (const t of ["mini", "light", "standard", "hard", "ultra"]) {
  const p = pickTier(plain, t, {});
  assert(p.ok);
  assert.equal(p.cli, "claude");
  assert.equal(p.via.cli, "config");
}

// 只有 light 改道; model 用 route 的, effort 省略 = 沿用本档
const light = pickTier(routedCfg, "light", {});
assert(light.ok);
assert.equal(light.cli, "tclaude");
assert.equal(light.model, "deepseek-flash[1m]");
assert.equal(light.effort, "medium");
assert.equal(light.via.cli, "tier");
for (const t of ["mini", "standard", "hard", "ultra"]) {
  const p = pickTier(routedCfg, t, {});
  assert(p.ok);
  assert.equal(p.cli, "claude", `${t} 不受影响`);
}
// route.effort 压过本档 effort
const eff = ConfigSchema.parse({ bot, models: { backends: { claude: { tiers: { light: { model: "sonnet", effort: "medium", route: { ...route, effort: "high" } } } } } } });
const ep = pickTier(eff, "light", {});
assert(ep.ok);
assert.equal(ep.effort, "high");
// 不带档位不改道
const none = pickTier(routedCfg, undefined, {});
assert(none.ok);
assert.equal(none.cli, "claude");

// 关键: 领主 (router=light) / clone 点名了后端 —— 读的是 light 档的原生 sonnet, 绝不吃路由的 deepseek 模型名
const steward = pickRouter(routedCfg, "claude");
assert(steward.ok);
assert.equal(steward.cli, "claude");
assert.equal(steward.model, "sonnet");
assert.equal(steward.via.cli, "config");
const forked = pickTier(routedCfg, "light", {}, "claude");
assert(forked.ok);
assert.equal(forked.cli, "claude");
assert.equal(forked.model, "sonnet");
assert.equal(tiersForBackend(routedCfg, "claude").light.model, "sonnet", "档位表本身的原生值不被路由覆盖");

// 显式 model / effort 仍压过路由, cli 仍按路由走
const explicit = pickTier(routedCfg, "light", { model: "x", effort: "low" });
assert(explicit.ok);
assert.equal(explicit.cli, "tclaude");
assert.equal(explicit.model, "x");
assert.equal(explicit.effort, "low");

// route.cli 写成默认后端自己 = 不算改道
const self = ConfigSchema.parse({ bot, models: { backends: { claude: { tiers: { light: { model: "sonnet", route: { cli: "claude", model: "opus" } } } } } } });
const sp = pickTier(self, "light", {});
assert(sp.ok);
assert.equal(sp.cli, "claude");
assert.equal(sp.model, "sonnet");
assert.equal(sp.via.cli, "config");

// defaultCli 换成 codex: 读 codex 自己的档位表, claude 表里的 route 不串
const codexDefault = ConfigSchema.parse({ bot, wrc: { defaultCli: "codex" }, models: { backends: { claude: { tiers: { light: { model: "m", route } } } } } });
const cp = pickTier(codexDefault, "light", {});
assert(cp.ok);
assert.equal(cp.cli, "codex");

// 非法 cli 名拒绝
assert.throws(() => ConfigSchema.parse({ bot, models: { backends: { claude: { tiers: { light: { route: { cli: "nope" } } } } } } }));

// 反查: 路由出去的成员 (tclaude · deepseek-flash) 认回 light, 不被清成未知
const probe = tierOfModel(routedCfg, "tclaude", "deepseek-flash[1m]", "medium", "light");
assert.equal(probe.tier, "light");
assert.equal(probe.exact, true);
assert.equal(tierOfModel(plain, "tclaude", "deepseek-flash", "high").tier, undefined);
// claude pane 上的 sonnet 仍按 claude 自己的表落档 (不被 route 吞)
assert.equal(tierOfModel(routedCfg, "claude", "sonnet", "medium").tier, "light");

console.log("tier route passed");
