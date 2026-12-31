// 全场 pane 表 (session/pane-table.ts): 解析 / 在不在的三态 / TTL + 并发合并 + 建杀 pane 后重取 / 按活动时间门控的读屏缓存。
import assert from "node:assert/strict";
import { createGatedCapture, createPaneTable, isShellCommand, parsePaneTable, presentIn, PANE_TABLE_FORMAT, TABLE_TTL_MS } from "../src/daemon/session/pane-table.js";
import { REFRESH_MS } from "../src/daemon/session/picker-gate.js";

// 解析: 坏行丢弃, cwd 里的 tab 留在最后一列, maxId 取最大号
const t = parsePaneTable(["%3\t1700000000\tclaude\t/w/a", "garbage", "%12\t1700000005\tbash\t/w/with\ttab", "", "%x\t1\tsh\t/"].join("\n"));
assert.deepEqual([...t.rows.keys()], ["%3", "%12"]);
assert.deepEqual(t.rows.get("%12"), { act: 1700000005, cmd: "bash", cwd: "/w/with\ttab" });
assert.equal(t.maxId, 12);
assert.ok(PANE_TABLE_FORMAT.startsWith("#{pane_id}\t"));

// 三态: 在表里 = 在; 号不大于最大号却不在 = 没了 (tmux 号单调不复用); 号更新 / 非 tmux pane = 说不准
assert.equal(presentIn(t, "%3"), true);
assert.equal(presentIn(t, "%5"), false, "号比表里最大的小却不在: 已经没了");
assert.equal(presentIn(t, "%13"), undefined, "表之后才生的 pane: 现问");
assert.equal(presentIn(t, "hl:abc"), undefined, "无头 pane 不归 tmux 管");

assert.equal(isShellCommand("bash"), true);
assert.equal(isShellCommand("-zsh"), true);
assert.equal(isShellCommand("claude"), false);
assert.equal(isShellCommand("node"), false);

// TTL + 并发合并 + 建杀 pane 计数变了就重取
{
  let clock = 1_000_000, gen = 0, calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const run = async (args: string[]) => { calls++; assert.equal(args[0], "list-panes"); await gate; return { ok: true, stdout: "%1\t1\tclaude\t/w" }; };
  const src = createPaneTable(run, () => gen, () => clock);
  const [a, b] = [src.get(), src.get()];
  release();
  assert.equal((await a)?.rows.size, 1);
  assert.equal(await a, await b, "并发问询共用一次 spawn");
  assert.equal(calls, 1);
  clock += TABLE_TTL_MS - 1; await src.get();
  assert.equal(calls, 1, "TTL 内复用");
  clock += 1; await src.get();
  assert.equal(calls, 2, "过了 TTL 重取");
  gen++; await src.get();
  assert.equal(calls, 3, "daemon 建 / 杀过 pane: 立刻重取");
  const failing = createPaneTable(async () => ({ ok: false, stdout: "" }), () => 0, () => clock);
  assert.equal(await failing.get(), undefined, "tmux 问不出来 = undefined (调用方逐 pane 现问)");
}

// 读屏门: 活动时间没变且已落定 → 复用; 一有输出 / 兜底期 → 重抓; 抓失败 (空屏) 不记
{
  let clock = 1_800_000_000_000;
  const sec = () => Math.floor(clock / 1000);
  let act = sec() - 3600;
  let screen = "idle";
  const caps: string[] = [];
  const table = { get: async () => parsePaneTable(`%1\t${act}\tclaude\t/w`) };
  const cap = createGatedCapture(table, async (pane, rows) => { caps.push(`${pane}:${rows}`); return screen; }, () => clock);
  assert.equal(await cap("%1", 12), "idle");
  clock += 5000;
  assert.equal(await cap("%1", 12), "idle");
  assert.equal(caps.length, 1, "静止 pane 复用上一次的屏");
  await cap("%1", 24);
  assert.equal(caps.length, 2, "行数不同各记各的");
  act = sec(); screen = "busy";
  assert.equal(await cap("%1", 12), "busy", "一有输出就重抓");
  assert.equal(await cap("%1", 12), "busy");
  assert.equal(caps.length, 4, "活动时间还没落定 (同一秒里可能还有输出): 不记, 下一次照抓");
  clock += 5000;
  await cap("%1", 12); await cap("%1", 12);
  assert.equal(caps.length, 5, "落定之后才开始复用");
  clock += REFRESH_MS;
  await cap("%1", 12);
  assert.equal(caps.length, 6, "兜底刷新期到了重抓");
  screen = "";
  act = sec() - 10; clock += 1000;
  await cap("%1", 12); await cap("%1", 12);
  assert.equal(caps.length, 8, "空屏 (抓失败) 不缓存");
  const noTable = createGatedCapture({ get: async () => undefined }, async () => { caps.push("x"); return "s"; }, () => clock);
  await noTable("%1", 12); await noTable("%1", 12);
  assert.equal(caps.filter((c) => c === "x").length, 2, "取不到表: 不门控");
}
console.log("pane-table: ok");
