// 派活回包 advisory (shared/dispatch-advisory.ts 纯核 + daemon/worktree-probe.ts git 探针)。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COLD_WAKE_CTX, coldAdviseMin, coldWakeFact, coldWakeVerdict, dispatchAdvisory, heldByUid, isColdWake, linkedWorktreeOf, overlapsOf, parseStatusZ, parseWorktreeList, type WorkSpot,
} from "../src/shared/dispatch-advisory.js";
import { createWorktreeProbe, within } from "../src/daemon/worktree-probe.js";
import { H, W, room, say, uid } from "./room-fixture.js";
import { ConfigSchema } from "../src/shared/config.js";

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

// ── 冷唤醒 (rooms.coldWake): 过 TTL 且 ctx ≥ 门槛才提; 门槛 0 = 关 ──
{
  const H_ = 3_600_000;
  // 实录: 空闲 6.6h、TTL 1h、ctx 236518 的成员被 chat_ask 叫醒, 那一轮 cache_creation=236518。
  const frank = { name: "FrankHill0", held: [], wake: { ctx: 236_518, idleMs: 6.6 * H_, ttlMs: H_ } };
  assert.equal(COLD_WAKE_CTX, 100_000);
  const text = dispatchAdvisory([frank], [], COLD_WAKE_CTX)!;
  assert.match(text, /^\.FrankHill0 缓存冷 \(空闲 6\.6h, TTL 1h\) · ctx 237k, 唤醒要整段重写 ~237k 缓存; 下次派前先掂量: /);
  assert.match(text, /白板 `spawn` 新成员接着做, 先 `room_read\(\{query\}\)` 搜它留下的记录/, "替代建议 = 白板 spawn + 搜记录");
  assert.match(text, /fork 冷源同样要重写/, "fork 冷源不省, 要说清");
  console.log("示例冷唤醒 advisory: " + text);

  assert.equal(dispatchAdvisory([frank], [], 0), undefined, "门槛 0 = 关");
  assert.equal(dispatchAdvisory([{ ...frank, wake: { ...frank.wake, idleMs: 30 * 60_000 } }], [], COLD_WAKE_CTX), undefined, "缓存还热 = 不提");
  assert.equal(dispatchAdvisory([{ ...frank, wake: { ...frank.wake, ctx: 90_000 } }], [], COLD_WAKE_CTX), undefined, "ctx 不到门槛 = 不提");
  assert.equal(dispatchAdvisory([{ ...frank, wake: undefined }], [], COLD_WAKE_CTX), undefined, "没有 transcript 事实 = 不判冷");
  assert.equal(isColdWake({ ctx: 100_000, idleMs: H_ + 1, ttlMs: H_ }, COLD_WAKE_CTX), true, "恰好到门槛算");
  assert.equal(isColdWake({ ctx: 100_000, idleMs: H_, ttlMs: H_ }, COLD_WAKE_CTX), false, "恰好 TTL 不算冷 (与 wakeCostOf 同口径: 超过才冷)");
  assert.match(coldWakeFact({ ...frank, wake: { ...frank.wake, idleMs: 90 * 60_000, ttlMs: 5 * 60_000 } }, COLD_WAKE_CTX)!, /空闲 1\.5h, TTL 5 分钟/);

  // 与手上未交代 / worktree 并列: 冷唤醒排在最前 (最贵的一条先说)。
  const both = dispatchAdvisory([{ ...frank, held: [{ msg: "abcd1234.1", title: "合并分支" }] }], [], COLD_WAKE_CTX)!;
  assert.ok(both.indexOf("缓存冷") < both.indexOf("手上还有 1 件"), both);
}

// ── 冷唤醒门 (coldWakeVerdict): 缺省 confirm 挡 · force 放行 · 缓存热 / 不到门槛 / 关 放行 ──
{
  const H_ = 3_600_000;
  const frank = { name: "FrankHill0", held: [], wake: { ctx: 236_518, idleMs: 6.6 * H_, ttlMs: H_ } };
  const warm = { name: "Warm", held: [], wake: { ctx: 400_000, idleMs: 10 * 60_000, ttlMs: H_ } };
  const small = { name: "Small", held: [], wake: { ctx: 40_000, idleMs: 9 * H_, ttlMs: H_ } };
  const defaults = ConfigSchema.parse({}).rooms.coldWake;

  const r = coldWakeVerdict([frank], defaults, false)!;
  assert.ok(r, "缺省配置 (confirm / 100k) 就挡");
  assert.match(r, /^未派出 \(没落行, 没唤醒对方\): \.FrankHill0 缓存冷 \(空闲 6\.6h, TTL 1h\) · ctx 237k, 唤醒要整段重写 ~237k 缓存。/, "事实: ctx / 空闲 / 估算重写量");
  assert.match(r, /替代做法: 不是非它那段上下文不可, 就白板 `spawn` 新成员接着做, 先 `room_read\(\{query\}\)` 搜它留下的记录/, "替代做法");
  assert.match(r, /`from` 它/, "必要时 from, 并说清冷源 fork 不省");
  assert.match(r, /加上参数 `force: true` 再发一次 \(工具表里没列 force 也照写/, "确认参数写在理由里 —— 老客户端只看得到这句");
  console.log("示例拒派理由: " + r);
  assert.equal(coldWakeVerdict([frank], undefined, false), r, "没有配置段 = 同缺省");

  assert.equal(coldWakeVerdict([frank], defaults, true), undefined, "force 放行");
  assert.equal(coldWakeVerdict([warm], defaults, false), undefined, "缓存热 (TTL 内) 不挡, ctx 再大也不挡");
  assert.equal(coldWakeVerdict([small], defaults, false), undefined, "冷但 ctx 不到门槛不挡");
  assert.equal(coldWakeVerdict([{ name: "NoTranscript", held: [] }], defaults, false), undefined, "没有本机 transcript 事实 (远端 / 没跑过) 不判");
  assert.equal(coldWakeVerdict([frank], { ...defaults, ctxMin: 0 }, false), undefined, "ctxMin 0 = 关");
  assert.equal(coldWakeVerdict([frank], { ...defaults, ctxMin: 300_000 }, false), undefined, "门槛现读配置: 调高就放行");
  assert.ok(coldWakeVerdict([small], { ...defaults, ctxMin: 30_000 }, false), "门槛现读配置: 调低就挡");
  assert.equal(coldWakeVerdict([frank], { ...defaults, mode: "advise" }, false), undefined, "advise 模式不挡");

  const two = coldWakeVerdict([warm, frank, small, { ...frank, name: "Other" }], defaults, false)!;
  assert.ok(two.includes(".FrankHill0 缓存冷") && two.includes(".Other 缓存冷") && !two.includes(".Warm") && !two.includes(".Small"), "多收件人: 只列命中的, 一个命中整条不派");

  // advisory 里的冷唤醒行只在 advise 模式出现 (confirm 要么挡了、要么带 force 确认过)。
  assert.equal(coldAdviseMin(defaults), 0);
  assert.equal(coldAdviseMin({ mode: "advise", ctxMin: 150_000 }), 150_000);
  assert.equal(coldAdviseMin({ mode: "advise" }), COLD_WAKE_CTX);
}

// ── 配置: rooms.coldWake 缺省 = 100k 门槛 + confirm (默认就挡) ──
{
  const c = ConfigSchema.parse({});
  assert.deepEqual(c.rooms.coldWake, { ctxMin: COLD_WAKE_CTX, mode: "confirm" });
  assert.equal(ConfigSchema.parse({ rooms: { coldWake: { mode: "advise", ctxMin: 0 } } }).rooms.coldWake.mode, "advise");
  assert.throws(() => ConfigSchema.parse({ rooms: { coldWake: { mode: "block" } } }), "只认 confirm / advise");
}

console.log("dispatch-advisory ok");
