// 过程摘要: 调用数 / 改了哪些文件 / commit / 已推 / 耗时 / 此刻在做什么。
import assert from "node:assert/strict";
import { activeLine, activityLine, bashSummary, stripLead, digestLine, digestTurn, isRoomTool, kindOfTool, liveLineOf, shortPath, stepsOf } from "../src/shared/turn-digest.js";
import type { TurnItem } from "../src/shared/detail-store.js";

let n = 0;
const use = (toolName: string, toolInput: unknown, ts: number, result?: string): TurnItem[] => {
  const id = "u" + ++n;
  return [{ t: "tool_use", toolUseId: id, toolName, toolInput, ts }, ...(result === undefined ? [] : [{ t: "tool_result" as const, toolUseId: id, body: result, ts: ts + 1 }])];
};
const S = 1000;

{
  // REPL / PTC 外壳: 过程步骤的参数摘要优先人写的 description, 没有才退回 code 首行。
  const s1 = stepsOf(use("REPL", { description: "跑一下检查", code: "const r = await Bash({ command: 'ls' });" }, 0, "ok"))[0]!;
  assert.equal(s1.target, "跑一下检查");
  const s2 = stepsOf(use("REPL", { code: "const r = await Bash({ command: 'ls' });" }, 0, "ok"))[0]!;
  assert.equal(s2.target, "const r = await Bash({ command: 'ls' });");
}
assert.equal(shortPath("/home/u/p/site/index.html"), "site/index.html");
assert.equal(shortPath("README.md"), "README.md");

const items: TurnItem[] = [
  ...use("Read", { file_path: "/p/a/README.md" }, 0, "x"),
  ...use("Edit", { file_path: "/p/a/README.md", old_string: "a", new_string: "b" }, 10 * S, "ok"),
  ...use("Write", { file_path: "/p/CHANGELOG.md", content: "c" }, 11 * S, "ok"),
  ...use("Edit", { file_path: "/p/a/README.md" }, 12 * S, "ok"),
  ...use("Bash", { command: "git commit -q -m x" }, 20 * S, "[wt/rolepage 928a114] docs: x\n 2 files changed"),
  ...use("Bash", { command: "git push origin HEAD" }, 45 * S, "To github.com:x/y.git\n   791e18e..928a114  HEAD -> corps"),
  { t: "text", body: "done", ts: 50 * S, final: true },
];
{
  const d = digestTurn(items);
  assert.equal(d.calls, 6, "text 不算调用");
  assert.deepEqual(d.files, ["a/README.md", "p/CHANGELOG.md"], "改过的文件去重, Read 不算");
  assert.equal(d.filesMore, 0);
  assert.deepEqual(d.commits, ["928a114"]);
  assert.equal(d.pushed, true);
  assert.equal(d.ms, 45 * S, "首尾调用的间隔");
  assert.equal(digestLine(d), "6 次工具调用 · 改 a/README.md p/CHANGELOG.md · commit 928a114 · 已推 · 45s");
}
{
  const many = Array.from({ length: 5 }, (_, i) => use("Edit", { file_path: `/p/f${i}.ts` }, i * S, "ok")).flat();
  const d = digestTurn(many);
  assert.equal(d.files.length, 3); assert.equal(d.filesMore, 2);
  assert.match(digestLine(d), /改 p\/f0\.ts p\/f1\.ts p\/f2\.ts \+2/);
}
// 认不出的后端 / 空: 只剩调用数, 不报错
{
  const d = digestTurn(use("apply_patch", { input: "*** Update File: a.ts" }, 0, "ok"));
  assert.deepEqual(d.files, []); assert.deepEqual(d.commits, []); assert.equal(d.pushed, false);
  assert.equal(digestLine(d), "1 次工具调用");
  assert.equal(digestLine(digestTurn([])), "");
  assert.equal(digestTurn([{ t: "text", body: "hi", ts: 1 }]).calls, 0);
}
// `git commit -q` 什么都不打: 没有 sha 就不报 commit; 非 git 输出里的 [x y] 不误判
{
  const d = digestTurn([...use("Bash", { command: "git commit -q -m x" }, 0, ""), ...use("Bash", { command: "echo" }, 1, "[ab cd] nothing")]);
  assert.deepEqual(d.commits, []);
}
// 没回包的调用 (还在跑) 也计数; 大小写不敏感的 bash
assert.equal(digestTurn(use("bash", { command: "ls" }, 0)).calls, 1);


// Bash 里改的文件 (sed -i / 脚本) 只能从 git 的 stat 行认: `git diff --cached --stat && git commit -q` → 文件 + 「已提交」
{
  const d = digestTurn([
    ...use("Bash", { command: "sed -i 's/a/b/' README.md" }, 0, ""),
    ...use("Bash", { command: "git add README.md CHANGELOG.md && git diff --cached --stat && git commit -q -m x" }, 5000, " README.md    | 4 ++--\n CHANGELOG.md | 3 +++\n 2 files changed, 5 insertions(+), 2 deletions(-)"),
  ]);
  assert.deepEqual(d.files, ["README.md", "CHANGELOG.md"]);
  assert.deepEqual(d.commits, []); assert.equal(d.committed, true);
  assert.equal(digestLine(d), "2 次工具调用 · 改 README.md CHANGELOG.md · 已提交 · 5s");
  // 提交失败 / 什么都没提交: 不说已提交; 非 git 命令里的表格不算文件
  assert.equal(digestTurn(use("Bash", { command: "git commit -m x" }, 0, "nothing to commit, working tree clean")).committed, false);
  assert.equal(digestTurn(use("Bash", { command: "git commit -m x" }, 0, "error: pathspec")).committed, false);
  assert.deepEqual(digestTurn(use("Bash", { command: "cat t.txt" }, 0, " a.md | 3")).files, []);
  // 有 sha 就说 sha, 不再说「已提交」
  assert.equal(digestLine(digestTurn(use("Bash", { command: "git commit -m x" }, 0, "[main abc1234] x"))), "1 次工具调用 · commit abc1234");
}

// ── liveLineOf: 最后一次调用 ──
assert.equal(liveLineOf([]), undefined);
assert.deepEqual(liveLineOf(use("Edit", { file_path: "/p/site/index.html" }, 5 * S)), { tool: "Edit", target: "site/index.html", at: 5 * S });
assert.deepEqual(liveLineOf([...use("Read", { file_path: "/a/b.ts" }, 1), ...use("Bash", { command: "cd /p/x && npm test -- --run" }, 9)]), { tool: "Bash", target: "npm test -- --run", at: 9 });
assert.deepEqual(liveLineOf(use("mcp__corps__chat_reply", { re: "x" }, 3)), { tool: "chat_reply", target: "x", at: 3 });
assert.equal(liveLineOf(use("Grep", { pattern: "foo.*bar" }, 3))!.target, "foo.*bar");

// ── P3: 活动条按类别计数 + 时间线步骤 ──
{
  const its: TurnItem[] = [
    ...use("Read", { file_path: "/p/a/x.ts" }, 0, "x"),
    ...use("Read", { file_path: "/p/a/y.ts" }, 1 * S, "x"),
    ...use("Grep", { pattern: "foo" }, 2 * S, "x"),
    ...use("Edit", { file_path: "/p/web/chat.css", old_string: "a", new_string: "b" }, 3 * S, "ok"),
    ...use("Edit", { file_path: "/p/shared/approval.ts" }, 4 * S, "ok"),
    ...use("Bash", { command: "git commit -q -m x" }, 20 * S, "[wt/x 1a2b3c4] x"),
    ...use("mcp__corps__chat_reply", { re: "1", text: "done" }, 21 * S, '{"ok":true}'),
  ];
  const d = digestTurn(its);
  assert.equal(d.calls, 7, "calls 仍含 room 工具 (旧口径)");
  assert.equal(d.steps, 7, "进时间线的步数含 room 工具 (一轮的全部调用)");
  assert.deepEqual(d.cats, { read: 2, edit: 2, run: 1, search: 1, dispatch: 0, other: 1 });
  assert.equal(activityLine(d), "7 步 · 读 2 · 搜 1 · 改 2 (chat.css, approval.ts) · 跑 1 · commit 1a2b3c4 · 21s");
  assert.equal(activityLine(digestTurn(use("mcp__corps__chat_say", { text: "hi" }, 0, "{}"))), "1 步", "只发过话的轮也有过程 (不是 0 步)");
  assert.equal(activityLine(digestTurn([])), "");
}
assert.ok(isRoomTool("mcp__corps__chat_reply") && isRoomTool("mcp__wezard__notify") && !isRoomTool("mcp__corps__chat_ask"));
assert.equal(kindOfTool("mcp__corps__delegate"), "dispatch"); assert.equal(kindOfTool("MultiEdit"), "edit"); assert.equal(kindOfTool("apply_patch"), "other");
{
  const items2: TurnItem[] = [
    ...use("Read", { file_path: "/p/a/x.ts" }, 0, "src"),
    ...use("Bash", { command: "npm test" }, 1000, "Exit code 1\nboom"),
    ...use("mcp__corps__chat_reply", { re: "1", text: "x" }, 2000, "{}"),
    ...use("mcp__corps__chat_ask", { to: "IrisVance0", text: "请复核 Phase 1 的改动。细节见 plan。" }, 3000, '{"ok":true,"room":"adhoc:025d0073","id":"9022196c.3","name":"IrisVance0"}'),
    ...use("Bash", { command: "rm -rf build" }, 4000),
    { t: "approval", approvalId: "a1", toolName: "Bash", ts: 4001 },
  ];
  const st = stepsOf(items2);
  assert.deepEqual(st.map((s) => s.name), ["Bash", "Read", "Bash", "chat_reply", "chat_ask"], "room 工具也进; 等审批的置顶");
  assert.equal(st[3]!.target, "1 · x", "room 工具的摘要: 答哪条 · 说了什么");
  assert.equal(st[0]!.state, "wait"); assert.equal(st[0]!.target, "rm -rf build"); assert.equal(st[0]!.ms, undefined);
  assert.equal(st[1]!.state, "ok"); assert.equal(st[1]!.ms, 1); assert.equal(st[1]!.target, "a/x.ts");
  assert.equal(st[2]!.state, "fail", "Exit code 非 0 = 失败");
  assert.deepEqual([st[4]!.kind, st[4]!.to, st[4]!.room, st[4]!.msg, st[4]!.target], ["dispatch", "IrisVance0", "adhoc:025d0073", "9022196c.3", "请复核 Phase 1 的改动"], "派活类: 派给谁 / 哪个 room / 题");
  // 没回包又没审批 = 还在跑
  assert.equal(stepsOf(use("Read", { file_path: "/a" }, 0))[0]!.state, "run");
  assert.equal(stepsOf(use("Read", { file_path: "/a" }, 0), false)[0]!.state, "ok", "已收口的轮里没回包的调用不留永远转圈的步骤");
  // 回包里的 tool_use_error = 失败
  assert.equal(stepsOf(use("mcp__corps__room_open", {}, 0, "<tool_use_error>nope</tool_use_error>"))[0]!.state, "fail");
  assert.deepEqual(stepsOf([]), []);
  // 只调过 chat_reply 的轮 (e01884f6.15 那种「0 步」): 步骤里有它, 摘要带 re / status / 正文首行
  const only = stepsOf([...use("mcp__corps__chat_reply", { re: ["a.1", "a.2"], status: "progress", text: "已交代。\n第二行" }, 0, '{"ok":true}'), { t: "text", body: "收尾", ts: 1, final: true } as TurnItem], false);
  assert.deepEqual(only.map((s) => [s.name, s.target, !!s.final]), [["chat_reply", "a.1,a.2 · progress · 已交代。 第二行", false], ["Final reply", "收尾", true]]);
}

// ── 时间线摘要: Bash 优先 description, 否则剥掉开头的变量赋值 / cd 铺垫 ──
{
  assert.equal(bashSummary({ command: "S=/home/x/.corps/state/tmp/a/b; python3 $S/c.py", description: "回放缓存统计" }), "回放缓存统计", "有 description 就用它");
  assert.equal(bashSummary({ command: "S=/home/x/.corps/state/tmp/a/b/scratchpad; B=$(readlink -f ~/.local/bin/claude); ls $B $S" }), "ls $B $S", "连续赋值 (含 $(…)) 剥光");
  assert.equal(bashSummary({ command: "cd /p/x && S=/a/b && npm test -- --run" }), "npm test -- --run", "cd && 与赋值混着剥");
  assert.equal(bashSummary({ command: 'X="a b" git status' }), "git status", "引号值的赋值");
  assert.equal(bashSummary({ command: "export FOO=1; echo hi" }), "echo hi", "export 也算铺垫");
  assert.equal(bashSummary({ command: "S=/only/an/assignment" }), "S=/only/an/assignment", "整条都是赋值: 保留原样");
  assert.equal(stripLead("ls -la"), "ls -la");
  assert.equal(bashSummary({ command: "echo " + "x".repeat(100) }).length <= 57, true, "仍裁长");
  // 时间线 / 正在 都走它; hover 给完整命令
  const st = stepsOf(use("Bash", { command: "S=/a/b; ls $S", description: "列目录" }, 0, "ok"))[0]!;
  assert.equal(st.target, "列目录");
  assert.equal(st.full, "S=/a/b; ls $S");
  assert.equal(stepsOf(use("Read", { file_path: "/a/b.ts" }, 0, "x"))[0]!.full, undefined);
}

// ── activeLine: 「正在」只在这一轮没收口时给, 且不把 room 工具当「在干活」 ──
{
  const items = [...use("Bash", { command: "npm test" }, 5), ...use("mcp__corps__chat_reply", { re: "x" }, 9)];
  assert.equal(activeLine(items, true), undefined, "轮已收口 = 不给 (旧账)");
  assert.deepEqual(activeLine(items, false), { tool: "Bash", target: "npm test", at: 5 }, "跳过 chat_reply, 取最近一次真正的工具");
  assert.deepEqual(activeLine(use("mcp__corps__chat_reply", { re: "x" }, 9), false), { tool: "", target: "", at: 0 }, "只发过话 = 空 tool (前端写「处理中」)");
  assert.deepEqual(activeLine([], false), { tool: "", target: "", at: 0 }, "刚开轮");
}
// ── final reply: stepsOf 末尾附最后一步 (带类型/正文), 软收口回退最后一个动作之后的文字 ──
{
  const withFinal: TurnItem[] = [
    ...use("Read", { file_path: "/a/x.ts" }, 0, "ok"),
    { t: "text", body: "已把结果交给 z。\n第二行", ts: 1000, final: true },
  ];
  const st = stepsOf(withFinal, false, "t1");
  assert.equal(st.length, 2);
  const fin = st[1]!;
  assert.equal(fin.final, true);
  assert.equal(fin.name, "Final reply");
  assert.equal(fin.id, "final:t1");
  assert.equal(fin.text, "已把结果交给 z。\n第二行");
  assert.equal(fin.target, "已把结果交给 z。 第二行");
  assert.equal(fin.state, "ok");
  const soft: TurnItem[] = [
    ...use("Bash", { command: "ls" }, 0, "ok"),
    { t: "text", body: "途中一句", ts: 500, final: false },
    { t: "text", body: "最后一句", ts: 900 },
  ];
  assert.equal(stepsOf(soft, false).find((s) => s.final)!.text, "最后一句", "软收口: 已结束的轮取最后一个动作之后的文字");
  assert.equal(stepsOf(soft, true).some((s) => s.final), false, "进行中且无 final 标记: 途中话不当成 final reply");
  // 工具调用之间的话 = reasoning: 作为 say 步骤按发生先后穿插, final reply 不在其中重复
  assert.deepEqual(stepsOf(soft, false).map((s) => [s.kind, s.text ?? s.name]), [["run", "Bash"], ["say", "途中一句"], ["other", "最后一句"]], "途中话进时间线, 末句仍是 final");
  assert.deepEqual(stepsOf(soft, true).map((s) => s.kind), ["run", "say", "say"], "进行中且无 final 标记: 两句都是 reasoning");
  const mixed: TurnItem[] = [
    { t: "text", body: "先看一下", ts: 1 }, ...use("Read", { file_path: "/a/b.ts" }, 2, "x"), { t: "text", body: "  ", ts: 3 },
    { t: "text", body: "再改", ts: 4 }, ...use("Edit", { file_path: "/a/b.ts" }, 5, "ok"), { t: "text", body: "收尾", ts: 9, final: true },
  ];
  assert.deepEqual(stepsOf(mixed, false).map((s) => s.kind === "say" ? "say:" + s.text : s.name), ["say:先看一下", "Read", "say:再改", "Edit", "Final reply"], "空白话不进; 顺序 = 发生先后");
  assert.ok(stepsOf([{ t: "text", body: "x".repeat(7000), ts: 1 }, ...use("Read", { file_path: "/a" }, 2, "x")], false)[0]!.text!.length < 6100, "say 正文截尾");
  assert.deepEqual(stepsOf([{ t: "text", body: "hello", ts: 1, final: true }], false).map((s) => [s.final === true, s.name]), [[true, "Final reply"]], "只有对话没有工具: final reply 是唯一一步");
}
console.log("turn-digest ok");
