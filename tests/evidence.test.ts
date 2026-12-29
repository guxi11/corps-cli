// 验收证据核验 (warn): 纯判定 + 真探针 (临时 git 仓) + unverified 落进账本行 / rolepage 线上形状。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceProbeIn } from "../src/daemon/evidence-probe.js";
import { evidenceRefusal, verifyEvidence, type EvidenceProbe } from "../src/shared/evidence.js";
import { toRoomMsg } from "../src/shared/room-view.js";
import { ConfigSchema } from "../src/shared/config.js";
import { room as mkRoom, say, uid, W } from "./room-fixture.js";

const none: EvidenceProbe = { commit: async () => false, path: async () => false };
const all: EvidenceProbe = { commit: async () => true, path: async () => true };

// ① 纯判定
{
  const t = "做完了。commit 1a2b3c4d\nARTIFACT: docs/x.md\nARTIFACT: /tmp/y.txt";
  const v = await verifyEvidence(t, none);
  assert.deepEqual(v.unverified, ["commit 1a2b3c4", "ARTIFACT docs/x.md", "ARTIFACT /tmp/y.txt"], "全查无 = 逐条列出 (sha 取 7 位)");
  assert.equal(v.checked, 3);
  assert.deepEqual((await verifyEvidence(t, all)).unverified, [], "全核到 = 空");
  const mixed = await verifyEvidence(t, { commit: async () => true, path: async (p) => p.startsWith("docs/") });
  assert.deepEqual(mixed.unverified, ["ARTIFACT /tmp/y.txt"], "只列查无的那条");
  // 没点名任何证据 = 不核、放行 (正则漏抽 = 放行)
  const bare = await verifyEvidence("改好了, 测试都过。", none);
  assert.deepEqual(bare, { unverified: [], skipped: false, checked: 0 });
  // 逃生口
  const skipped = await verifyEvidence("commit deadbeef (别仓) evidence:skip", none);
  assert.deepEqual(skipped, { unverified: [], skipped: true, checked: 0 }, "evidence:skip 整条不核");
  assert.equal((await verifyEvidence("ARTIFACT: a.md\nevidence：skip", none)).skipped, true, "全角冒号也认");
  // 探针抛错 = 查不到, 不抛出
  const boom: EvidenceProbe = { commit: async () => { throw new Error("x"); }, path: async () => true };
  assert.deepEqual((await verifyEvidence("commit abcdef1", boom)).unverified, ["commit abcdef1"]);
  // 上限
  const many = "commit " + Array.from({ length: 30 }, (_, i) => (0xabcde00 + i).toString(16)).join(", ");
  assert.equal((await verifyEvidence(many, none)).checked, 20, "最多核 20 条");
  assert.match(evidenceRefusal(["commit abc1234"]), /commit abc1234.*evidence:skip/s);
}

// ② 真探针: 临时 git 仓
{
  const dir = mkdtempSync(join(tmpdir(), "evidence-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  git("init", "-q");
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "x.md"), "hi");
  git("add", "."); git("commit", "-qm", "init");
  const sha = git("rev-parse", "--short=7", "HEAD");
  const p = evidenceProbeIn(dir);
  assert.equal(await p.commit(sha), true, "真 commit 核得到");
  assert.equal(await p.commit("0000000"), false, "不存在的 sha 核不到");
  assert.equal(await p.path("docs/x.md"), true, "相对路径按 workspace 解");
  assert.equal(await p.path(join(dir, "docs", "x.md")), true, "绝对路径");
  assert.equal(await p.path("docs/nope.md"), false);
  const treeSha = git("rev-parse", "--short=7", "HEAD^{tree}");
  assert.equal(await p.commit(treeSha), false, "tree 不是 commit");
  const noRepo = evidenceProbeIn(mkdtempSync(join(tmpdir(), "evidence-nogit-")));
  assert.equal(await noRepo.commit(sha), false, "别仓 / 非仓: 查不到 = false, 不抛");
  assert.equal(await evidenceProbeIn(undefined).commit(sha), false, "认不出 workspace = 查不到");
  const real = await verifyEvidence(`commit ${sha}\nARTIFACT: docs/x.md`, p);
  assert.deepEqual(real.unverified, [], "真证据端到端通过");
}

// ③ judge 只搬字段 (保持纯): unverified 落进行并出现在线上形状; 空 = 不落字段
{
  const A = W(uid(1)), B = W(uid(2));
  const s = mkRoom("dm:x|y", [A, B]);
  const task = say(s, { author: A, kind: "task", text: "做", to: [B] });
  const done = say(s, { author: B, kind: "reply", text: "ok commit abcdef1", re: [task.id], status: "done", statusGiven: true, unverified: ["commit abcdef1"] });
  assert.deepEqual(done.unverified, ["commit abcdef1"]);
  assert.deepEqual(done.closes?.length, 1, "warn 不影响关账");
  assert.deepEqual(toRoomMsg(done, { nameOf: () => "x" } as never).unverified, ["commit abcdef1"], "rolepage 线上形状带 unverified");
  const t2 = say(s, { author: A, kind: "task", text: "再做", to: [B] });
  const clean = say(s, { author: B, kind: "reply", text: "ok", re: [t2.id], status: "done", statusGiven: true, unverified: [] });
  assert.equal("unverified" in clean, false, "空数组不落字段");
}

// ④ 配置: 缺省 warn, 可改
{
  const base = (rooms: unknown) => ConfigSchema.parse({ rooms });
  assert.equal(base({}).rooms.evidence.mode, "warn");
  assert.equal(base({ evidence: { mode: "block" } }).rooms.evidence.mode, "block");
  assert.throws(() => base({ evidence: { mode: "nope" } }));
}
console.log("evidence ok");
