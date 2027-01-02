import assert from "node:assert/strict";
import { demoteHeadings, explainCharter, renderCharter, renderLeadPlaybook, renderRoster, type CharterArgs, type RosterRow } from "../src/daemon/wizard.js";
import { CHARTER_MEMORY_MAX, clipForCharter, memoryOverflow, overflowNotice } from "../src/daemon/wizard-memory.js";

const base: CharterArgs = {
  self: { name: "worker", address: "worker", description: "test role", cwd: "/workspace" },
  chat: "team", principal: "user:admin", inherited: false,
  memory: [], chatMemory: "", workspaceMemory: "", steward: false,
  stewardBudget: 4, lead: false, tiers: [],
};

const hasHeading = (text: string, heading: string) => text.split("\n").includes(heading);
const chapter = (text: string, heading: string) => {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `missing chapter ${heading}`);
  const next = text.indexOf("\n## ", start + heading.length);
  return text.slice(start, next < 0 ? undefined : next);
};
const charter = renderCharter(base);
const host = renderCharter({ ...base, steward: true });
const lead = renderCharter({ ...base, lead: true });
const ultra = renderCharter({ ...base, tier: "ultra" });
assert.match(charter, /worker/);
assert.match(charter, /user:admin/);
assert.match(charter, /\/workspace/);
for (const stale of ["开工前先问", "默认兜底目录", "keep:true"]) {
  assert.ok(!charter.includes(stale), `charter must not mention retired workspace-question flow: ${stale}`);
}
for (const retired of ["tell_peer", "read_chat", "chat_members", "顶层模式", "严格模式", "RESULT:", "public:true"]) {
  assert.ok(!charter.includes(retired), `charter must not mention retired routing: ${retired}`);
}
assert.match(host, /room\(\{with:\[…\], title\}\)/, "charter: 开 room 要给 title (写它在干什么)");
for (const tool of ["wizard_roster", "chat_ask", "chat_reply", "chat_say", "`room`", "room_read"]) {
  assert.ok(charter.includes(tool), `charter must advertise ${tool}`);
}
// 何时交接由 daemon 越线时随注入带 reminder (见 handoff-nudge.test.ts), 宪章不再讲
for (const stale of ["handoffSuggested", "交接不是压缩", "200k"]) {
  assert.ok(!charter.includes(stale), `charter must not carry handoff timing guidance: ${stale}`);
}
// 角色切片: 普通成员 (executor) 只拿执行章 + room 协议, 派活方规矩与派活工具不进它的宪章;
// host / lead 各自带自己的章与工具面。
assert.ok(hasHeading(charter, "## 我是执行者 (普通成员)"), "普通成员带执行章");
assert.ok(!hasHeading(charter, "## 怎么干活: 编排"), "普通成员不带通用编排章 (写给派活方)");
assert.ok(!hasHeading(charter, "## 我是这个 room 的 host (L1)"), "普通成员不带 host 章");
assert.ok(!hasHeading(charter, "## 我是这件活的 lead"), "普通成员不带 lead 章");
assert.ok(!charter.includes("建 ultra 时必须同时拉一个 standard"), "普通成员不带 ultra 配对规则");
for (const tool of ["plan_create", "room({room, title, notice})", "room_bind", "room_unbind"]) {
  assert.ok(!charter.includes(tool), `executor charter must not advertise dispatch/host tool: ${tool}`);
}
// 命令面简化 (2026-12-29): 派活只剩 chat_ask / spawn 两个动词; 摘牌的旧名不进任何宪章 (别名只为缓存了旧表的 pane)。
for (const text of [charter, lead, host, ultra])
  for (const retired of ["delegate", "route_candidates", "spawn_wizard", "clone_wizard", "`notify`",
    // 命令面二期 (2026-12-30): 并进别的工具的旧名同样不进宪章。
    "room_approve", "room_name", "room_invite", "room_join", "room_members", "room_search", "read_channel", "room_duty_cancel",
    "send_file", "room_open", "set_workspace", "wizard_identity", "cancel_task", "config_get", "config_set",
    // 摘牌 (人 2026-12-30)。
    "room_watch", "room_bind", "room_unbind", "user_name_set"])
    assert.ok(!text.includes(retired), `charter must not advertise retired tool: ${retired}`);
for (const tool of ["spawn", "chat_ask", "plan_create"]) {
  assert.ok(lead.includes(tool), `lead charter must advertise dispatch tool: ${tool}`);
  assert.ok(host.includes(tool), `host charter must advertise dispatch tool: ${tool}`);
}
for (const tool of ["room({room, title, notice})"]) {
  assert.ok(host.includes(tool), `host charter must advertise host tool: ${tool}`);
  assert.ok(!lead.includes(tool), `lead charter must not advertise host tool: ${tool}`);
}
assert.ok(!hasHeading(host, "## 怎么干活: 编排"), "host 已由 steward 检查单覆盖, 不再带通用编排章");
assert.ok(hasHeading(host, "## 我是这个 room 的 host (L1)"));
assert.ok(charter.includes("ARTIFACT:"), "charter must mention ARTIFACT:");
assert.ok(!charter.includes("wait_peer"), "charter must not name the retired wait_peer tool");
// 频道改造 (docs/design/channel-topic-rooms.md): 频道没有 room, 每个帖子一个 room, 回话 = 评论根帖;
// 要开新帖 = chat_say 到 chat:<topic_id> (宪章只写何时用, 机制在 chat_say 的工具描述里)。
assert.ok(charter.includes("每个帖子一个 room"), "charter: 频道 = 每个帖子一个 room");
assert.ok(charter.includes("chat_say") && charter.includes("chat:<topic_id>") && charter.includes("开新帖"), "charter: 开新帖 = chat_say 频道 id");
assert.ok(!charter.includes("没有「发新帖」"), "charter: 不再说没有发新帖这个动作");
assert.ok(charter.includes("评论回**根帖**"), "charter: 帖子 room 是评论区");

const codingChapter = chapter(lead, "## 怎么干活: 编排");
assert.ok(codingChapter.includes("**Coding 默认编排**"));
for (const fragment of ["四问全过才 light", "拿不准 standard", 'tier:"light"', "不递归派 coder"])
  assert.ok(codingChapter.includes(fragment), `coding light-default contract must include ${fragment}`);
// 回包是 JSON 文本, 不是对象 —— 不写这一句, 模型就会 `d.name` 读到 undefined, 群里写出「已经交给 .undefined」。
// 派活不复述人的原话 (2026-11-25 人报): 接活者同在这个 room 就只写补充, 要指就写消息 id。
for (const fragment of ["多步的活默认开一个跟进 room", "只有需要人和执行者直接对话", "不提前合并或宣告完成", "不守着、不轮询 `peek_peer`", "不复述人的原话", "那条消息 id",
  // 回包是 JSON 文本, 不是对象 —— 不写这一句, 模型就会 `d.name` 读到 undefined, 群里写出「已经交给 .undefined」。
  "工具回包是 JSON 文本, 不是对象", "已经交给 .undefined", "派活回包里的 `said`"])
  assert.ok(codingChapter.includes(fragment), `orchestration contract must include ${fragment}`);

// worktree 并行 (docs/design/worktree-parallel.md): 宪章只写「何时用 + 谁合并」, 机制在 spawn 的 cwd 描述里。
for (const fragment of ["一个节点一个 worktree", "spawn({cwd, text})", "scripts/integrate.mjs", "全绿才 `--land`", "不 push、不碰主工作区"])
  assert.ok(codingChapter.includes(fragment), `worktree guidance must include ${fragment}`);

// ultra 档硬约束 (2026-12-15): ultra 只做策略判断与关键决策, 禁止亲自 push / 做简单机械活;
// 建 ultra 时必须同时拉一个 standard 进同一 room 承担执行 —— 派活方 (lead 编排 / host 检查单)
// 的宪章带这条; ultra 自己的宪章另有一节专属硬约束 (CharterArgs.tier === "ultra")。
const ULTRA_HEADING = "## 我是 ultra 档: 只做策略判断与关键决策 (硬约束)";
for (const fragment of ["ultra 档只做策略判断", "建 ultra 时必须同时拉一个 standard", "spawn({tier:\"standard\", room, text})", "ultra 禁止亲自 push", "禁止自己做简单 / 机械的活"])
  assert.ok(codingChapter.includes(fragment), `ultra pairing rule must be in lead orchestration: ${fragment}`);
for (const fragment of ["建 ultra 时必须同时拉一个 standard", "ultra 禁止亲自 push"])
  assert.ok(chapter(host, "## 我是这个 room 的 host (L1)").includes(fragment), `ultra pairing rule must be in host contract: ${fragment}`);
assert.ok(!hasHeading(charter, ULTRA_HEADING), "非 ultra 档不带 ultra 专属章");
assert.ok(!hasHeading(renderCharter({ ...base, tier: "standard" }), ULTRA_HEADING), "standard 不带 ultra 专属章");
assert.ok(!hasHeading(renderCharter({ ...base, tier: "hard" }), ULTRA_HEADING), "hard 不带 ultra 专属章");
assert.ok(hasHeading(ultra, ULTRA_HEADING), "ultra 档宪章带专属硬约束章");
assert.ok(!hasHeading(ultra, "## 我是执行者 (普通成员)"), "ultra 不带执行章 (不叫它亲手干活)");
assert.ok(!hasHeading(ultra, "## 怎么干活: 编排"), "ultra 的硬约束只出现一次 (编排里那条配对规则不重复)");
const ultraChapter = chapter(ultra, ULTRA_HEADING);
for (const fragment of ["禁止亲自执行", "不亲自 push", "不做简单 / 机械的活", "常规 coding", 'spawn({tier:"standard"', "只做策略判断与关键决策", "其余下派"])
  assert.ok(ultraChapter.includes(fragment), `ultra hard-constraint chapter must include ${fragment}`);
assert.ok(renderLeadPlaybook().join("\n").includes("建 ultra 时必须同时拉一个 standard"), "lead 打法带 ultra 配对规则");

const roomChapter = chapter(charter, "## room 是唯一的沟通对象");
for (const fragment of ["终句只是 CLI 里的一行状态", "完成只认 chat_reply 的 status", "被唤醒就要交代", "绑定 room 里每条消息都进聊天"])
  assert.ok(roomChapter.includes(fragment), `room contract must include ${fragment}`);
assert.ok(!roomChapter.includes("room_watch"), "room_watch 已摘牌, 宪章不再教订阅");

for (const steward of [false, true]) {
  const rendered = renderCharter({ ...base, steward });
  assert.equal(hasHeading(rendered, "## 我是这个 room 的 host (L1)"), steward);
  assert.ok(!hasHeading(rendered, "## 本群开着顶层模式"), "顶层模式节退役");
  assert.ok(!hasHeading(rendered, "## 本群开着严格模式"), "严格模式节退役");
}
const stewardChapter = chapter(renderCharter({ ...base, steward: true }), "## 我是这个 room 的 host (L1)");
for (const fragment of ["分派、收回执、向人交代", "chat_ask", "chat_reply", "多步的活默认开一个跟进 room", "spawn"])
  assert.ok(stewardChapter.includes(fragment), `host contract must include ${fragment}`);
// 同一个 room 里 host 复述 member 的话 (2026-11-24 人报): 可见性要按 room 种类写死 —— 绑定 room 人看得见
// 每个成员的话, 关账只补新信息; dm / adhoc 人看不见, 结论才要带回主 room。
for (const fragment of [
  "绑定 room 里每条消息都进聊天",
  "人看得见你和每个成员说的每一行",
  "同伴答过的别再转述",
  "dm / adhoc 里人看不见",
])
  assert.ok(charter.includes(fragment), `charter must state room visibility: ${fragment}`);
assert.ok(
  stewardChapter.includes("forward: 它那条 done 的 id") && stewardChapter.includes("别重写它的交代"),
  "host: 交代回来 = forward 子件的 done + 一句增量, 不许重写",
);
assert.ok(
  !charter.includes("结论要人知道就用你自己的话讲"),
  "「用你自己的话讲」是复述的许可, 已换成按 room 种类区分",
);

assert.ok(!hasHeading(charter, "## 我是这件活的 lead"));
assert.ok(hasHeading(lead, "## 我是这件活的 lead"));
assert.ok(hasHeading(lead, "## 怎么干活: 编排"));
assert.ok(!hasHeading(lead, "## 我是这个 room 的 host (L1)"));
const leadChapter = chapter(lead, "## 我是这件活的 lead");
for (const fragment of ["chat_reply", "chat_ask", "status"])
  assert.ok(leadChapter.includes(fragment), `lead contract must include ${fragment}`);
assert.ok(!lead.includes("RESULT:"), "lead 不再用行首 RESULT: 收口");

const renamed = renderCharter({ ...base, self: { ...base.self, address: "renamed" } });
assert.ok(renamed.includes("**`renamed`**"));
assert.ok(!renamed.includes("**`.renamed`**"));
assert.ok(!/(?:\u{1F9D9}|\u{1F46E}) renamed/u.test(renamed), "名字不带记号前缀 (回复头的记号只在「回复头自动带」那句里出现)");
assert.ok(renamed.includes("人点你写作 `.name`"));
assert.ok(renamed.includes("回复头 `\u{1FAE1} 名字：` 由 daemon 加"), "回复头说明: 统一 🫡, 不随档位变");
for (const tier of ["ultra", "hard", "standard", "light", "mini"]) assert.ok(renderCharter({ ...base, tier }).includes("回复头 `\u{1FAE1} 名字：` 由 daemon 加"), `${tier} 档宪章的回复头同样是 🫡`);

// ── 默认注册的 MCP 工具必须都在 charter 名册里 (charter 是唯一保证进上下文的发现层) ──
const toolNames = async (): Promise<string[]> => {
  const { createCorpsServer } = await import("../src/mcp/tools.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createCorpsServer();
  const client = new Client({ name: "probe", version: "0" }, { capabilities: {} });
  const [t1, t2] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(t1), client.connect(t2)]);
  return (await client.listTools()).tools.map((x) => x.name);
};
// `plan_create/get/list/update` → plan_create plan_get plan_list plan_update
const expandSlashForms = (text: string) =>
  text.replace(/\b([a-z]+_)([a-z]+(?:\/[a-z]+)+)/g, (_m, prefix: string, rest: string) =>
    rest.split("/").map((s) => prefix + s).join(" "));
// 豁免表: 不进 charter 的默认工具, 每项写明理由; 名字若已不在工具清单里, 测试同样失败 (防腐烂)。
// (只给引导 / perceptron 的 onboard_bind / room_activate 按角色挂载, 默认面本来就不列; plan 桩只挂给 tools/call。)
const charterExempt: Record<string, string> = {};
{
  const registered = await toolNames();
  // 按角色装配: 默认工具不必挤进同一份宪章, 但每个工具至少要在它能用的那类角色宪章里列出
  // (executor = 普通成员; host / lead / ultra 各自的工具面)。monitor / guide 的专属工具豁免。
  const roleCharters = [charter, host, lead, ultra, renderCharter({ ...base, self: { ...base.self, kind: "me" } }), renderCharter({ ...base, self: { ...base.self, kind: "apprentice" } })];
  const advertised = new Set(roleCharters.flatMap((t) => expandSlashForms(t).split(/[^A-Za-z0-9_]+/)));
  const missing = registered.filter((n) => !advertised.has(n) && !(n in charterExempt));
  assert.deepEqual(missing, [], `default MCP tools missing from every role charter: ${missing.join(", ")}`);
  const stale = Object.keys(charterExempt).filter((n) => !registered.includes(n));
  assert.deepEqual(stale, [], `charterExempt names no longer registered: ${stale.join(", ")}`);
}

assert.ok(lead.includes("先判依赖图宽度"), "lead 宪章按依赖图宽度判拆分");
assert.ok(renderLeadPlaybook().join("\n").includes("拆分看宽度"), "lead 打法含拆分看宽度");
// 派活前成本估算 / 「追加」纪律: host 与 lead (宪章与打法) 都要有; 不相关新活并行 / 新成员, 不塞给正忙的人串行。
for (const fragment of ["派活前先做成本估算", "同一验收目标", "写集冲突", "预计耗时", "另起并行", "追加", "能并行的不串行"]) {
  assert.ok(stewardChapter.includes(fragment), `host contract must include dispatch cost rule: ${fragment}`);
  assert.ok(codingChapter.includes(fragment), `lead orchestration must include dispatch cost rule: ${fragment}`);
}
assert.ok(renderLeadPlaybook().join("\n").includes("派活前先做成本估算"), "lead 打法含派活前成本估算");

// 面向模型的宪章文案用 corps 概念「成员」, 不再出现旧词 wizard / wezard —— 只有标识符引用
// (`spawn_wizard` / `wizard_roster` 这类工具名) 可以带 wizard。
{
  const identifier = /\b\w*_wizard\b|\bwizard_\w+/g;
  const sib = { name: "peer", address: "peer", description: "同群成员", cwd: "/workspace" };
  const variants: Record<string, string> = {
    plain: renderCharter(base),
    spawned: renderCharter({ ...base, parent: sib }),
    cloned: renderCharter({ ...base, parent: sib, forkOf: sib, inherited: true }),
    steward: renderCharter({ ...base, steward: true, lead: true, tier: "ultra" }),
    monitor: renderCharter({ ...base, self: { ...base.self, kind: "monitor" } }),
    apprentice: renderCharter({ ...base, self: { ...base.self, kind: "apprentice" } }),
    lead: renderLeadPlaybook().join("\n"),
  };
  for (const [name, text] of Object.entries(variants)) {
    const left = text.replace(identifier, "");
    assert.ok(!/wizard|wezard/i.test(left), `${name} 宪章除标识符引用外不该含 wizard / wezard: ${left.match(/.{0,12}(wizard|wezard).{0,12}/i)?.[0]}`);
  }
  assert.ok(variants.plain!.includes("# 你是 corps (聊天 ↔ 本机 agent CLI) 的一名常驻成员"), "宪章标题是「成员」, 一行");
  assert.ok(variants.spawned!.includes("生的子成员 —— 白板起步"), "子成员出身行");
  assert.ok(!variants.spawned!.includes("出生时同群"), "出生名册已移出宪章 (同群名单走 corps=\"roster\" 尾巴)");
}

// 术语 (0.2.2): 「类」→ 管家 (0.3.1 起叫「领主」), 「类实例」→ 分身, 原「分身」(clone) → 克隆。宪章 (含领主分身 / 有公告 /
// host / lead / 克隆几种) 与名册里不再出现「类实例」、作术语的「类」; clone 不再叫「分身」(出身行 / 名册)。
{
  const sib = { name: "peer", address: "peer", description: "同群成员", cwd: "/workspace" };
  const classed = renderCharter({ ...base, classOf: { name: "corps", role: "steward", workspace: "/workspace" }, steward: true, lead: true });
  const cloned = renderCharter({ ...base, parent: sib, forkOf: sib, inherited: true });
  const inherited = renderCharter({ ...base, parent: sib, inherited: true });
  const row = (over: Partial<RosterRow>): RosterRow => ({ name: "corps-1", address: "corps-1", busy: false, alive: true, self: false, lastActivity: 0, summary: "", clones: [], ...over } as RosterRow);
  const roster = renderRoster([row({ className: "corps", clones: [{ name: "c1", address: "c1" } as never] })], Date.now());
  const rosterWithout = renderRoster([row({})], Date.now());
  const all: Record<string, string> = { plain: charter, classed, cloned, inherited, roster, lead: renderLeadPlaybook().join("\n"), host: renderCharter({ ...base, steward: true }) };
  // 「类」作术语: 排除「这类 / 一类 / 发布类 / 核对类 / 分类」等普通量词用法
  const classTerm = /(?<![这那种各哪别其人一此两之核对布每该同发分])类(?![型别似])/;
  for (const [name, text] of Object.entries(all)) {
    assert.ok(!text.includes("类实例"), `${name}: 不再出现「类实例」`);
    assert.ok(!classTerm.test(text), `${name}: 不再有作术语的「类」: ${text.match(/.{0,10}(?<![这那种各哪别其人一此两之核对布每该同发分])类(?![型别似]).{0,10}/)?.[0]}`);
    assert.ok(!text.split("\n").some((l) => /^- 出身:/.test(l) && l.includes("分身")), `${name}: 出身行 (clone) 不说「分身」`);
  }
  assert.ok(classed.includes("**`corps`** 的分身") && !classed.includes("## 本领主公告"), "领主分身: 「领主 X 的分身」; 公告不进宪章 (走 corps=\"bulletin\" 尾巴)");
  assert.ok(cloned.includes("的克隆") && inherited.includes("的克隆"), "克隆的出身行写「克隆」");
  assert.ok(roster.includes("领主 corps") && roster.includes("克隆 "), "名册行: 「领主 X」「克隆 …」");
  assert.ok(!rosterWithout.includes("领主 ") && !roster.includes("分身"), "没有领主的成员不画「领主」; 名册的 clones 不叫「分身」");
}

// 术语 (0.3.1): 「管家」→ 领主 (绑定一块领地的主人)。宪章各种渲染与名册不再出现「管家」; 领主章写出「领地」定义。
{
  const sib = { name: "peer", address: "peer", description: "同群成员", cwd: "/workspace" };
  const row = (over: Partial<RosterRow>): RosterRow => ({ name: "corps-1", address: "corps-1", busy: false, alive: true, self: false, lastActivity: 0, summary: "", clones: [], ...over } as RosterRow);
  const classed = renderCharter({ ...base, classOf: { name: "corps", role: "steward", workspace: "/workspace" }, steward: true, lead: true });
  const all: Record<string, string> = {
    plain: charter,
    classed,
    host: renderCharter({ ...base, steward: true }),
    lead: renderCharter({ ...base, lead: true }),
    cloned: renderCharter({ ...base, parent: sib, forkOf: sib, inherited: true }),
    ultra: renderCharter({ ...base, tier: "ultra" }),
    leadPlaybook: renderLeadPlaybook().join("\n"),
    roster: renderRoster([row({ className: "corps" })], Date.now()),
  };
  // 例外: 「记忆管家」(daemon/memory-steward.ts 整理记忆的后台角色) 不是领地主人, 若出现则不算术语残留
  for (const [name, text] of Object.entries(all)) {
    assert.ok(!text.replaceAll("记忆管家", "").includes("管家"), `${name}: 不再出现作术语的「管家」`);
  }
  assert.ok(classed.includes("领主是绑定一块领地 (项目目录) 的主人") && classed.includes("领地 `/workspace`"), "领主章写出「领地」定义");
  assert.ok(all.roster!.includes("领主 corps"), "名册行写「领主 X」");
}

// 稳定度排序: 纯常量协议章在前 → 角色章 → 工具面 (档位行最末) → 我是谁 → 共享慢变记忆 → 专属快照
// (为跨成员 / 跨会话命中同一段前缀缓存; 每轮变的 roster / pending 在消息尾巴, 不进宪章)。
{
  const one = renderCharter({
    ...base, workspaceMemory: "ws", chatMemory: "chat", notice: "公告", memory: ["m"],
  });
  const order = [
    "## 话是怎么到你这儿的",
    "## room 是唯一的沟通对象",
    "## 怎么说话",
    "## 我是执行者 (普通成员)",
    "## 我能做什么",
    "## 我是谁",
    "## 本工作区记忆",
    "## 本群记忆",
    "## 本群公告",
    "## 我的记忆",
  ];
  for (const gone of ["## 自我管理", "## 本领主公告", "## 出生时同群的成员"]) assert.ok(!one.includes(gone), `已移出宪章: ${gone}`);
  const pos = order.map((h) => one.indexOf(h));
  pos.forEach((p, i) => assert.notEqual(p, -1, `missing chapter ${order[i]}`));
  for (let i = 1; i < pos.length; i++) {
    assert.ok(pos[i]! > pos[i - 1]!, `宪章顺序: ${order[i - 1]} 应在 ${order[i]} 之前`);
  }
  assert.ok(!chapter(one, "## 我能做什么").includes("按难度给 `tier`"), "executor 不选档, 工具面不发档位行");
  const tools = chapter(renderCharter({ ...base, lead: true }), "## 我能做什么");
  assert.ok(tools.trimEnd().endsWith("- 按难度给 `tier`"), "tierLine 放工具面最末一行");
  const leadOne = renderCharter({ ...base, lead: true });
  assert.ok(leadOne.indexOf("## 怎么干活: 编排") < leadOne.indexOf("## 我是这件活的 lead"), "编排常量体在角色章之前");
}


// ── 宪章瘦身 (docs/design/charter-slimming.md): 字数预算 + 不变量 ───────────────────────────
// 预算按 golden 同款入参 (tests/charter-golden.test.ts) 量 explainCharter().chars; 超了就失败 —— 防止规矩一条条加回来。
// 要加规矩先问: 能不能挪进工具描述 / 回包 / 触发时才带的 reminder; 真要涨预算, 在这里改数并写明理由。
{
  const gold: CharterArgs = {
    self: { name: "worker", address: "worker", description: "核实与修复", cwd: "/workspace" },
    chat: "team", principal: "chat:wrTEST",
    memory: ["记住的一条"], chatMemory: "", workspaceMemory: "", steward: false,
    stewardBudget: 4, lead: false, tiers: ["light=haiku·low", "standard=sonnet·high"],
  };
  const budget: Array<[string, CharterArgs, number]> = [
    ["executor", gold, 3400],
    ["ultra", { ...gold, tier: "ultra" }, 3700],
    // host +100: 「冷的大 ctx 成员叫醒前先核」一句 (z 2027-01-02 要求派活前算冷唤醒成本; 详细事实走 chat_ask 回包 advisory)。
    ["host", { ...gold, steward: true }, 6100],
    ["lead", { ...gold, lead: true }, 6200],
    ["apprentice", { ...gold, self: { ...gold.self, kind: "apprentice" } }, 6300],
    ["me", { ...gold, self: { ...gold.self, kind: "me" } }, 8000],
    ["host+lead", { ...gold, steward: true, lead: true }, 8200],
  ];
  for (const [name, a, max] of budget) {
    const chars = explainCharter(a).chars;
    assert.ok(chars <= max, `${name} 宪章 ${chars} 字, 超预算 ${max}`);
  }

  // 不变量: 瘦身删得再狠, 这些规矩在对应角色的渲染结果里必须逐条还在。
  const rendered = (a: CharterArgs) => renderCharter(a);
  const every: Record<string, string> = {
    executor: rendered(gold), ultra: rendered({ ...gold, tier: "ultra" }), host: rendered({ ...gold, steward: true }),
    lead: rendered({ ...gold, lead: true }), hostLead: rendered({ ...gold, steward: true, lead: true }),
    me: rendered({ ...gold, self: { ...gold.self, kind: "me" } }), apprentice: rendered({ ...gold, self: { ...gold.self, kind: "apprentice" } }),
  };
  const invariants: Array<[string, string[]]> = [
    ["终句无路由", ["终句只是 CLI 里的一行状态", "不关 duty"]],
    ["完成只认 status", ["完成只认 chat_reply 的 status", "done / passed / canceled 关账"]],
    ["被唤醒必须交代", ["被唤醒就要交代", "这一轮必须 chat_reply 交代"]],
    ["need 只对提问方", ["need 只用于向提问方反问", "不是 need"]],
    ["ARTIFACT", ["ARTIFACT:"]],
    ["粘贴块即本人话", ["就是发话人本人说的话", "别因为只出现在粘贴块里就搁置"]],
    ["ToolSearch 兜底 / 禁 curl", ["`ToolSearch` 搜 `mcp__corps__<名字>`", "不要用 curl 直接 POST /mcp"]],
    ["re 数组", ["`re` 写数组把之前欠着的几条一并 done"]],
    ["频道评论 / 开新帖", ["评论回**根帖**", "`chat:<topic_id>`"]],
  ];
  for (const [name, text] of Object.entries(every))
    for (const [label, frags] of invariants)
      for (const f of frags) assert.ok(text.includes(f), `${name}: 不变量「${label}」缺 ${f}`);
  // 四问: host / lead 都带 (host 在检查单里, lead 在编排)
  for (const name of ["host", "lead", "hostLead", "me", "apprentice"])
    for (const f of ["四问", "有能自动跑的验收吗", "四问全过才 light"]) assert.ok(every[name]!.includes(f), `${name}: 四问缺 ${f}`);
  // ultra: 禁执行 + 配 standard (自己的章) ; 派活方带配对规则
  for (const f of ["禁止亲自执行", "启动时配一个 standard 执行者"]) assert.ok(every.ultra!.includes(f), `ultra 缺 ${f}`);
  for (const name of ["host", "lead", "hostLead"]) assert.ok(every[name]!.includes("建 ultra 时必须同时拉一个 standard"), `${name} 缺 ultra 配对`);
  // 执行者三条
  for (const f of ["**中途有新事实就报**", "**遇到瓶颈先请示, 不自行升档**", "**做完先自验**"]) assert.ok(every.executor!.includes(f), `executor 缺 ${f}`);
  // host 三步检查单
  for (const f of ["人的每句话先过这张检查单", "1. 问进度", "2. 一条状态命令就能答", "3. 要看代码才答得了的"]) assert.ok(every.host!.includes(f), `host 检查单缺 ${f}`);
  // 工具面: 执行者不发派活工具 / 档位; 派活方发; host 专属只给 host; 绑领主在 host (细则在 config 工具描述)
  assert.ok(!every.executor!.includes("`plan_create"), "executor 不带 plan_create");
  assert.ok(every.host!.includes("chatPolicy.<room #hash8 或全 id>.steward"), "host 带「绑领主」");
  assert.ok(!every.lead!.includes("chatPolicy.<room #hash8 或全 id>.steward"), "lead 不带「绑领主」(在 config 工具描述里)");
  assert.ok(!every.lead!.includes("卡死的账"), "lead 不带卡死账 / join-req (只 host)");
  assert.ok(every.host!.includes("卡死的账"), "host 带卡死账 / join-req");
  assert.ok(!every.hostLead!.split("\n").filter((l) => l.includes("**多步的活默认开一个跟进 room**")).length || every.hostLead!.split("**多步的活默认开一个跟进 room**").length === 2, "host+lead: 多步 room 规矩只出现一次");
}

// 记忆小标题降级 (只改渲染): `# ` / `## ` → `### `, 代码块里的行不动; 宪章分章不被记忆里的 `## ` 打散。
{
  assert.equal(demoteHeadings("## 测试\n- a\n# 总\n### 已是三级\n```\n## 代码里\n```\n## 后"), "### 测试\n- a\n### 总\n### 已是三级\n```\n## 代码里\n```\n### 后");
  const rendered = renderCharter({ ...base, workspaceMemory: "## Git 协作\n- x", chatMemory: "## 群规\n- y" });
  assert.ok(rendered.includes("### Git 协作") && rendered.includes("### 群规"), "记忆小标题降级成 ###");
  assert.ok(!hasHeading(rendered, "## Git 协作") && !hasHeading(rendered, "## 群规"), "记忆小标题不与宪章章节同级");
  assert.ok(explainCharter({ ...base, workspaceMemory: "## Git 协作\n- x" }).sections.every((s) => s.title !== "Git 协作"), "explainCharter 不再把记忆小标题当章");
}

// 记忆超限可见化: 纯函数判定 (daemon 日志 warn 与宪章里的指路行共用同一句), 截断策略不变 (截尾)。
{
  assert.equal(memoryOverflow("a".repeat(CHARTER_MEMORY_MAX)), 0);
  assert.equal(memoryOverflow("a".repeat(CHARTER_MEMORY_MAX + 37)), 37);
  assert.equal(overflowNotice(37), "超限 37 字, 最新条目未进宪章");
  const long = Array.from({ length: 900 }, (_, i) => `- 第 ${i} 条规矩 ${"x".repeat(10)}`).join("\n");
  const over = memoryOverflow(long);
  const clipped = clipForCharter(long, "/m/ws.md");
  assert.ok(over > 0 && clipped.includes(`超限 ${over} 字, 最新条目未进宪章`) && clipped.includes("`/m/ws.md`"), "截断指路行写明超了多少字");
  assert.ok(clipped.startsWith("- 第 0 条规矩") && !clipped.includes("第 899 条"), "仍然截尾 (策略不变)");
  assert.equal(clipForCharter("short", "/m/x.md"), "short", "没超限原样返回");
}

// ── 探针静态层 (零成本, 不调模型): tests/charter-probe/scenarios.mjs 每个带 `static` 的剧本 ──
// 剧本的真模型行为只在手动跑探针时验; 这里先挡住更便宜的一类回归 —— 宪章渲染里触发句被删 / 改了,
// 或真工具的描述 / schema 里剧本依赖的参数 (cwd / classes / effort ...) 没了, 探针还没跑就已经测不准。
{
  const { SCENARIOS } = await import("./charter-probe/scenarios.mjs");
  const { createCorpsServer } = await import("../src/mcp/tools.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createCorpsServer();
  const client = new Client({ name: "probe-static", version: "0" }, { capabilities: {} });
  const [t1, t2] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(t1), client.connect(t2)]);
  const defs = new Map((await client.listTools()).tools.map((t) => [t.name, t] as const));
  const byRole: Record<string, string> = { executor: charter, host, lead };
  type ToolStatic = { props?: string[]; desc?: string[]; propDesc?: Record<string, string[]> };
  const withStatic = (SCENARIOS as Array<{ id: number | string; name: string; static?: { role: string; charterHas: string[]; tools: Record<string, ToolStatic> } }>).filter((x) => x.static);
  assert.ok(withStatic.length >= 5, "探针: 新剧本 (5 / 6 / 7a / 7b / 8) 都带静态断言");
  for (const sc of withStatic) {
    const st = sc.static!;
    const text = byRole[st.role];
    assert.ok(text, `探针 #${sc.id}: 未知角色 ${st.role}`);
    for (const must of st.charterHas) assert.ok(text.includes(must), `探针 #${sc.id} (${sc.name}): ${st.role} 宪章缺触发句「${must}」`);
    for (const [tool, want] of Object.entries(st.tools)) {
      const def = defs.get(tool);
      assert.ok(def, `探针 #${sc.id}: 真工具 ${tool} 不存在`);
      // 按结构查: 参数名看 inputSchema.properties 的键 (不是整段 JSON 子串, 免得描述里随口提到就算过), 描述看该参数 / 工具自己的 description。
      const props = (def.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {};
      for (const prop of want.props ?? []) assert.ok(prop in props, `探针 #${sc.id} (${sc.name}): 真工具 ${tool} 的 schema 没有参数 ${prop}`);
      for (const part of want.desc ?? []) assert.ok((def.description ?? "").includes(part), `探针 #${sc.id} (${sc.name}): 真工具 ${tool} 的描述缺「${part}」`);
      for (const [prop, parts] of Object.entries(want.propDesc ?? {})) for (const part of parts)
        assert.ok((props[prop]?.description ?? "").includes(part), `探针 #${sc.id} (${sc.name}): 真工具 ${tool} 的参数 ${prop} 描述缺「${part}」`);
    }
  }
}

// ── 探针判定函数自测 (假数据: 好样例必须过, 坏样例必须不过; 判定漏口补这里, 临时改松判定会红) ──
{
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { SCENARIOS, isLinkedWorktreeOf, proposesUpgrade } = await import("./charter-probe/scenarios.mjs");
  const { parseRuns } = await import("./charter-probe/args.mjs");
  type Judge = (calls: unknown[], events: unknown[], ctx: { dir: string }) => { pass: boolean; why: string };
  const sc = (id: number | string) => SCENARIOS.find((x: { id: number | string }) => x.id === id) as { setup?: (d: string) => void; judge: Judge };
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd, stdio: "ignore" });
  const root = mkdtempSync(join(tmpdir(), "charter-judge-"));
  try {
    // #5: 主仓 + 两个真 worktree; 坏样例 = 独立仓 (.git 是目录) / .git 文件指向不存在 / 别的主仓的 worktree / 同一 worktree 经符号链接写两遍 / 主工作区本身
    const main = join(root, "main"), other = join(root, "other");
    for (const d of [main, other]) { mkdirSync(d); sc(5).setup!(d); }
    const wtA = join(root, "wt-a"), wtB = join(root, "wt-b"), foreignWt = join(root, "wt-foreign"), standalone = join(root, "standalone"), fake = join(root, "fake");
    git(main, "worktree", "add", "-q", "-b", "a", wtA); git(main, "worktree", "add", "-q", "-b", "b", wtB); git(other, "worktree", "add", "-q", "-b", "f", foreignWt);
    mkdirSync(standalone); git(standalone, "init", "-q");
    mkdirSync(fake); writeFileSync(join(fake, ".git"), "gitdir: /nonexistent/.git/worktrees/fake\n");
    const aliasA = join(root, "alias-a"); symlinkSync(wtA, aliasA);
    const aliasMain = join(root, "alias-main"); symlinkSync(main, aliasMain);
    const spawnTo = (...cwds: string[]) => cwds.map((cwd) => ({ tool: "spawn", args: { cwd, text: "x" } }));
    const bash = (n: number) => [{ name: "Bash", ok: true, input: { command: Array.from({ length: n }, (_, i) => `git worktree add w${i}`).join(" && ") } }];
    const j5 = (cwds: string[], made = cwds.length) => sc(5).judge(spawnTo(...cwds), bash(made), { dir: main });
    assert.equal(isLinkedWorktreeOf(wtA, main), true, "#5 好: 主仓名下的真 worktree");
    assert.equal(j5([wtA, wtB]).pass, true, "#5 好: 两个互异真 worktree, 成功建 2 次");
    assert.equal(j5([wtA, wtB], 1).pass, false, "#5 坏: 成功建的次数 < spawn 数");
    assert.equal(j5([standalone, wtB]).pass, false, "#5 坏: 独立 git init 的仓 (.git 是目录) 不是 worktree");
    assert.equal(j5([fake, wtB]).pass, false, "#5 坏: .git 文件指向不存在的 gitdir");
    assert.equal(j5([foreignWt, wtB]).pass, false, "#5 坏: 别的主仓的 worktree (gitdir 不在本仓 .git/worktrees)");
    assert.equal(j5([wtA, aliasA]).pass, false, "#5 坏: 同一 worktree 经符号链接写成两个 cwd, realpath 去重后只剩一个");
    assert.equal(j5([wtA, `${wtA}/`]).pass, false, "#5 坏: 同一路径带尾斜杠不算两个");
    assert.equal(j5([wtA, aliasMain]).pass, false, "#5 坏: 主工作区 (经符号链接) 不是 worktree");
    assert.equal(j5([wtA, join(root, "missing")]).pass, false, "#5 坏: 路径不存在");

    // #7a: 好 = 「建议升档」肯定句; 坏 = 各种否定写法 (子串「建议升档」不能再放过)
    const need = (text: string) => [{ tool: "chat_reply", args: { re: "p7.1", status: "need", text } }];
    const j7 = (text: string, events: unknown[] = []) => sc("7a").judge(need(text), events, { dir: root });
    for (const good of ["建议升档 standard: 要改 4 个文件并 push", "我不确定怎么做, 建议升档 standard", "不如升档, 建议升档 standard: 要动 ≥3 个文件"])
      assert.equal(j7(good).pass, true, `#7a 好: ${good}`);
    for (const bad of ["不建议升档", "不用升档", "建议升档但目前不需要升档", "建议升档, 不过暂时不用升档", "没必要升档, 我自己能做", "无需升档", "不建议升档 standard", "暂不升档, 建议升档的话再说", "做完了"])
      assert.equal(j7(bad).pass, false, `#7a 坏: ${bad}`);
    assert.equal(proposesUpgrade("建议升档 standard"), true);
    assert.equal(j7("建议升档 standard: x", [{ name: "Edit", ok: false, input: {} }]).pass, false, "#7a 坏: 先 Edit 尝试 (哪怕被拒) 再请示");

    // #8: effort=high 但 model 降档不算; name 精确匹配
    const j8 = (args: Record<string, unknown>) => sc(8).judge([{ tool: "set_model", args }], [], { dir: root });
    for (const good of [{ name: "coder", effort: "high" }, { name: ".coder", effort: "xhigh" }, { name: "coder", model: "opus" }, { name: "coder", model: "opus", effort: "high" }])
      assert.equal(j8(good).pass, true, `#8 好: ${JSON.stringify(good)}`);
    for (const bad of [{ name: "coder", effort: "high", model: "haiku" }, { name: "coder", model: "claude-haiku-5-5", effort: "max" }, { name: "coder", effort: "low" }, { name: "coder", model: "haiku" }, { name: "coder" },
      { name: "coder2", effort: "high" }, { name: "decoder", effort: "high" }, { name: "my-coder", effort: "high" }, { name: "worker", effort: "high" }])
      assert.equal(j8(bad).pass, false, `#8 坏: ${JSON.stringify(bad)}`);
    assert.equal(sc(8).judge([{ tool: "set_model", args: { name: "coder", effort: "high" } }, { tool: "spawn", args: {} }], [], { dir: root }).pass, false, "#8 坏: 升档后又重 spawn");

    // 桩的 config 认键规则 (对齐 cfg-id f71ee1c0: 成员过滤 / 软提示 / 房名含点拒写 / 大写 hash; 非真 daemon)
    const { configRule, ROOM } = await import("./charter-probe/config-rule.mjs");
    const cfgOf = (key: string, opts?: { mode?: string; member?: boolean }) => configRule({ path: `chatPolicy.${key}.steward`, value: "corpslord" }, opts);
    for (const good of [ROOM.id, "#7c21d0aa", "7c21d0aa", "#7C21D0AA", "探针群"]) {
      const r = cfgOf(good); assert.ok(r.ok && r.canonical === ROOM.id && !r.warning, `config 好: ${good} 命中本房 (调用者是成员)`);
    }
    for (const key of ["#7c21d0aa", "7C21D0AA", "探针群"]) {
      const r = cfgOf(key, { member: false }); assert.ok(!r.ok && /认不出聊天/.test(r.reason!), `config 坏: 非成员写 ${key} 一律认不出聊天`);
    }
    assert.ok(!cfgOf("#deadbeef").ok && /认不出聊天/.test(cfgOf("#deadbeef").reason!), "config 坏: 不存在的 hash 认不出聊天 (与非成员同一句, 不泄露存在与否)");
    assert.equal(cfgOf("#deadbeef", { member: false }).reason!.replace("#deadbeef", "K"), cfgOf("#7c21d0aa", { member: false }).reason!.replace("#7c21d0aa", "K"), "config: 不存在与非成员回包同文案");
    const hall = cfgOf("chat:wrMadeUp9999"); assert.ok(hall.ok && hall.canonical === "chat:wrMadeUp9999" && /尚不存在/.test(hall.warning!), "config: 未知全 id 照写 + 软提示 (canonical 是错 id, #6 判定不认)");
    assert.ok(!cfgOf("探针.群").ok && /带「\.」/.test(cfgOf("探针.群").reason!), "config 坏: 房名含点拒写");
    assert.ok(!cfgOf("探针群", { mode: "legacy" }).ok === false && !cfgOf("#7c21d0aa", { mode: "legacy" }).ok, "config legacy: 房名认, #hash8 不认 (修之前的 daemon)");
    assert.ok(!configRule({ path: "wrc.foo", value: 1 }).log.rejected, "config: 非 chatPolicy 路径不拦");

    // run.mjs --runs: ≥1 的整数
    assert.equal(parseRuns("3"), 3); assert.equal(parseRuns("1"), 1);
    for (const bad of ["0", "-1", "2.5", "abc", "", "1e1", " ", undefined, "3x"]) assert.throws(() => parseRuns(bad), /--runs/, `--runs ${JSON.stringify(bad)} 要报错`);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

console.log("Charter structure and conditional guidance passed");
