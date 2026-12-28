// 飞书话题群容器的项目名 = 群标题: 优先级 + 缓存。
//   ① channelNameOf / channelNameOfBase: 人起的名 (wrc.channel.name) > 群标题 (能拿到) > 聊天名 (旧冻结标签 / 工作区目录基名) > 空 (人 a519e283.388)
//   ② createChannelTitles: 同步读 / 后台预热 / 失败不缓存、过 retryMs 再试 / TTL 过期重查
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConfigSchema } from "../src/shared/config.js";
import { bindChannelTitles, channelNameOf, channelNameOfBase } from "../src/daemon/channel-posts.js";
import { createChannelTitles } from "../src/daemon/channel-title.js";

const FC = "feishu:chat:oc_abc";
const cfgOf = (name: Record<string, string> = {}, chats: Record<string, string> = {}) =>
  ConfigSchema.parse({
    bot: { botId: "test", secret: "test" },
    daemon: { stateDir: join(tmpdir(), "channel-title-state") },
    wrc: { allowFrom: ["user:tester"], channel: { history: { enabled: false }, name } },
    defaultChat: "user:home",
    chats,
  });

// ① 优先级: 没有标题源 = 空; 有标题 = 标题; 人起的名盖过标题; 企微频道不受影响
assert.equal(channelNameOf(cfgOf(), FC), "", "都没有 = 空 (前端写「未命名话题群」, 不用 id 前缀)");
assert.equal(channelNameOf(cfgOf({}, { workspace: FC }), FC), "workspace", "拿不到群标题时退回 workspace 的项目名 (工作区目录基名自动填的聊天名)");
bindChannelTitles((id) => (id === FC ? "项目甲" : ""));
assert.equal(channelNameOf(cfgOf({}, { workspace: FC }), FC), "项目甲", "群标题 > 工作区项目名");
assert.equal(channelNameOf(cfgOf({ [FC]: "人起的名" }), FC), "人起的名", "wrc.channel.name 盖过群标题");
assert.equal(channelNameOfBase(cfgOf(), FC), "项目甲", "频道键 base 也读群标题");
assert.equal(channelNameOfBase(cfgOf(), "feishu:chat:oc_other"), "", "别的群没有标题 = 空");
assert.equal(channelNameOf(cfgOf({}, { "老名字": "chat:T1" }), "T1"), "老名字", "企微频道仍退回旧冻结标签");
bindChannelTitles(() => "");

// ② 缓存
let clock = 0, calls = 0, answer: string | undefined = undefined;
const flush = () => new Promise<void>((r) => setImmediate(r));
const titles = createChannelTitles(async () => { calls++; return answer; }, { now: () => clock, ttlMs: 1000, retryMs: 100 });
assert.equal(titles.get("a"), "", "没预热 = 空");
titles.warm(["a"]); await flush();
assert.equal(calls, 1);
assert.equal(titles.get("a"), "", "查不到不缓存");
clock = 50; titles.warm(["a"]); await flush();
assert.equal(calls, 1, "retryMs 内不重查");
clock = 150; answer = "标题"; titles.warm(["a"]); await flush();
assert.equal(calls, 2);
assert.equal(titles.get("a"), "标题", "查到后同步可读");
clock = 600; titles.warm(["a"]); await flush();
assert.equal(calls, 2, "TTL 内不重查");
clock = 1200; answer = "新标题"; titles.warm(["a"]); await flush();
assert.equal(calls, 3);
assert.equal(titles.get("a"), "新标题", "TTL 过期后重查");
const boom = createChannelTitles(async () => { throw new Error("net"); });
boom.warm(["x"]); await flush();
assert.equal(boom.get("x"), "", "查询抛错 = 当没查到, 不冒泡");

console.log("channel-title.test: ok");
