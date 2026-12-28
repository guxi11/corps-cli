// 重放夹具 (docs/design/architecture-target.md §4.0): 真 `startMirror` + 假传输 + 真 turn store (临时目录),
// 把一份脱敏转录逐批喂给 tail, 录下「出站调用序列」「turn 记录」「回调事件」, 序列化成稳定 JSON。
// 它是 mirror-bridge 迁移步 4 的 oracle —— 只看**行为**: 对外 (传输 / turn 记录 / 钩子) 看得见什么, 不看内部字段。
//
// 确定性来源 (全是测试侧的替身, 不动源码):
//   · 假时钟: Date.now / setTimeout / setInterval 全走虚拟时间, `advance` 按到点顺序逐个触发; Math.random 播种。
//   · fs.watch 置空: tail 只靠 1s 轮询读文件 (虚拟时钟驱动), 不受真实文件事件的时序影响。
//   · HOME / CODEX_HOME 指到临时目录: backendForPath 按路径认后端, 三个后端的转录根都落在里面。
//
// 夹具 `<case>.jsonl`: 每行要么是一行转录 (原样追加进转录文件), 要么是控制行 `{"@": …}` (见 Directive)。
// 转录行的 timestamp 是夹具自带的 ISO 串; 虚拟时钟与它无关 (只从固定起点单调向前)。
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import fsMod from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pino from "pino";

// ── 环境: 必须先于任何 daemon / shared 模块加载 ─────────────────────────
const root = mkdtempSync(join(tmpdir(), "replay-golden-"));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, ".codex");
for (const k of ["CORPS_HOME", "WEZARD_HOME", "CORPS_DAEMON_SOCK", "WEZARD_DAEMON_SOCK"]) delete process.env[k];
// 机器上的 tmux 一律不可达: 桥里任何 tmux 探测都立刻得到「没有 server」, 既不碰真 pane 也不依赖本机状态。
mkdirSync(join(root, "bin"), { recursive: true });
writeFileSync(join(root, "bin", "tmux"), "#!/bin/sh\necho 'no server running' >&2\nexit 1\n", { mode: 0o755 });
process.env.PATH = `${join(root, "bin")}:${process.env.PATH ?? ""}`;
(fsMod as unknown as { watch: unknown }).watch = () => ({ close: () => undefined, on() { return this; } });
syncBuiltinESMExports();

// ── 假时钟 ───────────────────────────────────────────────────────────────
const realSetImmediate = globalThis.setImmediate;
const CLOCK_START = Date.UTC(2026, 0, 1, 0, 0, 0);
interface Timer { id: number; at: number; fn: () => void; every?: number }
const clock = { now: CLOCK_START, seq: 0, timers: new Map<number, Timer>() };
const handleOf = (id: number) => ({ id, ref() { return this; }, unref() { return this; }, hasRef: () => true, refresh() { return this; }, [Symbol.toPrimitive]: () => id });
const idOf = (h: unknown): number => (typeof h === "object" && h ? (h as { id: number }).id : Number(h));
const g = globalThis as unknown as Record<string, unknown>;
g.setTimeout = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => { const id = ++clock.seq; clock.timers.set(id, { id, at: clock.now + Math.max(0, Number(ms) || 0), fn: () => fn(...args) }); return handleOf(id); };
g.setInterval = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => { const id = ++clock.seq; const every = Math.max(1, Number(ms) || 1); clock.timers.set(id, { id, at: clock.now + every, every, fn: () => fn(...args) }); return handleOf(id); };
g.clearTimeout = g.clearInterval = (h: unknown) => { if (h !== undefined && h !== null) clock.timers.delete(idOf(h)); };
Date.now = () => clock.now;
/** 小型确定性 PRNG (mulberry32): 源码里 turnId / markId 带 Math.random 后缀。 */
const seeded = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/** 让所有已就绪的 promise 链跑完 (假传输 / 内存 store 全是微任务; 真实 setImmediate 逐轮放行)。 */
const settle = async (rounds = 6): Promise<void> => { for (let i = 0; i < rounds; i++) await new Promise<void>((r) => realSetImmediate(r)); };
/** 虚拟时间前进 ms: 到点的定时器按 (时刻, 序号) 顺序逐个触发, 每个之后让 promise 链落定。 */
const advance = async (ms: number): Promise<void> => {
  const end = clock.now + ms;
  for (;;) {
    const next = [...clock.timers.values()].filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!next) break;
    clock.now = Math.max(clock.now, next.at);
    if (next.every) next.at += next.every; else clock.timers.delete(next.id);
    next.fn();
    await settle();
  }
  clock.now = end;
  await settle();
};

// ── 模块 (动态加载: 要等上面的环境就位) ─────────────────────────────────
const { ConfigSchema } = await import("../../src/shared/config.js");
const { bindCliBackends } = await import("../../src/shared/cli-backends.js");
const { startMirror } = await import("../../src/daemon/mirror-bridge.js");
const { loadMirrorStore } = await import("../../src/daemon/mirror-store.js");
const { initDetailPersistence } = await import("../../src/daemon/detail.js");
import type { Addr, Card, OutMsg, Placeholder, ReplyHandle, SendResult, Transport } from "../../src/shared/transport.js";
import type { MirrorDeps } from "../../src/daemon/mirror-bridge.js";
import { FakeWecomClient } from "./fake-wecom-client.js";
import * as approvalFlows from "../../src/daemon/approval.js";
import { NO_IDENTITY } from "../../src/daemon/session/types.js";

// ── 夹具格式 ─────────────────────────────────────────────────────────────
export type Backend = "claude" | "codebuddy" | "codex";
/** 控制行。其余一切 (没有 `@` 键的行) 是转录行。 */
export type Directive =
  /** 开场: 选后端、会话 id、cwd。它之前的转录行是「attach 时转录里已经有的」(模拟 reload 接上进行中的一轮: tail 从 EOF 起, 开头那句已在身后)。 */
  | { "@": "attach"; backend: Backend; sid: string; cwd: string; config?: Record<string, unknown> }
  /** 人从聊天里说一句: 走真 `bridge.dispatch` (占位气泡 open + turn / 印章), 注入本身被 guard 拦掉 (无 pane 可贴)。
   *  `event` = 给了就把它写进注入事件 id (印章按 id 认领, 转录里那一行要带同 id 的信封)。 */
  | { "@": "dispatch"; text: string; channel?: string; speaker?: string; event?: string }
  /** 把攒着的转录行落盘, 然后虚拟时间前进 ms (按 1s 轮询节拍与定时器到点顺序推进)。 */
  | { "@": "advance"; ms: number }
  /** 子 agent 转录 (`<sid>/subagents/agent-<agent>.jsonl`) 的一行; 与主转录行同批落盘。`meta` 只在该 agent 的第一行用 (写 meta.json)。 */
  | { "@": "sub"; agent: string; line: Record<string, unknown>; meta?: { agentType?: string; description?: string } }
  /** 此刻拍一张 turn 的快照 (id / 是否已收口 / 条目数) 记进结果: 断言「某个定时器到点前还开着、到点后才收」这类时序。 */
  | { "@": "snap"; label: string }
  /** 注释: 夹具里写给人看的话。 */
  | { "@": "note"; text: string };

export interface ReplayResult {
  /** 传输侧看到的调用, 按发生顺序。 */
  outbound: unknown[];
  /** 每个 turn 记录的最终形态 (按出生顺序) + tool 记录 + 断点标记。 */
  records: unknown[];
  /** `snap` 控制行拍下的 turn 状态。 */
  snapshots: unknown[];
  /** 桥给外面的回调: onTurnEnd / onContextCut。 */
  events: unknown[];
  /** 企微 WSClient 上发生的一切 (brief 模式下应为空 —— 步 6 要摘掉的依赖)。 */
  wsClient: unknown[];
}

const PRINCIPAL = "chat:wrREPLAY";

/** 转录文件的落点: 三个后端各自的根 (backendForPath 按前缀认)。 */
const transcriptPath = (backend: Backend, sid: string, cwd: string): string => {
  if (backend === "codex") return join(process.env.CODEX_HOME!, "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${sid}.jsonl`);
  const home = backend === "codebuddy" ? ".codebuddy" : ".claude";
  const enc = backend === "codebuddy" ? cwd.replace(/^[/]+/, "").replace(/[/.]/g, "-") : cwd.replace(/[/.]/g, "-");
  return join(root, home, "projects", enc, `${sid}.jsonl`);
};

/** 把动态内容换成稳定占位: turn / mark id、详情链接里的 id、(随机) 句柄号。 */
const stabilizer = () => {
  const ids = new Map<string, string>();
  const stable = (id: string): string => {
    const kind = id[0] === "m" ? "M" : "T";
    if (!ids.has(id)) ids.set(id, `${kind}${[...ids.values()].filter((v) => v[0] === kind).length + 1}`);
    return ids.get(id)!;
  };
  const turnIdRe = /\b([tm][0-9a-z]{3,}[0-9a-z]{6})\b/g;
  const text = (s: string): string => s
    .replace(/(\?|&)id=[A-Za-z0-9_-]+/g, "$1id=<ticket>")
    .replace(/(\/detail\/|\/d\/|\/turn\/)[A-Za-z0-9_-]+/g, "$1<id>")
    .replace(turnIdRe, (m) => (ids.has(m) ? stable(m) : m));
  return { stable, text, known: (id: string) => ids.has(id) };
};

export const runReplay = async (fixture: string): Promise<ReplayResult> => {
  const lines = readFileSync(fixture, "utf8").split("\n").filter((l) => l.trim());
  const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const headAt = parsed.findIndex((r) => r["@"] === "attach");
  if (headAt < 0) throw new Error(`${fixture}: no attach directive`);
  const head = parsed[headAt] as unknown as Extract<Directive, { "@": "attach" }>;
  const preload = parsed.slice(0, headAt);
  if (preload.some((r) => r["@"] !== undefined)) throw new Error(`${fixture}: only transcript lines may precede attach`);

  // 每个 case 一份干净的世界: 时钟 / 计时器 / 随机 / 状态目录。
  clock.now = CLOCK_START; clock.timers.clear();
  Math.random = seeded(20260101);
  const caseRoot = mkdtempSync(join(root, "case-"));
  const stateDir = join(caseRoot, "state");
  mkdirSync(stateDir, { recursive: true });

  const cfg = ConfigSchema.parse({
    bot: { botId: "aibTEST", secret: "s" },
    daemon: { stateDir, port: 0 },
    wrc: { allowFrom: ["user:tester"], cwd: head.cwd, mirror: { brief: true, includeTools: true, includeUser: false, includeToolResults: false, ...(head.config ?? {}) } },
  });
  bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
  initDetailPersistence(stateDir);

  const stab = stabilizer();
  const outbound: Array<Record<string, unknown>> = [];
  const events: unknown[] = [];
  /** 句柄的稳定名: 传输开出来的是 H<序号>, 入站那条是 IN<消息序号>。 */
  const hid = (h: ReplyHandle): string => {
    const data = h.data as { n?: number; msg?: number } | undefined;
    return data?.n ? `H${data.n}` : `IN${data?.msg ?? 0}`;
  };
  let handleSeq = 0;
  const say = (op: string, rest: Record<string, unknown>): void => { outbound.push({ t: clock.now - CLOCK_START, op, ...rest }); };

  // ── 记录型假传输: 占位气泡的 open / update / cover / close 与 send / sendCard 全录 ──
  const placeholder: Placeholder = {
    open: async (h, md) => { const n = ++handleSeq; say("placeholder.open", { inbound: hid(h), md: stab.text(md ?? "") }); return { transport: "feishu", data: { n } }; },
    update: async (h, md) => { say("placeholder.update", { h: hid(h), md: stab.text(md) }); return true; },
    cover: async (h, md) => { say("placeholder.cover", { h: hid(h), md: stab.text(md) }); return true; },
    close: async (h) => { say("placeholder.close", { h: hid(h) }); },
  };
  const transport: Transport = {
    id: "feishu", caps: { markdown: "plain", maxTextBytes: 100_000, placeholder: { windowMs: 350_000 }, cards: "native", cardUpdateWindowMs: 5000, threads: false, createThread: false, replyToId: false, media: "inline", history: false },
    owns: () => true,
    addrOf: (r): Addr => ({ kind: "group", chat: r }),
    roomOf: (a) => (a as { chat: string }).chat,
    start: async () => undefined, stop: async () => undefined, status: () => ({ up: true }), reachable: () => true,
    send: async (_a: Addr, _m: OutMsg): Promise<SendResult> => ({ ok: true }),
    placeholder,
    sendCard: async () => ({ ok: true }),
    updateCard: async () => true, download: async () => ({ ok: false, reason: "n/a" }),
  };
  const registry = {
    of: () => transport,
    byId: () => transport,
    send: async (room: string, m: OutMsg): Promise<SendResult> => { say("send", { room, md: stab.text(m.md), ...(Object.keys(m).length > 1 ? { extra: Object.keys(m).filter((k) => k !== "md") } : {}) }); return { ok: true }; },
    sendCard: async (room: string, c: Card): Promise<SendResult> => { say("sendCard", { room, card: JSON.parse(stab.text(JSON.stringify(c))) }); return { ok: true }; },
  };

  const ws = new FakeWecomClient();
  const bridge = startMirror({
    cfg, log: pino({ level: "silent" }), client: ws.asClient(), transports: registry as unknown as MirrorDeps["transports"],
    store: loadMirrorStore(join(caseRoot, "mirror-store.json")), approvalFlows, identity: NO_IDENTITY,
    onTurnEnd: (target) => events.push({ t: clock.now - CLOCK_START, ev: "onTurnEnd", target }),
  } as MirrorDeps);
  bridge.onContextCut((target, cut) => events.push({ t: clock.now - CLOCK_START, ev: "onContextCut", target, cut }));
  await bridge.restored;

  const file = transcriptPath(head.backend, head.sid, head.cwd);
  mkdirSync(dirname(file), { recursive: true });
  if (preload.length) writeFileSync(file, preload.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const attached = bridge.attach({ sessionId: head.sid, jsonlPath: file, target: PRINCIPAL, cwd: head.cwd });
  if (!attached.ok) throw new Error(`attach failed: ${attached.reason}`);

  const detailLog = join(stateDir, "details.jsonl");
  /** details.jsonl 是「每次 put 追加整条快照」: 同 id 后写的为准。 */
  const latestRecords = (): Array<Record<string, unknown>> => {
    const latest = new Map<string, Record<string, unknown>>();
    (existsSync(detailLog) ? readFileSync(detailLog, "utf8").split("\n") : []).filter(Boolean).forEach((l) => { const r = JSON.parse(l) as Record<string, unknown>; latest.set(r.id as string, r); });
    return [...latest.values()];
  };
  const snapshots: unknown[] = [];

  let batch: string[] = [];
  const subBatch = new Map<string, string[]>();
  const flush = (): void => {
    // 子 agent 文件先于主转录落盘: 真实顺序也是子 agent 先写、父侧随后才读到它的 result。
    for (const [agent, ls] of subBatch) appendFileSync(join(dirname(file), head.sid, "subagents", `agent-${agent}.jsonl`), ls.join("\n") + "\n");
    subBatch.clear();
    if (!batch.length) return;
    appendFileSync(file, batch.join("\n") + "\n");
    batch = [];
  };
  let msgNo = 0;
  for (const row of parsed.slice(headAt + 1)) {
    const d = row as unknown as Directive;
    if (d["@"] === undefined) { batch.push(JSON.stringify(row)); continue; }
    if (d["@"] === "note") continue;
    if (d["@"] === "snap") {
      const turns = latestRecords().filter((r) => r.kind === "turn")
        .map((r) => ({ id: stab.stable(r.id as string), closed: r.closed === true, items: (r.items as unknown[]).length }));
      snapshots.push({ t: clock.now - CLOCK_START, label: d.label, turns });
      continue;
    }
    if (d["@"] === "sub") {
      const dir = join(dirname(file), head.sid, "subagents");
      mkdirSync(dir, { recursive: true });
      if (d.meta) writeFileSync(join(dir, `agent-${d.agent}.meta.json`), JSON.stringify(d.meta));
      subBatch.set(d.agent, [...(subBatch.get(d.agent) ?? []), JSON.stringify(d.line)]);
      continue;
    }
    if (d["@"] === "advance") {
      flush();
      // 1s 一拍 (tail 轮询的节拍), 零头最后补。
      for (let left = d.ms; left > 0; left -= 1000) await advance(Math.min(1000, left));
      continue;
    }
    if (d["@"] === "dispatch") {
      flush();
      const n = ++msgNo;
      await bridge.dispatch({
        principal: PRINCIPAL, text: d.text, frame: { headers: { req_id: `r${n}` }, body: { msgid: `M${n}` } } as never, streamId: `M${n}`,
        handle: { transport: "feishu", data: { msg: n } } as ReplyHandle,
        ...(d.channel ? { channel: d.channel } : {}), ...(d.speaker ? { speaker: d.speaker } : {}), ...(d.event ? { eventId: d.event } : {}),
        // 无 pane 可贴: 注入任务在第一步就被 guard 撤回, 桥照常开气泡 / 建 turn / 压印章。
        guard: () => false,
      });
      await settle();
      continue;
    }
    throw new Error(`${fixture}: unknown directive ${JSON.stringify(row)}`);
  }
  flush();
  await advance(1000);

  // ── 收尾: turn store 的最终形态 ──
  const all = latestRecords();
  // 编号按「第一次落进 store 的先后」(= 开 turn 的先后) 分配, 与展示顺序无关。
  all.filter((r) => r.kind !== "tool").forEach((r) => stab.stable(r.id as string));
  const recs = all
    .filter((r) => r.kind === "turn" || r.kind === "mark" || r.kind === "tool")
    .sort((a, b) => (a.createdAt as number) - (b.createdAt as number) || String(a.kind).localeCompare(String(b.kind)));
  const scrub = (v: unknown): unknown => {
    // 绝对时刻 (虚拟时钟的 Date.now) → 距起点的毫秒数, 与起点无关。
    if (typeof v === "number" && v >= CLOCK_START && v < CLOCK_START + 4 * 86_400_000) return v - CLOCK_START;
    if (typeof v === "string") return stab.text(v).replace(/[tm][0-9a-z]{9,}/g, (m) => (stab.known(m) ? stab.stable(m) : m));
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, scrub(x)]));
    return v;
  };
  const records = recs.map((r) => scrub({ ...r, id: r.kind === "tool" ? r.id : stab.stable(r.id as string), createdAt: r.createdAt, updatedAt: r.updatedAt }));
  // 出站调用里的 turn id (详情链接) 也落到同一套编号。
  const out = outbound.map((o) => scrub(o) as Record<string, unknown>);

  bridge.shutdown();
  return { outbound: out, records, snapshots, events, wsClient: [...ws.streams.map((s) => ({ stream: s.streamId, finish: s.finish })), ...ws.sent.map((s) => ({ sent: true }))] };
};

/** 固定键序、两格缩进 + 尾换行 —— golden 逐字节比较的那一份。 */
export const serialize = (r: ReplayResult): string => JSON.stringify(r, null, 2) + "\n";
