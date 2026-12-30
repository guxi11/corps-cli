// web 端斜杠命令:
//   1. 纯执行器 (runWebSlash): 会话命令 /new /clear /usage /model /pwd /kill /stop … 走 daemon 已有能力;
//      CLI 原生斜杠命令透传; 未知 / web 不支持的命令给明确回执。
//   2. /api/web/say 路由: 斜杠行不落人话行、不唤醒模型; 回执落账本系统行; 返回 {ok:true,command:true}。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import pino from "pino";
import { ConfigSchema, webCfgOf, type Config } from "../src/shared/config.js";
import { DAEMON, type MsgRow, type RoomState, type Who } from "../src/shared/room.js";
import { webRoomId } from "../src/shared/web-room.js";
import { WEB_CSRF_HEADER } from "../src/shared/brand-ids.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createWebChat } from "../src/daemon/web-chat.js";
import { mayControlPane, parseWebSlash, runWebSlash, type WebSlashBridge, type WebSlashDeps } from "../src/daemon/web-slash.js";
import { createWebTransport } from "../src/daemon/transport/web/index.js";

// web 传输 onSend: 系统/镜像文本交给 daemon 落账本; 空文本不触发。
{
  const got: Array<[string, string]> = [];
  const wt = createWebTransport({ onSend: (room, md) => got.push([room, md]) });
  assert.deepEqual(await wt.send({ kind: "direct", chat: "web:alice|u" }, { md: "panel" } as never), { ok: true });
  assert.deepEqual(got, [["web:alice|u", "panel"]]);
  await wt.send({ kind: "direct", chat: "web:alice|u" }, { md: "  " } as never);
  assert.equal(got.length, 1, "空文本不落系统行");
}

// ── 1. 执行器 ──────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "web-slash-"));
const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, defaultChat: "user:alice", wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: dir } });
const NUL = () => {};
void NUL;
assert.deepEqual(parseWebSlash("/new opus hi"), { name: "new", args: "opus hi", text: "/new opus hi" });
assert.equal(parseWebSlash("hello"), undefined);

const calls: { newSession: any[]; dispatch: any[]; kill: string[]; interrupt: string[]; submit: string[]; reveal: string[]; usage: string[] } = {
  newSession: [], dispatch: [], kill: [], interrupt: [], submit: [], reveal: [], usage: [],
};
const bridge: WebSlashBridge = {
  newSession: async (target, name, opts) => { calls.newSession.push([target, name, opts]); return { ok: true, cwd: "/repo/new", model: opts?.model ?? "opus" }; },
  getCwd: () => ({ runningCwd: "/repo/current", pendingCwd: "", defaultCwd: "/repo" }),
  sessionInfo: () => ({ cli: "claude", model: "opus", effort: "high", jsonlPath: "/tmp/nope.jsonl" }),
  usageOnPane: async (t) => { calls.usage.push(t); return { ok: true, report: { limits: [{ label: "session", pct: 42 }], factors: [] } }; },
  status: () => ({ mirrors: [{ target: "chat:t#bot", sessionId: "sid-1", jsonlPath: "/tmp/nope.jsonl" }] }),
  killPane: async (t) => { calls.kill.push(t); return { ok: true }; },
  interruptPane: async (t) => { calls.interrupt.push(t); return { ok: true, escOk: true }; },
  submitPane: async (t) => { calls.submit.push(t); return { ok: true }; },
  revealPane: async (t) => { calls.reveal.push(t); return { ok: true }; },
};
let replies: string[] = [];
let appends: string[] = [];
const mkDeps = (over: Partial<WebSlashDeps> = {}): WebSlashDeps => ({
  cfg, log: pino({ level: "silent" }), room: "web:alice|uid1", target: "chat:t#bot", wizardName: "bot", human: "alice",
  bridge, reply: (md) => replies.push(md), appendHuman: (s) => appends.push(s),
  dispatchSlash: async (o) => { calls.dispatch.push(o); return { ok: true }; },
  isApprentice: () => false, canControl: true,
  ...over,
});
const run = async (text: string, over: Partial<WebSlashDeps> = {}): Promise<boolean> => { replies = []; appends = []; return runWebSlash(mkDeps(over), text); };

// 非斜杠 = 不处理
assert.equal(await run("普通消息 /new"), false);
assert.deepEqual(replies, []);
// /help
assert.equal(await run("/help"), true);
assert.match(replies.at(-1)!, /web 端斜杠命令/);
assert.match(replies.at(-1)!, /\/new/);
// /new + 模型 + 首句
calls.newSession.length = 0;
assert.equal(await run("/new opus 帮我看看"), true);
assert.equal(calls.newSession.length, 1);
assert.equal(calls.newSession[0][0], "chat:t#bot");
assert.equal(calls.newSession[0][2].silent, true);
assert.equal(calls.newSession[0][2].model, "opus");
assert.match(replies.at(-1)!, /新会话已就绪/);
assert.match(replies.at(-1)!, /\/repo\/new/);
assert.deepEqual(appends, ["帮我看看"]);
// 学徒拦 /new
calls.newSession.length = 0;
assert.equal(await run("/new", { isApprentice: () => true }), true);
assert.equal(calls.newSession.length, 0);
assert.match(replies.at(-1)!, /学徒/);
// /clear: 同目录 dispatchSlash; 有待切目录升级 /new; 失败回执
calls.dispatch.length = 0;
assert.equal(await run("/clear"), true);
assert.equal(calls.dispatch.length, 1);
assert.deepEqual({ target: calls.dispatch[0].target, text: calls.dispatch[0].text, room: calls.dispatch[0].room }, { target: "chat:t#bot", text: "/clear", room: "web:alice|uid1" });
assert.equal(replies.length, 0, "/clear 成功回执由 mirror 的 cleared 经 web 传输落账本");
assert.equal(await run("/clear", { dispatchSlash: async () => ({ ok: false, reason: "busy" }) }), true);
assert.match(replies.at(-1)!, /\/clear failed: busy/);
calls.newSession.length = 0;
const pendingBridge: WebSlashBridge = { ...bridge, getCwd: () => ({ runningCwd: "/repo/current", pendingCwd: "/repo/next", defaultCwd: "/repo" }) };
assert.equal(await run("/clear", { bridge: pendingBridge }), true);
assert.equal(calls.newSession.length, 1, "有待切目录时 /clear 升级 /new");
assert.match(replies.at(-1)!, /已切换目录/);
// /usage: 先在当前会话 pane 抓; 失败回落独立会话 (注入 captureQuota)
calls.usage.length = 0;
assert.equal(await run("/usage"), true);
assert.deepEqual(calls.usage, ["chat:t#bot"]);
assert.match(replies.at(-1)!, /42%/);
replies = [];
const fallbackBridge: WebSlashBridge = { ...bridge, usageOnPane: async () => ({ ok: false, reason: "pane 不在" }) };
await runWebSlash(mkDeps({ bridge: fallbackBridge, captureQuota: async () => ({ limits: [{ label: "week (all models)", pct: 81 }], factors: [] }) }), "/usage");
assert.match(replies[0]!, /⏳/);
assert.match(replies.at(-1)!, /81%/);
// /model 只读
assert.equal(await run("/model"), true);
assert.match(replies.at(-1)!, /当前模型: opus · effort high · cli claude/);
// /pwd /id /stop /kill /n /reveal
assert.equal(await run("/pwd"), true);
assert.equal(replies.at(-1), "/repo/current");
assert.equal(await run("/id"), true);
assert.match(replies.at(-1)!, /发送者: alice/);
assert.equal(await run("/stop"), true);
assert.deepEqual(calls.interrupt, ["chat:t#bot"]);
assert.equal(await run("/kill"), true);
assert.deepEqual(calls.kill, ["chat:t#bot"]);
assert.equal(await run("/n"), true);
assert.deepEqual(calls.submit, ["chat:t#bot"]);
assert.equal(await run("/reveal"), true);
assert.deepEqual(calls.reveal, ["chat:t#bot"]);
// CLI 原生斜杠透传
calls.dispatch.length = 0;
assert.equal(await run("/context"), true);
assert.deepEqual(calls.dispatch[0], { target: "chat:t#bot", text: "/context", room: "web:alice|uid1", speaker: "alice" });
assert.match(replies.at(-1)!, /已发送到会话/);
// 未知 / web 不支持: 明确回执
assert.equal(await run("/definitely-not-a-command"), true);
assert.match(replies.at(-1)!, /未知命令: \/definitely-not-a-command/);
assert.equal(await run("/chat"), true);
assert.match(replies.at(-1)!, /web 端已登录/);
assert.equal(await run("/peers"), true);
assert.match(replies.at(-1)!, /暂不支持 \/peers/);

// ── 1b. 越权面: 改动会话的命令要先过控制权; /audit 只认可见范围内的成员 ──────────
{
  assert.equal(mayControlPane(webRoomId("alice", "uid1"), "alice", "user:alice"), true, "自己的 web 1:1");
  assert.equal(mayControlPane(webRoomId("bob", "uid1"), "alice", "user:alice"), false, "别人的 web 1:1");
  assert.equal(mayControlPane("user:alice", "alice", "user:alice"), true, "自己的 IM 单聊");
  assert.equal(mayControlPane("chat:wrGroup", "alice", "user:alice"), false, "群里的成员会话不归写权人管");
  assert.equal(mayControlPane("topic:t1/p1", "alice", "user:alice"), false, "话题帖同理");
  for (const c of ["/new", "/new opus hi", "/clear", "/kill", "/stop"]) {
    for (const k of Object.keys(calls) as Array<keyof typeof calls>) calls[k].length = 0;
    assert.equal(await run(c, { canControl: false, room: "chat:wrGroup" }), true, c + " 被拦也算已处理");
    assert.match(replies.at(-1)!, new RegExp("^\\[corps\\] " + c.split(" ")[0]!.replace("/", "\\/") + " 已拦"), c + " 回拦截回执");
    assert.deepEqual(Object.values(calls).flat(), [], c + " 没有碰 bridge / dispatch");
    assert.deepEqual(appends, [], c + " 不落首句");
  }
  assert.equal(await run("/kill", { canControl: undefined }), true);
  assert.match(replies.at(-1)!, /已拦/, "没传 canControl = 不放行 (失败即关)");
  assert.equal(await run("/pwd", { canControl: false }), true);
  assert.equal(replies.at(-1), "/repo/current", "只读命令不受控制权闸影响");
  // /audit: 范围外成员与不存在的成员同一句「未找到」, 不暴露它存在
  const auditBridge: WebSlashBridge = { ...bridge, status: () => ({ mirrors: [{ target: "chat:other#x", sessionId: "sid-x", jsonlPath: "/tmp/nope.jsonl" }] }) };
  assert.equal(await run("/audit .secret", { bridge: auditBridge, resolveTarget: () => undefined }), true);
  assert.equal(replies.at(-1), "[corps] /audit: 未找到 `.secret` 对应的 Agent 会话");
  assert.equal(await run("/audit .nobody", { bridge: auditBridge, resolveTarget: () => undefined }), true);
  assert.equal(replies.at(-1), "[corps] /audit: 未找到 `.nobody` 对应的 Agent 会话", "不存在 = 同文案");
  assert.equal(await run("/audit .mine", { bridge: auditBridge, resolveTarget: () => ({ target: "chat:other#x" }) }), true);
  assert.doesNotMatch(replies.at(-1)!, /未找到/, "可见成员照常审计");
}

// ── 2. /api/web/say 路由: 斜杠不进人话行、不唤醒模型 ─────────────────────
const rdir = mkdtempSync(join(tmpdir(), "web-slash-route-"));
const rcfg: Config = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, defaultChat: "user:alice", wrc: { allowFrom: ["user:alice"] }, daemon: { stateDir: rdir } });
rcfg.transports.web = { ...webCfgOf(rcfg), devNoAuth: true };
const store = openRoomStore(join(rdir, "rooms"));
const WID = "uidW7";
const wiz: Record<string, { target: string; name: string }> = { [WID]: { target: "chat:wrG#bot", name: "bot" } };
let nowMs = 1_000_000;
const pasted: string[] = [];
const hub = createRoomHub({
  store, now: () => nowMs,
  wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r,
  mirror: async () => true,
  live: async () => true, idle: async () => true, activeAt: () => 0, inFlight: () => false, inApproval: () => false,
  interrupt: async () => undefined,
  paste: async (_t, text) => { pasted.push(text); return "ok"; },
});
const slashCalls: Array<{ room: string; text: string; human: string; toUid?: string }> = [];
const routeNewCalls: any[] = [];
const routeBridge: WebSlashBridge = {
  newSession: async (target, name, opts) => { routeNewCalls.push([target, name, opts]); return { ok: true, cwd: "/repo/route", model: opts?.model ?? "opus" }; },
  getCwd: () => ({ runningCwd: "/repo/route", pendingCwd: "", defaultCwd: "/repo/route" }),
  sessionInfo: () => ({ cli: "claude", model: "opus", effort: "high", jsonlPath: "/tmp/nope.jsonl" }),
  usageOnPane: async () => ({ ok: true, report: { limits: [{ label: "session", pct: 42 }], factors: [] } }),
  status: () => ({ mirrors: [] }), killPane: async () => ({ ok: true }), interruptPane: async () => ({ ok: true, escOk: true }),
  submitPane: async () => ({ ok: true }), revealPane: async () => ({ ok: true }),
};
const chat = createWebChat({
  cfg: () => rcfg, log: pino({ level: "silent" }), now: () => nowMs,
  state: (r): RoomState | undefined => store.get(r), roomIds: store.ids,
  write: (r, ops) => { hub.write(r, ops); }, append: (r, d) => hub.append(r, d),
  wizardByUid: (u) => (wiz[u] ? { uid: u, name: wiz[u]!.name } : undefined),
  wizardByNameOrUid: (q) => { const k = q.replace(/^\./, ""); const e = Object.entries(wiz).find(([u, w]) => u === k || w.name === k); return e ? { uid: e[0], name: e[1].name } : undefined; },
  nameOf: (h) => (h === "alice" ? "爱丽丝" : h),
  isContainer: async () => false, notify: () => undefined, linkOf: () => undefined,
  slash: async (req) => {
    slashCalls.push(req);
    return runWebSlash({
      cfg: rcfg, log: pino({ level: "silent" }), room: req.room, target: wiz[WID]!.target, wizardName: wiz[WID]!.name, human: req.human,
      bridge: routeBridge, canControl: mayControlPane(req.room, req.human, "user:alice"), reply: (md) => { hub.systemSay(req.room, { text: md }); },
      dispatchSlash: async () => ({ ok: true }),
    }, req.text);
  },
});
interface Out { status: number; headers: Record<string, string | string[]>; json: any }
const call = async (route: string, body?: unknown): Promise<Out> => {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const req = Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
    headers: { host: "127.0.0.1:7788", [WEB_CSRF_HEADER]: "1" },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
  const headers: Record<string, string | string[]> = {};
  let status = 0; let text = "";
  const res = {
    set statusCode(v: number) { status = v; }, get statusCode() { return status; },
    setHeader: (k: string, v: string | string[]) => { headers[k.toLowerCase()] = v; },
    end: (s?: string) => { text = s ?? ""; },
  } as unknown as ServerResponse;
  await chat.routes[route]!(req, res, new URL("http://x/"), undefined as never);
  return { status, headers, json: text ? JSON.parse(text) : undefined };
};
const webRoom = webRoomId("alice", WID);
const cmd = await call("POST /api/web/say", { room: webRoom, text: "/new", nonce: "cmd-1" });
assert.equal(cmd.status, 200, JSON.stringify(cmd.json));
assert.deepEqual(cmd.json, { ok: true, command: true });
assert.equal(slashCalls.length, 1);
assert.deepEqual(slashCalls[0], { room: webRoom, text: "/new", human: "alice" });
const rowsAfterCmd: MsgRow[] = store.get(webRoom)!.msgs;
assert.equal(rowsAfterCmd.some((m) => m.author.kind === "human"), false, "斜杠命令不落人话行");
assert.equal(rowsAfterCmd.some((m) => m.kind === "system" && m.text.includes("新会话已就绪")), true, "回执落账本系统行");
assert.equal(routeNewCalls.length, 1, "执行器真被路由调用 (新开会话)");
assert.equal(routeNewCalls[0][2].silent, true);
assert.equal(pasted.length, 0, "斜杠命令不唤醒模型");
// 普通消息仍走人话行 + 唤醒
const plain = await call("POST /api/web/say", { room: webRoom, text: "你好", nonce: "plain-1" });
assert.equal(plain.status, 200, JSON.stringify(plain.json));
assert.equal(plain.json.ok, true);
assert.equal(plain.json.command, undefined);
assert.equal(slashCalls.length, 1, "普通消息不进 slash");
const humanRow = store.get(webRoom)!.msgs.find((m) => m.author.kind === "human" && m.text === "你好");
assert.ok(humanRow, "普通消息照旧落人话行");
assert.equal(store.get(webRoom)!.msgs.some((m) => m.kind === "system" && m.text === "/new"), false);
console.log("web-slash: 执行器 + say 路由通过");
