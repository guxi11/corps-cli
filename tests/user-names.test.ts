import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { displayUser, humanDisplay, humanNamesOf, lastHumanOf, normUserName, parseMeCommand, userKeyOf, userNameOf, withUserName, USER_NAME_MAX } from "../src/shared/user-names.js";
import { loadUserNames, userNamesFile } from "../src/daemon/user-names.js";
import { renderGuideOpening } from "../src/daemon/onboarding.js";
import { renderMsgLine, type MsgRow, type Who } from "../src/shared/room.js";

// ── 规整 ─────────────────────────────────────────────────────────────
assert.equal(normUserName("  “张三”  "), "张三");
assert.equal(normUserName("@.Alice"), "Alice", "剥 @ . # 前缀: 点号名字是成员的地址");
assert.equal(normUserName("Li   Lei"), "Li Lei", "内部空白折叠");
assert.equal(normUserName(""), "");
assert.equal(normUserName("a\nb"), "", "换行不合法");
assert.equal(normUserName("x".repeat(USER_NAME_MAX)), "x".repeat(USER_NAME_MAX));
assert.equal(normUserName("x".repeat(USER_NAME_MAX + 1)), "", "过长不合法");

// ── 键 / 增删 / 显示 ─────────────────────────────────────────────────
const OPEN = "feishu:ou_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
assert.equal(userKeyOf("human:" + OPEN), OPEN);
assert.equal(userKeyOf("user:zhangsan"), "zhangsan");
const t1 = withUserName({}, "user:" + OPEN, "张三");
assert.deepEqual(t1, { [OPEN]: "张三" });
assert.equal(userNameOf(t1, OPEN), "张三", "user: / human: / 裸 id 同键");
assert.equal(userNameOf(t1, "human:" + OPEN), "张三");
assert.equal(displayUser(t1, OPEN), "张三");
assert.equal(displayUser(t1, "other"), "other", "没设名字 = 原 id");
const frozen = Object.freeze({ a: "x" });
assert.deepEqual(withUserName(frozen, "b", "y"), { a: "x", b: "y" });
assert.deepEqual(frozen, { a: "x" }, "不可变更新");
assert.deepEqual(withUserName(t1, OPEN, ""), {}, "空名 = 清除");
assert.equal(withUserName(t1, "", "z"), t1, "空 id 不写");
assert.deepEqual(humanNamesOf(t1), { ["human:" + OPEN]: "张三" }, "rolepage facts 的键形");
assert.equal(humanDisplay(t1, { kind: "human", id: OPEN }), "张三");
assert.equal(humanDisplay(t1, { kind: "wizard", id: "u1" }), undefined);

// ── /me ──────────────────────────────────────────────────────────────
assert.deepEqual(parseMeCommand("/me"), { op: "show" });
assert.deepEqual(parseMeCommand("/me clear"), { op: "clear" });
assert.deepEqual(parseMeCommand("/me 清除"), { op: "clear" });
assert.deepEqual(parseMeCommand("/me  张三 "), { op: "set", name: "张三" });
assert.deepEqual(parseMeCommand("/ME Bob"), { op: "set", name: "Bob" });
assert.equal(parseMeCommand("/me " + "x".repeat(40))?.op, "invalid");
assert.equal(parseMeCommand("/memo hi"), undefined, "不吃别的 /me 开头的词");
assert.equal(parseMeCommand("hello /me"), undefined);

// ── 引导里最近说话的人 ───────────────────────────────────────────────
const msg = (id: string, at: number, author: Who) => ({ seq: at, at, author });
assert.equal(lastHumanOf([{ msgs: [msg("1", 1, { kind: "human", id: "a" }), msg("2", 2, { kind: "wizard", id: "w" }), msg("3", 3, { kind: "human", id: "b" })] }]), "b");
assert.equal(lastHumanOf([{ msgs: [msg("1", 5, { kind: "human", id: "a" })] }, { msgs: [msg("2", 9, { kind: "human", id: "c" })] }]), "c", "跨 room 取最近");
assert.equal(lastHumanOf([{ msgs: [msg("1", 1, { kind: "wizard", id: "w" })] }]), undefined);

// ── 盘上读写 ─────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "user-names-"));
try {
  const a = loadUserNames(dir);
  assert.equal(a.nameOf(OPEN), "");
  assert.equal(a.set(OPEN, "张三"), true);
  assert.equal(a.set(OPEN, "x".repeat(99)), false, "非法名不落盘");
  assert.equal(a.nameOf(OPEN), "张三");
  assert.deepEqual(JSON.parse(readFileSync(userNamesFile(dir), "utf8")), { [OPEN]: "张三" });
  assert.equal(loadUserNames(dir).nameOf("user:" + OPEN), "张三", "重载仍在");
  assert.equal(a.set(OPEN, ""), true);
  assert.deepEqual(loadUserNames(dir).table(), {}, "清除落盘");
  assert.equal(a.set("", "z"), false);
} finally { rmSync(dir, { recursive: true, force: true }); }

// ── 显示接入: 房账本渲染 (wizard 读到的行) ───────────────────────────
const row = { op: "msg", id: "h1.3", seq: 3, author: { kind: "human", id: OPEN }, kind: "say", text: "你好", origin: "inbound" } as unknown as MsgRow;
const names = (tbl: Record<string, string>) => ({ nameOf: (w: Who) => (w.kind === "human" ? displayUser(tbl, w.id) : w.id), roomLabel: (r: string) => r });
assert.match(renderMsgLine(row, names({})), new RegExp("\\] " + OPEN + ": 你好"), "没设名字: 原 id");
assert.match(renderMsgLine(row, names(t1)), /\] 张三: 你好/, "设了名字: 名字");

// ── 引导会带上这一问 ─────────────────────────────────────────────────
assert.match(renderGuideOpening(), /userName/);
console.log("user-names: ok");
