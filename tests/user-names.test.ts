import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askCandidate, decideNameAsk, dmRoomOfHuman, NAME_ASK_RETRY_MS, renderNameAsk, resolveUserRef, displayUser, humanDisplay, humanNamesOf, lastHumanOf, normUserName, parseMeCommand, userKeyOf, userNameOf, withUserName, USER_NAME_MAX } from "../src/shared/user-names.js";
import { loadUserNames, userNamesFile } from "../src/daemon/user-names.js";
import { renderGuideOpening } from "../src/daemon/onboarding.js";
import { createNameAsker, nameAsksFile } from "../src/daemon/user-name-ask.js";
import { setUserName } from "../src/daemon/user-name-http.js";
import { BRAND_EMOJI, TIER_EMOJI, webSayHead } from "../src/shared/brand-ids.js";
import { parseTagHeader } from "../src/shared/session-label.js";
import { renderMsgLine, type MsgRow, type Who } from "../src/shared/room.js";

// ── 规整 ─────────────────────────────────────────────────────────────
assert.equal(normUserName("  “张三”  "), "张三");
assert.equal(normUserName("@.Alice"), "Alice", "剥 @ . # 前缀: 点号名字是成员的地址");
assert.equal(normUserName("Li   Lei"), "Li Lei", "内部空白折叠");
assert.equal(normUserName(""), "");
assert.equal(normUserName("a\nb"), "", "换行不合法");
assert.equal(normUserName("x".repeat(USER_NAME_MAX)), "x".repeat(USER_NAME_MAX));
assert.equal(normUserName("x".repeat(USER_NAME_MAX + 1)), "", "过长不合法");

// ── 冒充: 名字不能拼出 wizard 的回复头 / 系统作者 (web 镜像头会把它放进 IM 气泡) ──
for (const bad of ["🫡 corps-4：", "🫡corps-4", ...Object.values(TIER_EMOJI).map((e) => e + " fix"), "🧙 old", `x${BRAND_EMOJI}`, "a:b", "a：b", "corps", "CORPS", "wezard", "@corps"])
  assert.equal(normUserName(bad), "", `拒绝冒充名: ${bad}`);
assert.equal(normUserName("corps-4"), "corps-4", "只是长得像的名字照旧可用");
assert.deepEqual(parseMeCommand("/me 🫡 corps-4："), { op: "invalid", raw: "🫡 corps-4：" });
// 镜像头固定前缀在前: 即使表里躺着存量的坏名字 (规整前写入), 镜像出的正文也不会被认成 wizard 头
for (const name of ["🫡 corps-4：", "🫡 corps-4:", ".corps-4：", "`🫡 corps-4`：", "[🫡 corps-4](http://x)："]) {
  const body = webSayHead(name) + "你好";
  assert.equal(parseTagHeader(body).fromBot, false, `不是 wizard 头: ${body}`);
}
assert.equal(webSayHead("爱丽丝"), "[web] 爱丽丝：");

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
// ── 引导设昵称: 判据 ─────────────────────────────────────────────────
const T0 = 1_000_000_000_000;
assert.equal(decideNameAsk({ named: false, now: T0 }), "ask", "没昵称、没问过 = 问");
assert.equal(decideNameAsk({ named: true, now: T0 }), "skip", "已有昵称不打扰");
assert.equal(decideNameAsk({ named: false, row: { asked: T0 - 1 }, now: T0 }), "skip", "问过一次永不再问");
assert.equal(decideNameAsk({ named: false, row: { tried: T0 - 1000, reason: "x" }, now: T0 }), "skip", "没送到: 节流窗内不再打 API");
assert.equal(decideNameAsk({ named: false, row: { tried: T0 - NAME_ASK_RETRY_MS, reason: "x" }, now: T0 }), "ask", "满 24h 再试");
assert.equal(dmRoomOfHuman("zhangsan"), "user:zhangsan", "企微 userid → user:<id>");
assert.equal(dmRoomOfHuman(OPEN), "feishu:user:ou_9f8e7d6c5b4a39281706f5e4d3c2b1a0");
assert.equal(dmRoomOfHuman("wecom@b2:lisi"), "wecom@b2:user:lisi");
assert.equal(askCandidate("  张三 "), "张三");
assert.equal(askCandidate("a`b"), "", "含反引号会拆坏提示里的行内码 = 不当候选");
assert.equal(askCandidate(undefined), "");
assert.match(renderNameAsk("张三"), /`\/me 张三`/, "带候选: 一句话回 /me 候选");
assert.doesNotMatch(renderNameAsk(), /平台上你叫/, "无候选: 退回通用问法");
assert.match(renderNameAsk(), /`\/me 名字`/);
assert.equal(resolveUserRef({ [OPEN]: "张三" }, [OPEN], "human:" + OPEN), OPEN, "id (含 human: 前缀)");
assert.equal(resolveUserRef({ [OPEN]: "张三" }, [OPEN], "张三"), OPEN, "现有昵称 (唯一)");
assert.equal(resolveUserRef({ a: "同名", b: "同名" }, ["a", "b"], "同名"), undefined, "昵称重名不猜");
assert.equal(resolveUserRef({}, [OPEN], "stranger"), undefined, "没说过话的人认不出");

// ── 引导设昵称: IO 壳 (假 registry) ──────────────────────────────────
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
{
  const d2 = mkdtempSync(join(tmpdir(), "user-name-ask-"));
  try {
    const sent: Array<{ room: string; md: string }> = [];
    let clock = T0, sendOk = true, reach = true, nameOf: string | undefined = "飞书张三", calls = 0;
    const tr = { addrOf: (r: string) => (r.includes(":user:") || r.startsWith("user:") ? ({} as never) : undefined), reachable: () => reach, resolveName: async () => { calls++; if (nameOf === undefined) throw new Error("no perm"); return nameOf; } };
    const registry = { of: () => tr as never, send: async (room: string, m: { md: string }) => { sent.push({ room, md: m.md }); return sendOk ? { ok: true as const } : { ok: false as const, reason: "boom", retryable: false }; } };
    const store = loadUserNames(d2);
    const asker = createNameAsker({ stateDir: d2, names: store, registry: registry as never, log: { info: () => undefined, warn: () => undefined }, now: () => clock });
    // 发不到私聊: 不记已问过, 24h 内不再打 API, 过了窗再试
    sendOk = false;
    asker.observe({ id: OPEN }); await flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.room, "feishu:user:ou_9f8e7d6c5b4a39281706f5e4d3c2b1a0", "只发私聊, 不退回群里");
    assert.match(sent[0]!.md, /飞书张三/, "飞书显示名当候选");
    asker.observe({ id: OPEN }); await flush();
    assert.equal(sent.length, 1, "节流窗内不重发");
    assert.equal(JSON.parse(readFileSync(nameAsksFile(d2), "utf8"))[OPEN].asked, undefined, "没送到不写已问过");
    clock += NAME_ASK_RETRY_MS; sendOk = true; nameOf = undefined;
    asker.observe({ id: OPEN }); await flush();
    assert.equal(sent.length, 2, "满 24h 重试");
    assert.doesNotMatch(sent[1]!.md, /平台上你叫/, "取名失败静默退回通用问法");
    assert.equal(typeof JSON.parse(readFileSync(nameAsksFile(d2), "utf8"))[OPEN].asked, "number", "送达后落盘已问过");
    // reload 后 (新实例读同一个文件) 不重复
    const again = createNameAsker({ stateDir: d2, names: store, registry: registry as never, log: { info: () => undefined, warn: () => undefined }, now: () => clock + 9 * NAME_ASK_RETRY_MS });
    again.observe({ id: OPEN }); await flush();
    assert.equal(sent.length, 2, "已问过: reload 后不重复");
    // 已有昵称的人不问; 微信没有私聊概念不问; 连不上 = 不打 API 也不记
    store.set("lisi", "李四");
    asker.observe({ id: "lisi" }); asker.observe({ id: "wx_abc", transport: "weixin" }); await flush();
    assert.equal(sent.length, 2);
    reach = false; asker.observe({ id: "wangwu" }); await flush();
    assert.equal(sent.length, 2, "此刻连不上: 不发");
    assert.equal(JSON.parse(readFileSync(nameAsksFile(d2), "utf8"))["wangwu"], undefined, "没打 API 就不记");
    reach = true; asker.observe({ id: "wangwu" }); asker.observe({ id: "wangwu" }); await flush();
    assert.equal(sent.length, 3, "恢复后补问, 且并发两句只发一条");
  } finally { rmSync(d2, { recursive: true, force: true }); }
}

// ── 成员替人记昵称 (user_name_set 的判定) ─────────────────────────────
{
  const d3 = mkdtempSync(join(tmpdir(), "user-name-set-"));
  try {
    const st = loadUserNames(d3);
    const H2 = "feishu:ou_second";
    const mk = (id: string, seq: number) => ({ author: { kind: "human", id } as Who, seq, at: seq });
    const rooms = [{ msgs: [mk(OPEN, 1), mk(H2, 2)] }] as never;
    assert.equal(setUserName({ names: st, rooms, name: "   " }).status, 400, "非法名 400");
    const r1 = setUserName({ names: st, rooms, name: "老张", who: "human:" + OPEN });
    assert.equal(r1.status, 200); assert.equal(st.nameOf(OPEN), "老张");
    const r2 = setUserName({ names: st, rooms, name: "小李" });
    assert.equal(r2.body.user, H2, "省略 who = 最近说话的人"); assert.equal(st.nameOf(H2), "小李");
    const r3 = setUserName({ names: st, rooms, name: "张工", who: "老张" });
    assert.equal(r3.status, 200); assert.equal(r3.body.was, "老张", "按现有昵称找人, 回包带旧名");
    assert.equal(setUserName({ names: st, rooms, name: "x", who: "feishu:ou_stranger" }).status, 404, "没在自己 room 里说过话的人改不了");
    assert.equal(setUserName({ names: st, rooms: [{ msgs: [] }] as never, name: "x" }).status, 404, "room 里没人说过话");
  } finally { rmSync(d3, { recursive: true, force: true }); }
}

console.log("user-names: ok");
