// 本轮提交 diff (shared/commit-diff.ts 纯函数 + /api/diff 路由): sha 候选 / 仓库目录 / git show 解析,
// 以及路由判定 —— 轮不可见 404、sha 不在这一轮提过的集合里 403、没接 git 读口 available:false、真仓库里取得到 diff。
// 跑法: npx tsx tests/commit-diff.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { createChatRoutes } from "../src/shared/chat-http.js";
import { parsePatch, parseShow, wholePatch, repoDirs, shaAllowed, shaCandidates, showArgs, SHOW_FORMAT, turnShas } from "../src/shared/commit-diff.js";
import type { DetailStore, TurnDetailRecord, TurnItem } from "../src/shared/detail-store.js";
import { createGitCommitReader, runGit } from "../src/shared/git-show.js";

const use = (id: string, toolName: string, toolInput: unknown, ts = 1): TurnItem => ({ t: "tool_use", toolUseId: id, toolName, toolInput, ts });
const res = (id: string, body: string, ts = 2): TurnItem => ({ t: "tool_result", toolUseId: id, body, ts });

// ── sha 候选 ──
{
  const items: TurnItem[] = [
    use("a", "mcp__corps__chat_reply", { text: "做完了\nabc1234 是提交\ncommit `def5678a`", re: ["31b5abae.4"] }),
    res("a", "push: 791e18e..928a114  main -> main"),
    { t: "text", body: "看 ABCDEF1 (大写不算) / xabc1234 (粘着字母不算) / 12345 (太短)", ts: 3 },
  ];
  const c = shaCandidates(items);
  assert.ok(c.includes("abc1234"), "换行开头的 sha (入参按字符串遍历, 不经 JSON 转义): " + c);
  assert.ok(c.includes("def5678a") && c.includes("791e18e") && c.includes("928a114"), "反引号里 / push 区间两端: " + c);
  assert.ok(!c.includes("abcdef1") && !c.some((x) => x.length < 7), "大写 / 过短不算: " + c);
  assert.ok(c.includes("31b5abae"), "8 位 hex 的行 id 也会进候选 (是不是 commit 交给 git 判)");
}
// digest 认出的提交也在集合里; 前缀互认
{
  const items: TurnItem[] = [use("g", "Bash", { command: "git commit -m x" }), res("g", "[wt/x 1a2b3c4] x\n 1 file changed")];
  assert.ok(turnShas(items).includes("1a2b3c4"));
  assert.ok(shaAllowed(["1a2b3c4"], "1a2b3c4d5e"), "请求更长 (chip 9 位 / 全 40 位)");
  assert.ok(shaAllowed(["1a2b3c4d5e6f"], "1a2b3c4"), "请求更短 (digest 7 位)");
  assert.ok(!shaAllowed(["1a2b3c4"], "1a2b3c"), "不足 7 位不认");
  assert.ok(!shaAllowed(["1a2b3c4"], "1a2b3c5"), "不是前缀");
  assert.ok(!shaAllowed(["1a2b3c4"], "--output=x"), "非 hex 不认 (不会当 git 参数)");
}
// 仓库目录
{
  const items: TurnItem[] = [
    use("1", "Bash", { command: "cd /repo/wt && git log" }), use("2", "Bash", { command: "cd sub; ls" }),
    use("3", "Bash", { command: "git -C '/other repo' show HEAD" }), use("4", "Bash", { command: "cd ~/x && ls" }),
    use("5", "Read", { file_path: "/nope" }), use("6", "Bash", { command: "echo cd /not-lead && ls" }),
  ];
  assert.deepEqual(repoDirs("/w", items, "/home/u"), ["/w", "/repo/wt", "/w/sub", "/other repo", "/home/u/x"], "cwd 在前, 之后按出现先后; 相对按 cwd 解析; ~ 按 home");
  assert.deepEqual(repoDirs(undefined, [use("1", "Bash", { command: "cd rel && ls" })]), [], "没有 cwd 时相对路径丢掉");
}
// git 参数: 只认 commit, 不跑外部 diff
{
  const a = showArgs("/r", "abc1234", true);
  assert.ok(a.includes("abc1234^{commit}") && a.includes("--no-ext-diff") && a.includes("--no-textconv") && a.includes("--patch") && a[a.length - 1] === "--");
  assert.ok(!showArgs("/r", "abc1234", false).includes("--patch"));
}
// 解析 (手写输出)
{
  const raw = `\x1e${"a".repeat(40)}\x1fa1b2c3d\x1fAl\x1f1700000000\x1fsubj\x1fbody line\n\x1e\n---\n a.ts | 2 +-\n b.bin | Bin 0 -> 3 bytes\n 2 files changed, 1 insertion(+), 1 deletion(-)\n\n` +
    "diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@ fn\n ctx\n-old\n+new\n\\ No newline at end of file\n" +
    "diff --git a/b.bin b/b.bin\nnew file mode 100644\nindex 0..3\nBinary files /dev/null and b/b.bin differ\n" +
    "diff --git a/old name.md b/new name.md\nsimilarity index 100%\nrename from old name.md\nrename to new name.md\n";
  const d = parseShow(raw)!;
  assert.equal(d.sha, "a".repeat(40)); assert.equal(d.short, "a1b2c3d"); assert.equal(d.at, 1700000000000); assert.equal(d.body, "body line");
  assert.equal(d.summary, "2 files changed, 1 insertion(+), 1 deletion(-)");
  assert.deepEqual(d.stat, ["a.ts | 2 +-", "b.bin | Bin 0 -> 3 bytes"], "--stat 文件行, 不含 --- 与末行");
  assert.equal(d.files.length, 3);
  const [f1, f2, f3] = d.files;
  assert.deepEqual([f1!.path, f1!.status, f1!.add, f1!.del, f1!.hunks.length, f1!.hunks[0]!.oldStart, f1!.hunks[0]!.lines.length], ["a.ts", "M", 1, 1, 1, 1, 4]);
  assert.deepEqual([f2!.path, f2!.status, f2!.binary], ["b.bin", "A", true]);
  assert.deepEqual([f3!.path, f3!.from, f3!.status, f3!.hunks.length], ["new name.md", "old name.md", "R", 0], "纯改名: 路径来自 rename to / diff --git 行");
  assert.equal(parseShow("not git output"), undefined);
  assert.equal(parseShow(`\x1e${"a".repeat(40)}\x1fx`), undefined, "截在头里 = 认不出");
  assert.deepEqual(parsePatch(""), []);
  assert.ok(d.patch.startsWith("diff --git a/a.ts b/a.ts\n") && d.patch.endsWith("rename to new name.md\n"), "patch = 原始 unified patch (从第一个 diff --git 起)");
}
// 截断的 patch 只留完整的文件 / hunk
{
  const f1 = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n\\ No newline at end of file\n";
  const h2 = "@@ -10 +10,2 @@ g\n-x\n+y\n+z\n";
  const f2 = "diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n" + h2;
  assert.equal(wholePatch(f1 + f2, false), f1 + f2, "没截断 = 原样");
  assert.equal(wholePatch(f1 + f2, true), f1 + f2, "截在末尾正好完整 = 全留");
  assert.equal(wholePatch(f1 + f2.slice(0, -3), true), f1 + f2.slice(0, -h2.length), "末行半截 / 末 hunk 缺行 = 留到上一个完整 hunk");
  assert.equal(wholePatch(f1 + "diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1,3 +1,3 @@\n a\n-b\n", true), f1, "末文件一个完整 hunk 都没有 = 整个丢");
  assert.equal(wholePatch(f1 + "diff --git a/c b/c\nnew file mode 100644\nindex 0..3\n", true), f1, "末文件只有头 (看不出完整与否) = 丢");
  assert.equal(wholePatch(f1.slice(0, -5), true), f1.slice(0, f1.indexOf("\\")), "「\\ No newline」半截 = 丢那一行, hunk 本身完整");
  const p = wholePatch(f1 + f2.slice(0, -3), true);
  assert.deepEqual(parsePatch(p).map((f) => f.hunks.length), [1, 1], "截后的 patch 解析出的 hunk 都完整");
}

// ── 真仓库: reader + 路由 ──
const repo = mkdtempSync(join(tmpdir(), "corps-diff-"));
try {
  const git = (...a: string[]): string => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
  git("add", "."); git("commit", "-qm", "first");
  writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\n");
  writeFileSync(join(repo, "中文.md"), "hi\n");
  git("add", "."); git("commit", "-qm", "second: 改 a");
  const sha = git("rev-parse", "HEAD"), first = git("rev-parse", "HEAD~1"), blob = git("rev-parse", "HEAD:a.txt");
  const short = sha.slice(0, 7);

  // reader 本身: 真 git show / 上限截断 / 非 commit
  const reader = createGitCommitReader();
  const out = await reader.show(repo, sha, true);
  assert.ok(out && !out.truncated);
  const d = parseShow(out!.out)!;
  assert.equal(d.subject, "second: 改 a");
  assert.deepEqual(d.files.map((f) => [f.path, f.status, f.add, f.del]), [["a.txt", "M", 2, 1], ["中文.md", "A", 1, 0]], "core.quotePath=false: 中文路径不转义");
  const cut = await createGitCommitReader({ maxBytes: 300 }).show(repo, sha, true);
  assert.ok(cut && cut.truncated && Buffer.byteLength(cut.out) <= 300, "超上限 = 截断并标 truncated");
  assert.equal(await reader.show(repo, blob, true), undefined, "blob sha 不给看 (^{commit})");
  assert.equal(await runGit(["-C", join(repo, "nope"), "show"]), undefined, "目录不对 = undefined");

  // 路由
  const turn = (id: string, cwd: string | undefined, items: TurnItem[]): TurnDetailRecord =>
    ({ kind: "turn", id, createdAt: 1, updatedAt: 2, closed: true, target: "chat:wrG#alice", ...(cwd ? { cwd } : {}), items }) as TurnDetailRecord;
  const recs: TurnDetailRecord[] = [
    turn("tc", repo, [use("g", "Bash", { command: "git commit -am x" }), res("g", `[main ${short}] second\n 2 files changed`)]),
    // 交代那一轮: 提交在更早的轮, 这里只在 chat_reply 正文里写了 commit <sha>; cwd 没记, 仓库从 cd 前缀来
    turn("th", undefined, [use("c", "Bash", { command: `cd ${repo} && npm test` }), res("c", "ok"), use("r", "mcp__corps__chat_reply", { text: `做完了 commit ${first.slice(0, 9)}`, status: "done" })]),
  ];
  const store = { get: (id: string) => recs.find((r) => r.id === id), list: () => recs } as unknown as DetailStore;
  const authn = { authn: () => ({ who: { kind: "human" as const, id: "t" }, all: true }) };
  const withGit = createChatRoutes(store, undefined, undefined, undefined, undefined, undefined, undefined, authn, undefined, reader);
  const noGit = createChatRoutes(store, undefined, undefined, undefined, undefined, undefined, undefined, authn);
  const call = (routes: typeof withGit, q: string): Promise<{ status: number; body: any }> => new Promise((resolve) => {
    const r = { statusCode: 0, setHeader() {}, end: (b: string) => resolve({ status: r.statusCode, body: JSON.parse(b) }) };
    routes.diff({ headers: {} } as IncomingMessage, r as unknown as ServerResponse, new URL("http://x/?" + q));
  });

  assert.equal((await call(withGit, "id=x&turn=nope&sha=" + short)).status, 404, "没有这一轮 = 404");
  assert.deepEqual((await call(noGit, "id=x&turn=tc&sha=" + short)).body, { ok: true, available: false }, "没注入 git 读口 = available:false");
  assert.equal((await call(noGit, "id=x&turn=nope")).status, 404, "没读口也先判轮: 看不见的轮仍是 404");

  const list = await call(withGit, "id=x&turn=tc");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.commits.map((c: { sha: string; subject: string; summary: string }) => [c.sha, c.subject, /2 files changed/.test(c.summary)]), [[sha, "second: 改 a", true]], "不给 sha = 列出这一轮 digest 认出的提交 + --stat 摘要");

  const one = await call(withGit, "id=x&turn=tc&sha=" + sha.slice(0, 9));
  assert.equal(one.status, 200);
  assert.equal(one.body.commit.sha, sha);
  assert.equal(one.body.commit.files[0].hunks[0].lines.filter((l: string) => l.startsWith("+")).length, 2);
  assert.equal(one.body.truncated, false);
  assert.match(one.body.commit.patch, /^diff --git a\/a\.txt b\/a\.txt\n[\s\S]*\+hi\n$/, "回包带原始 patch (diff2html 吃它), 老字段 files 仍在");

  assert.equal((await call(withGit, "id=x&turn=tc&sha=" + first.slice(0, 9))).status, 403, "仓库里有、但这一轮没提过 = 403");
  assert.equal((await call(withGit, "id=x&turn=tc&sha=xyz")).status, 400, "sha 格式不对 = 400");

  const hand = await call(withGit, "id=x&turn=th&sha=" + first.slice(0, 9));
  assert.equal(hand.status, 200, "交代卡: 正文里写的 commit 可看, 仓库从 `cd <dir> &&` 来: " + JSON.stringify(hand.body));
  assert.equal(hand.body.commit.subject, "first");
  assert.equal((await call(withGit, "id=x&turn=th&sha=" + short)).status, 403, "交代那一轮没提过的 sha = 403");

  // 提过、但哪个仓库都不认得 (比如正文里的行 id) = 404
  recs.push(turn("tx", repo, [use("r", "mcp__corps__chat_reply", { text: "commit deadbeef0" })]));
  assert.equal((await call(withGit, "id=x&turn=tx&sha=deadbeef0")).status, 404);
  assert.ok(SHOW_FORMAT.includes("%H"));
} finally {
  rmSync(repo, { recursive: true, force: true });
}
console.log("commit-diff: sha 候选 / 仓库目录 / git show 解析 / /api/diff 的 404 · 403 · 400 · available:false 与真仓库取 diff 全部通过");
