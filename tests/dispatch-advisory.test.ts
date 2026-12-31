// 派活回包 advisory (shared/dispatch-advisory.ts 纯核 + daemon/worktree-probe.ts git 探针)。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dispatchAdvisory, heldByUid, linkedWorktreeOf, overlapsOf, parseStatusZ, parseWorktreeList, type WorkSpot,
} from "../src/shared/dispatch-advisory.js";
import { createWorktreeProbe, within } from "../src/daemon/worktree-probe.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), H1 = H("U1");

// ── heldByUid: 跨 room, 不含自派步骤 / 已关的 ──
{
  const G = room("chat:wrG", [A, B, H1]);
  const D = room("dm:x", [A, C]);
  const q1 = say(G, { author: A, kind: "ask", to: [B], text: "修好导出按钮。再补测试", origin: "tool" });
  const q2 = say(G, { author: A, kind: "task", to: [B], text: "改 room-view 读模型", origin: "tool" });
  say(D, { author: A, kind: "ask", to: [C], text: "查配置", origin: "tool" });
  say(D, { author: C, kind: "task", to: [C], text: "自派一步", origin: "tool" });
  const q4 = say(D, { author: A, kind: "ask", to: [C], text: "已关的", origin: "tool" });
  say(D, { author: C, kind: "reply", re: [q4.id], status: "done", text: "好了", origin: "tool" });
  const held = heldByUid([G, D]);
  assert.deepEqual(held.get(B.id)!.map((d) => d.msg), [q1.id, q2.id]);
  assert.equal(held.get(B.id)![0]!.title, "修好导出按钮 再补测试", "题 = dutyFacts.title (第一句)");
  assert.equal(held.get(C.id)!.length, 1, "自派步骤与已关的不算");
  assert.equal(held.get(A.id), undefined);
}

// ── overlapsOf / dispatchAdvisory ──
const spot = (name: string, tree: string, files: string[]): WorkSpot => ({ name, tree, files });
{
  const me = spot("fix", "/r/wt/a", ["src/a.ts", "CHANGELOG.md", "src/b.ts"]);
  const others = [
    me,
    spot("docs", "/r/wt/b", ["CHANGELOG.md", "README.md", "src/a.ts"]),
    spot("ops", "/r/wt/a", []),
    spot("idle", "/r/wt/c", ["x.ts"]),
  ];
  assert.deepEqual(overlapsOf(me, others), [
    { name: "docs", files: ["CHANGELOG.md", "src/a.ts"] },
    { name: "ops", shared: true },
  ], "同名滤掉; 同 tree = shared; 不相交的不列");

  const held = [1, 2, 3, 4].map((i) => ({ msg: "abcd1234." + i, title: i === 2 ? "很长".repeat(30) : "第 " + i + " 件活" }));
  const text = dispatchAdvisory([{ name: "fix", held, spot: me }], others)!;
  assert.match(text, /^\.fix 手上还有 4 件未交代 \(abcd1234\.1 第 1 件活; abcd1234\.2 (很长)+…; abcd1234\.3 第 3 件活 等 4 件\)。/);
  assert.match(text, /\.fix 所在 worktree 与 \.ops 共用; 与 \.docs \(CHANGELOG\.md, src\/a\.ts\) 改动相交。$/);
  console.log("示例 advisory: " + text);

  assert.equal(dispatchAdvisory([{ name: "fix", held: [] }], others), undefined, "没手上的活、不在 worktree = 不出字段");
  assert.equal(dispatchAdvisory([{ name: "fix", held: [], spot: spot("fix", "/r/wt/z", ["q"]) }], others), undefined);
  assert.equal(dispatchAdvisory([], others), undefined);

  const many = spot("m", "/t", Array.from({ length: 7 }, (_, i) => "f" + i));
  const t2 = dispatchAdvisory([{ name: "m", held: [], spot: many }],
    [spot("p1", "/u1", many.files), spot("p2", "/t", []), spot("p3", "/u3", ["f0"]), spot("p4", "/u4", ["f1"])])!;
  assert.match(t2, /\.p1 \(f0, f1, f2, f3 \(\+3\)\)/, "文件最多 4 个 + 余数");
  assert.match(t2, / 等 4 人。$/, "最多列 3 人");
}

// ── git 输出解析 ──
{
  const list = parseWorktreeList("worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /r/.claude/worktrees/x\nHEAD bbb\nbranch refs/heads/wt/x\n\nworktree /r/.claude/worktrees/d\nHEAD ccc\ndetached\n");
  assert.deepEqual(list.map((e) => e.path), ["/r", "/r/.claude/worktrees/x", "/r/.claude/worktrees/d"]);
  assert.equal(list[0]!.branch, "refs/heads/main");
  assert.equal(linkedWorktreeOf(list, "/r/.claude/worktrees/x/src"), list[1], "最长前缀");
  assert.equal(linkedWorktreeOf(list, "/r/src"), undefined, "主 worktree 不算");
  assert.equal(linkedWorktreeOf(list, "/r/.claude/worktrees/xy"), undefined, "前缀要到目录边界");
  assert.equal(linkedWorktreeOf(list, "/elsewhere"), undefined);
  assert.deepEqual(parseStatusZ(" M src/a.ts\0R  new.ts\0old.ts\0?? tmp/\0"), ["src/a.ts", "new.ts", "old.ts", "tmp/"]);
  assert.deepEqual(parseStatusZ(""), []);
}

// ── 真 git: 探针 + 缓存 + 失败省略 ──
{
  const root = realpathSync(mkdtempSync(join(tmpdir(), "advisory-")));
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, ...a], { stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  try {
    const main = join(root, "main");
    execFileSync("git", ["init", "-q", "-b", "main", main]);
    writeFileSync(join(main, "a.ts"), "1"); writeFileSync(join(main, "b.ts"), "1");
    g(main, "add", "."); g(main, "commit", "-qm", "init");
    const wt = join(main, ".claude", "worktrees", "x");
    g(main, "worktree", "add", "-q", "-b", "wt/x", wt, "main");
    writeFileSync(join(wt, "a.ts"), "2"); g(wt, "commit", "-qam", "a");
    writeFileSync(join(wt, "b.ts"), "2"); writeFileSync(join(wt, "c.ts"), "new");
    // 主干之后前进也不影响: merge-base..HEAD 只算分支自己的提交
    writeFileSync(join(main, "z.ts"), "1"); g(main, "add", "."); g(main, "commit", "-qm", "z");

    let t = 0;
    const probe = createWorktreeProbe({ now: () => t, ttlMs: 1000 });
    const r = await probe(join(wt));
    assert.deepEqual({ tree: r!.tree, files: [...r!.files].sort() }, { tree: wt, files: ["a.ts", "b.ts", "c.ts"] });
    assert.equal(await probe(main), undefined, "主 worktree = 不探");
    assert.equal(await probe(join(root, "nope")), undefined, "不存在的目录 = 省略, 不抛");
    assert.equal(await probe(root), undefined, "不在 git 里 = 省略");

    writeFileSync(join(wt, "d.ts"), "new");
    assert.equal((await probe(wt))!.files.includes("d.ts"), false, "ttl 内走缓存");
    t = 5000;
    assert.equal((await probe(wt))!.files.includes("d.ts"), true, "过期重探");
  } finally { rmSync(root, { recursive: true, force: true }); }

  assert.equal(await within(new Promise<string>(() => {}), 20), undefined, "超时 = undefined");
  assert.equal(await within(Promise.reject(new Error("x")), 20), undefined);
  assert.equal(await within(Promise.resolve("v"), 20), "v");
}

console.log("dispatch-advisory ok");
