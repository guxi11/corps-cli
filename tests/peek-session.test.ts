// peek_peer 的 `session`: 读旧会话 / list / sid 直读 / 报错文案 + sid 轨迹的落盘与解析。
// 转录用真 jsonl (claude 形状), 读口注入, 不起 daemon。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCurrentRef, peekSession, sessionPeekDenial, type PeekSessionDeps } from "../src/daemon/peek-session.js";
import { withSidTrail } from "../src/daemon/sid-trail-store.js";
import { loadMirrorStore } from "../src/daemon/mirror-store.js";
import { receptionDenial } from "../src/shared/external.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { matchSidPrefix, noteSid, parseSessionRef, sidByAge, TRAIL_SIDS_MAX, trimTrails, TRAIL_TARGETS_MAX } from "../src/shared/sid-trail.js";

const root = mkdtempSync(join(tmpdir(), "peek-session-"));
let ts = Date.parse("2026-12-01T10:00:00Z");
const stamp = (): string => new Date((ts += 1000)).toISOString();
const user = (t: string): string => JSON.stringify({ type: "user", timestamp: stamp(), message: { role: "user", content: t } }) + "\n";
const asst = (t: string): string => JSON.stringify({ type: "assistant", timestamp: stamp(), message: { role: "assistant", model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [{ type: "text", text: t }] } }) + "\n";
const SID = (n: number): string => n.toString(16).padStart(8, "0") + "-0000-4000-8000-000000000000";
const transcripts = new Map<string, string>();
const put = (sid: string, ...lines: string[]): void => { const p = join(root, sid + ".jsonl"); writeFileSync(p, lines.join("")); transcripts.set(sid, p); };

// ── 纯: 参数解析 / 序号 / 前缀 ──
assert.deepEqual(parseSessionRef("list"), { kind: "list" });
assert.deepEqual(parseSessionRef("prev"), { kind: "age", n: 1 });
assert.deepEqual(parseSessionRef(" 2 "), { kind: "age", n: 2 });
assert.deepEqual(parseSessionRef("0"), { kind: "age", n: 0 });
assert.deepEqual(parseSessionRef("last"), { kind: "age", n: 0 });
assert.deepEqual(parseSessionRef("AB12CD34"), { kind: "sid", sid: "ab12cd34" });
assert.equal(parseSessionRef("").kind, "bad");
assert.equal(parseSessionRef("昨天那个").kind, "bad");
assert.equal(parseSessionRef("-12").kind, "bad", "负号没有意义");
assert.equal(parseSessionRef("abc").kind, "bad", "太短的十六进制不当 sid 前缀");
assert.equal(sidByAge(["a", "b", "c"], 0), "c"); assert.equal(sidByAge(["a", "b", "c"], 2), "a"); assert.equal(sidByAge(["a", "b", "c"], 3), undefined);
assert.deepEqual(matchSidPrefix(["abcdef01", "abcdef02", "zzz"], "abcdef0"), { error: "ambiguous" });
assert.deepEqual(matchSidPrefix(["abcdef01", "abcdef02"], "abcdef02"), { sid: "abcdef02" });
assert.deepEqual(matchSidPrefix(["abcdef01"], "ffffff"), { error: "none" });
assert.equal(noteSid({ sids: ["a", "b"], at: 1 }, "b", 2).at, 1, "同一个 = 不变");
assert.deepEqual(noteSid({ sids: ["a", "b"], at: 1 }, "a", 2).sids, ["b", "a"], "resume 回旧 sid = 挪到末尾");
assert.equal(noteSid({ sids: Array.from({ length: TRAIL_SIDS_MAX }, (_, i) => "s" + i), at: 1 }, "new", 2).sids.length, TRAIL_SIDS_MAX, "有上限");
{
  const big = Object.fromEntries(Array.from({ length: TRAIL_TARGETS_MAX + 5 }, (_, i) => ["t" + i, { sids: ["x"], at: i }]));
  const kept = trimTrails(big);
  assert.equal(Object.keys(kept).length, TRAIL_TARGETS_MAX); assert.ok(!("t0" in kept) && "t" + (TRAIL_TARGETS_MAX + 4) in kept, "丢最久没动的");
}

// ── 轨迹落盘: 绑定换 sid 被记下, 删绑定不删轨迹, 重开仍在 ──
{
  const f = join(root, "mirror.json"), tf = join(root, "sid-trail.json");
  const mk = (sid: string) => ({ sessionId: sid, jsonlPath: "/x/" + sid + ".jsonl" });
  const s1 = withSidTrail(loadMirrorStore(f), tf, () => 1);
  assert.deepEqual(s1.sidsOf("chat:x"), [], "没绑定也没轨迹 = 空");
  s1.set("chat:x", mk(SID(1)));
  s1.set("chat:x", { ...mk(SID(1)), model: "m" });           // 同 sid 重写: 不重复记
  s1.set("chat:x", mk(SID(2)));                              // /new 或 /clear: 换了 sid
  s1.merge({ "chat:x": mk(SID(3)), "chat:y": mk(SID(9)) });  // merge 路径也记
  assert.deepEqual(s1.sidsOf("chat:x"), [SID(1), SID(2), SID(3)]);
  s1.drop("chat:x");                                         // stop_wizard end / forget
  assert.equal(s1.get("chat:x"), undefined, "绑定删了");
  assert.deepEqual(s1.sidsOf("chat:x"), [SID(1), SID(2), SID(3)], "轨迹还在: 结束 / forget 之后旧会话仍认得出");
  const s2 = withSidTrail(loadMirrorStore(f), tf);
  assert.deepEqual(s2.sidsOf("chat:x"), [SID(1), SID(2), SID(3)], "重开 (reload) 仍在");
  assert.equal(s2.ownerOfSid().get(SID(2)), "chat:x"); assert.equal(s2.ownerOfSid().get(SID(9)), "chat:y");
  assert.deepEqual(s2.targets().sort(), ["chat:x", "chat:y"]);
  // 升级前就有的绑定: 启动时记成「当前」, 轨迹从这里起算。
  const f2 = join(root, "mirror2.json");
  loadMirrorStore(f2).set("chat:old", mk(SID(7)));
  assert.deepEqual(withSidTrail(loadMirrorStore(f2), join(root, "sid-trail2.json")).sidsOf("chat:old"), [SID(7)]);
}

// ── peekSession ──
put(SID(1), user("第一个会话: 问迁移"), asst("迁移方案 A"));
put(SID(2), user("第二个会话: 问发版"), asst("发版步骤如下"), user("再问一句回滚"), asst("回滚用 git revert"));
put(SID(3), user("第三个 (当前) 会话"), asst("当前的回答"));
put(SID(4), user("fork 来源会话的问题"), asst("fork 来源的回答"));
const bound = new Set(["chat:me"]);
const deps = (over: Partial<PeekSessionDeps> = {}): PeekSessionDeps => ({
  sidsOf: (t) => (t === "chat:me" || t === "chat:gone" ? [SID(1), SID(2), SID(3)] : []),
  bound: (t) => bound.has(t),
  ancestorOf: (t) => (t === "chat:me" ? SID(4) : undefined),
  knownSids: () => new Map([[SID(1), "chat:gone"], [SID(2), "chat:gone"], [SID(3), "chat:gone"]]),
  findJsonl: (sid) => transcripts.get(sid),
  label: (t) => "." + t.slice(5),
  ...over,
});
const now = ts + 60_000;
const ok = (r: ReturnType<typeof peekSession>): string => { assert.ok(r.ok, JSON.stringify(r)); return (r as { text: string }).text; };
const bad = (r: ReturnType<typeof peekSession>): { status: number; reason: string } => { assert.ok(!r.ok, "应当失败"); return r as { status: number; reason: string; ok: false }; };

{ // prev = 上一个 (当前是 SID(3))
  const t = ok(peekSession(deps(), "chat:me", "prev", 6, now));
  assert.match(t.split("\n")[0]!, /\.me · 旧会话 00000002 \(往前第 1 个会话\) · 最后写入 .* · 只读历史/);
  assert.match(t, /第二个会话: 问发版/); assert.match(t, /回滚用 git revert/); assert.ok(!t.includes("第三个"), "不混进当前会话");
}
{ // 数字 2 = 上上个; turns 限来回数
  assert.match(ok(peekSession(deps(), "chat:me", "2", 6, now)), /第一个会话: 问迁移/);
  const one = ok(peekSession(deps(), "chat:me", "1", 1, now));
  assert.ok(one.includes("再问一句回滚") && !one.includes("问发版"), "turns=1 只给最近一个来回");
}
{ // sid 前缀 (成员内)
  assert.match(ok(peekSession(deps(), "chat:me", SID(1).slice(0, 8), 6, now)), /旧会话 00000001 \(指定会话\)/);
}
{ // fork 来源 (ancestor): 不计入序号, 但按 sid 能读
  const t = ok(peekSession(deps(), "chat:me", SID(4).slice(0, 8), 6, now));
  assert.match(t, /fork 来源会话/); assert.match(t, /fork 来源的回答/);
  bad(peekSession(deps(), "chat:me", "3", 6, now)); // 序号里没有 ancestor
}
{ // list: 序号 / sid 前缀 / 最后一问 / fork 来源
  const t = ok(peekSession(deps(), "chat:me", "list", 6, now));
  assert.match(t, /\[0\] 00000003 · 当前 · 最后写入/); assert.match(t, /\[1\] 00000002 .*最后一问: 再问一句回滚/); assert.match(t, /\[2\] 00000001/);
  assert.match(t, /fork 来源 .*00000004/);
}
{ // 成员已结束 (无绑定): 0 = 最近一个 (已结束), 不走现役路径
  const t = ok(peekSession(deps(), "chat:gone", "0", 6, now));
  assert.match(t, /\.gone · 旧会话 00000003 \(最近一个会话 \(已结束\)\)/);
  assert.match(ok(peekSession(deps(), "chat:gone", "list", 6, now)), /\[0\] 00000003 · 最近一个 \(已无活会话\)/);
}
{ // 已 forget: 没有 target, 只给 sid (corps 认得的)
  const t = ok(peekSession(deps(), undefined, SID(2).slice(0, 10), 6, now));
  assert.match(t, /\.gone · 旧会话 00000002/, "按轨迹认出归属");
  assert.match(bad(peekSession(deps(), undefined, "prev", 6, now)).reason, /要指明哪个成员/);
  assert.match(bad(peekSession(deps(), undefined, "list", 6, now)).reason, /要指明哪个成员/);
}
{ // 报错文案
  assert.match(bad(peekSession(deps(), "chat:me", "9", 6, now)).reason, /只记得 3 个会话 \(含当前\), 没有往前第 9 个/);
  const unknown = bad(peekSession(deps(), "chat:me", "deadbeef", 6, now));
  assert.equal(unknown.status, 404); assert.match(unknown.reason, /没有 sid 以 deadbeef 开头/);
  const stranger = bad(peekSession(deps(), undefined, "deadbeef", 6, now));
  assert.equal(stranger.status, 404); assert.match(stranger.reason, /corps 不认识 sid deadbeef/, "按 sid 直读只认 corps 记得的, 不是任意本机会话");
  assert.match(bad(peekSession(deps({ sidsOf: () => ["00000001-aa", "00000001-bb"] }), "chat:me", "00000001", 6, now)).reason, /不止一个会话/);
  assert.equal(bad(peekSession(deps(), "chat:me", "昨天", 6, now)).status, 400);
  assert.match(bad(peekSession(deps({ findJsonl: () => undefined }), "chat:me", "1", 6, now)).reason, /转录文件已经不在盘上/);
  assert.match(bad(peekSession(deps({ sidsOf: () => [], ancestorOf: () => undefined }), "chat:me", "list", 6, now)).reason, /没有记过会话/);
  put(SID(5), JSON.stringify({ type: "system", subtype: "x" }) + "\n");
  assert.match(ok(peekSession(deps({ sidsOf: () => [SID(5), SID(3)] }), "chat:me", "1", 6, now)), /转录里没有对话/);
}
{ // 现役路径判据: 只有「0 / last 且有活绑定」落回原行为
  assert.equal(isCurrentRef(parseSessionRef("0"), true), true);
  assert.equal(isCurrentRef(parseSessionRef("0"), false), false);
  assert.equal(isCurrentRef(parseSessionRef("1"), true), false);
  assert.equal(isCurrentRef(parseSessionRef("list"), true), false);
}
// ── 评审补的: 原子写 / 损坏读回 / uid 复用 / 拒绝 / 单次查盘 ──
{ // 截断 / 非对象的轨迹文件读回不崩, 当空表
  const tf = join(root, "trunc.json");
  writeFileSync(tf, '{"chat:x":{"sids":["aaaaaaaa-1"],"at":1');
  const s = withSidTrail(loadMirrorStore(join(root, "m-trunc.json")), tf);
  assert.deepEqual(s.targets(), [], "截断文件当空表");
  for (const bad of ["null", "[1,2]", "7", ""]) {
    writeFileSync(tf, bad);
    assert.doesNotThrow(() => withSidTrail(loadMirrorStore(join(root, "m-trunc2.json")), tf).sidsOf("chat:x"), "内容 " + JSON.stringify(bad) + " 读回不崩");
  }
}
{ // 写盘是 tmp + rename: 目录里不留 .tmp, 内容是完整 JSON
  const dir = join(root, "atomic"); mkdirSync(dir);
  const tf = join(dir, "sid-trail.json");
  const s = withSidTrail(loadMirrorStore(join(dir, "m.json")), tf);
  for (let i = 1; i <= 5; i++) s.set("chat:a", { sessionId: SID(i), jsonlPath: "/x" });
  assert.ok(existsSync(tf)); assert.ok(!readdirSync(dir).some((f) => f.endsWith(".tmp")), "不留 .tmp: " + readdirSync(dir).join(","));
  assert.deepEqual(JSON.parse(readFileSync(tf, "utf8"))["chat:a"].sids, [SID(1), SID(2), SID(3), SID(4), SID(5)]);
}
{ // 写失败 (目标是个目录, rename 过不去): 吞掉、warn、不留 .tmp、绑定照写
  const dir = join(root, "failing"); mkdirSync(dir);
  const tf = join(dir, "sid-trail.json"); mkdirSync(tf);
  const warns: string[] = [];
  const s = withSidTrail(loadMirrorStore(join(dir, "m.json")), tf, { warn: (m) => warns.push(m) });
  assert.doesNotThrow(() => s.set("chat:a", { sessionId: SID(1), jsonlPath: "/x" }));
  assert.equal(s.get("chat:a")?.sessionId, SID(1), "绑定不受影响");
  assert.ok(warns.length >= 1 && /轨迹写盘失败/.test(warns[0]!), "记了 warn: " + warns.join("|"));
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".tmp")), "失败也不留 .tmp");
}
{ // uid 复用: target 键被新成员复用后, 旧成员的会话不算新成员的
  assert.deepEqual(noteSid({ sids: ["old1", "old2"], at: 1, uid: "wOLD" }, "new1", 2, "wNEW").sids, ["new1"], "uid 对不上 = 从头记");
  assert.deepEqual(noteSid({ sids: ["old1"], at: 1 }, "old2", 2, "wOLD").sids, ["old1", "old2"], "升级前的轨迹没有 uid: 认下它, 不丢");
  assert.equal(noteSid({ sids: ["old1"], at: 1 }, "old2", 2, "wOLD").uid, "wOLD");
  let cur = "wOLD";
  const f = join(root, "mirror-uid.json"), tf = join(root, "trail-uid.json");
  const s = withSidTrail(loadMirrorStore(f), tf, { uidOf: () => cur });
  s.set("chat:k#1", { sessionId: SID(1), jsonlPath: "/x" }); s.set("chat:k#1", { sessionId: SID(2), jsonlPath: "/x" });
  s.drop("chat:k#1");
  assert.deepEqual(s.sidsOf("chat:k#1"), [SID(1), SID(2)], "同一成员: 结束后仍认得");
  cur = "wNEW";                                            // 旧成员 forget, 键被新成员复用
  assert.deepEqual(s.sidsOf("chat:k#1"), [], "读侧: 新成员还没会话 = 看不到旧成员的");
  s.set("chat:k#1", { sessionId: SID(3), jsonlPath: "/x" });
  assert.deepEqual(s.sidsOf("chat:k#1"), [SID(3)], "写侧: 新成员的轨迹从头记");
  assert.ok(!s.ownerOfSid().has(SID(1)), "旧成员的 sid 不再算在这个键名下");
}
{ // 拒绝: .me 与外部接待成员整个 session 分支不放行; 现役读 (不带 session) 不在表里
  assert.match(sessionPeekDenial("me")!, /\.me 不能用 peek_peer 的 session/);
  assert.equal(sessionPeekDenial("wizard"), undefined); assert.equal(sessionPeekDenial(undefined), undefined);
  const deny = receptionDenial({ route: "POST /peers/peek#session", selfName: "recv" }, () => false);
  assert.match(deny!, /外部接待成员 recv 不能读别的成员的旧会话/);
  assert.equal(receptionDenial({ route: "POST /peers/peek", selfName: "recv" }, () => false), undefined, "现役 peek 口径不变");
}
{ // session=list: 每个 sid 只查一次盘 (findJsonl 要扫各后端项目目录)
  const calls: string[] = [];
  const t = ok(peekSession(deps({ findJsonl: (sid) => { calls.push(sid); return transcripts.get(sid); }, ancestorOf: () => undefined }), "chat:me", "list", 6, now));
  assert.match(t, /\[0\] 00000003/);
  assert.deepEqual([...calls].sort(), [SID(1), SID(2), SID(3)].sort(), "每个 sid 恰查一次: " + calls.join(","));
}
console.log("peek-session ok");
