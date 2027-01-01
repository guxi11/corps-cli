// 阶段 2 步骤 5 (上行 + 幂等) 的纯规则, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `write` / `write.res`、A.3 幂等键、A.6。
// IO 两边: 中枢 daemon/node-write.ts (校验入座 → 作者按 as 重写 → hub.append, (nodeId, idem) 去重落 node-idem.jsonl),
// 节点 daemon/node-outbox.ts (上行队列 node-outbox.jsonl: 先落后发, 回答才删, 重连按序重发)。
import { createHash } from "node:crypto";
import type { Draft, MsgRow, ReplyStatus, Verdict, Who } from "./room.js";

/** 幂等键形状 (A.3): 8–64 位 [A-Za-z0-9_-]。 */
export const IDEM_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** 中枢 node-idem.jsonl 的保留期 (A.3: 至少 7 天, 远长于任何重连 / 排队)。 */
export const IDEM_TTL_MS = 7 * 24 * 60 * 60_000;
/** 节点路由等 write.res 的上限 (A.6); 超时 = 202 queued。 */
export const UPLINK_WAIT_MS = 15_000;
/** 步骤 5 只开这两种。 */
export type WriteKind = "say" | "reply";

export const QUEUED_NOTE = "已排队: 链路不通或中枢 15s 内没回答, 链路恢复后按同一幂等键补写, 不会重复 —— 别重试这一句";
/** 节点上对副本 room 走不了的写 (say/reply 之外) 的统一拒绝原话 (409 replica-readonly)。 */
export const REPLICA_WRITE_REFUSAL = (room: string): string =>
  `replica-readonly: ${room} 是远端入座的 room (中枢 room 的只读副本), 暂只支持 chat_reply / chat_say (不带 file / forward)`;

/** 节点生成幂等键: `<unix 毫秒 base36>-<8 位 hex>` (hex 由调用方给, 保持纯)。 */
export const idemOf = (t: number, hex8: string): string => `${t.toString(36)}-${hex8}`;

/** 草稿净化 (中枢): 只收白名单字段, 作者一律按 as 重写; author / origin / sys / silent / via / ext / bubble 之类特权字段丢掉。 */
export type DraftParse = { ok: true; draft: Draft } | { ok: false; reason: string };
const REPLY_STATUS: ReadonlySet<string> = new Set(["done", "need", "progress", "passed", "canceled"]);
const strList = (v: unknown, max: number): string[] | undefined =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && !!x.trim()) ? (v as string[]).map((x) => x.trim()) : undefined;
const whoList = (v: unknown): Who[] | undefined =>
  Array.isArray(v) && v.length <= 50 && v.every((x) => !!x && typeof x === "object" && ((x as Who).kind === "wizard" || (x as Who).kind === "human") && typeof (x as Who).id === "string" && !!(x as Who).id)
    ? (v as Who[]).map((x) => ({ kind: x.kind, id: x.id })) : undefined;

export const draftOfWrite = (kind: WriteKind, as: string, raw: Record<string, unknown>): DraftParse => {
  const text = typeof raw.text === "string" ? raw.text : "";
  const base = { author: { kind: "wizard" as const, id: as }, kind, text, origin: "tool" as const };
  if (kind === "say") {
    if (!text.trim()) return { ok: false, reason: "say 要 text" };
    const to = raw.to === undefined ? [] : whoList(raw.to);
    if (!to) return { ok: false, reason: "to 要 [{kind: wizard|human, id}]" };
    return { ok: true, draft: { ...base, ...(to.length ? { to } : {}), ...(raw.interrupt === true ? { interrupt: true } : {}) } };
  }
  const re = strList(raw.re, 50);
  if (!re?.length) return { ok: false, reason: "reply 要 re (消息 id 数组)" };
  const status = typeof raw.status === "string" && raw.status ? raw.status : undefined;
  if (status && !REPLY_STATUS.has(status)) return { ok: false, reason: "status 只认 done / need / progress / passed / canceled" };
  const unverified = raw.unverified === undefined ? [] : strList(raw.unverified, 50);
  if (!unverified) return { ok: false, reason: "unverified 要字符串数组" };
  return { ok: true, draft: { ...base, re, ...(status ? { status: status as ReplyStatus, statusGiven: true } : {}), ...(unverified.length ? { unverified } : {}) } };
};

/** 一帧 write 的规整 (中枢)。 */
export interface WriteReq { idem: string; room: string; as: string; kind: WriteKind; draft: Draft; sha: string }
export const parseWrite = (f: Record<string, unknown>): { ok: true; req: WriteReq } | { ok: false; code: "bad-request"; reason: string } => {
  const bad = (reason: string) => ({ ok: false as const, code: "bad-request" as const, reason });
  const idem = typeof f.idem === "string" ? f.idem : "";
  if (!IDEM_RE.test(idem)) return bad("idem 要 8–64 位 [A-Za-z0-9_-]");
  const room = typeof f.room === "string" ? f.room.trim() : "";
  const as = typeof f.as === "string" ? f.as.trim() : "";
  if (!room || !as) return bad("write 要 room 与 as");
  if (f.kind !== "say" && f.kind !== "reply") return bad(`write 暂只开 kind say / reply, 收到 ${String(f.kind)}`);
  const raw = f.draft && typeof f.draft === "object" && !Array.isArray(f.draft) ? (f.draft as Record<string, unknown>) : undefined;
  if (!raw) return bad("write 要 draft 对象");
  const d = draftOfWrite(f.kind, as, raw);
  if (!d.ok) return bad(d.reason);
  return { ok: true, req: { idem, room, as, kind: f.kind, draft: d.draft, sha: shaOfWrite(room, as, f.kind, d.draft) } };
};

/** 幂等比对用的内容指纹: 净化后的 (room, as, kind, draft) —— 键序由 draftOfWrite 构造固定。 */
export const shaOfWrite = (room: string, as: string, kind: WriteKind, draft: Draft): string =>
  createHash("sha256").update(JSON.stringify({ room, as, kind, draft })).digest("hex");

// ── 中枢幂等表 node-idem.jsonl ──────────────────────────────────────────

/** write.res 的载荷 (不含 type / re / idem)。 */
export type WriteAnswer =
  | { ok: true; room: string; id: string; msgSeq: number; woke?: readonly string[]; closes?: readonly string[]; degraded?: readonly string[]; duplicate?: true; note?: string }
  | { ok: false; status: number; reason: string };
export interface IdemEntry { nodeId: string; idem: string; sha: string; verdict: WriteAnswer; at: number }

export const idemKey = (nodeId: string, idem: string): string => `${nodeId}|${idem}`;

/** 一行 jsonl → 条目; 读不懂 = undefined (跳过)。 */
export const parseIdemLine = (line: string): IdemEntry | undefined => {
  try {
    const x = JSON.parse(line) as Record<string, unknown>;
    const v = x.verdict as Record<string, unknown> | undefined;
    if (typeof x.nodeId !== "string" || typeof x.idem !== "string" || typeof x.sha !== "string" || !v || typeof v.ok !== "boolean" || !Number.isFinite(x.at)) return undefined;
    return { nodeId: x.nodeId, idem: x.idem, sha: x.sha, verdict: v as unknown as WriteAnswer, at: x.at as number };
  } catch { return undefined; }
};

/** 启动时整理: 丢掉超期的, 同键留最后一条。 */
export const pruneIdem = (entries: readonly IdemEntry[], now: number, ttl = IDEM_TTL_MS): IdemEntry[] =>
  [...new Map(entries.filter((e) => now - e.at <= ttl).map((e) => [idemKey(e.nodeId, e.idem), e])).values()];

/** 同键判定: 没见过 = fresh; 同内容 = replay (回原 verdict); 不同内容 = conflict。 */
export type IdemJudge = { kind: "fresh" } | { kind: "replay"; verdict: WriteAnswer } | { kind: "conflict" };
export const judgeIdem = (prev: IdemEntry | undefined, sha: string): IdemJudge =>
  !prev ? { kind: "fresh" } : prev.sha === sha ? { kind: "replay", verdict: prev.verdict } : { kind: "conflict" };

/** 幂等表里没有时, 按账本行上的 idem (MsgRow.idem = idemKey) 认重发 (纯): 找到且作者 / 正文对得上 = replay 那一行; 对不上 = conflict。 */
export const judgeIdemRow = (rows: readonly MsgRow[], key: string, as: string, text: string): IdemJudge => {
  const r = rows.find((x) => x.idem === key);
  if (!r) return { kind: "fresh" };
  if (r.author.kind !== "wizard" || r.author.id !== as || r.text !== text) return { kind: "conflict" };
  return { kind: "replay", verdict: { ok: true, room: r.room, id: r.id, msgSeq: r.seq, ...(r.wake.length ? { woke: r.wake } : {}), ...(r.closes?.length ? { closes: r.closes } : {}) } };
};

/** hub.append 的 verdict → write.res 载荷。 */
export const answerOfVerdict = (v: Verdict): WriteAnswer =>
  v.ok
    ? { ok: true, room: v.row.room, id: v.row.id, msgSeq: v.row.seq, ...(v.row.wake?.length ? { woke: v.row.wake } : {}),
      ...(v.row.closes?.length ? { closes: v.row.closes } : {}), ...(v.degraded.length ? { degraded: v.degraded } : {}),
      ...(v.duplicate ? { duplicate: true as const } : {}), ...(!v.duplicate && v.note ? { note: v.note } : {}) }
    : { ok: false, status: v.status, reason: v.reason };

// ── 节点: write.res → 给成员的 HTTP 回包 ────────────────────────────────

/** 节点 MCP 路由把中枢的回答翻成与本地 /room/say|reply 同形的回包 (id / seq / woke …)。error 帧按码给状态。 */
export const replyOfAnswer = (f: Record<string, unknown>): { status: number; body: Record<string, unknown> } => {
  if (f.type === "write.res" && f.ok === true) {
    const keep = ["room", "id", "woke", "closes", "degraded", "duplicate", "note"].filter((k) => f[k] !== undefined);
    return { status: 200, body: { ok: true, ...Object.fromEntries(keep.map((k) => [k, f[k]])), seq: f.msgSeq, via: "hub", ...(f.replay === true ? { replay: true } : {}) } };
  }
  if (f.type === "write.res") {
    const s = Number(f.status);
    return { status: s >= 400 && s < 500 ? s : 409, body: { ok: false, reason: String(f.reason ?? "中枢拒了这次写") } };
  }
  const code = String(f.code ?? "");
  const status = code === "bad-request" ? 400 : code === "not-seated" || code === "idem-conflict" || code === "room-unknown" ? 409 : 502;
  return { status, body: { ok: false, code, reason: `中枢拒了: ${String(f.reason ?? code)}` } };
};

/** 上行 write 最终没写进中枢时给作者的提醒正文 (纯; 写进了 = undefined)。调用方只在作者已拿到 202 queued (或节点重启、没人在等) 时发 ——
 *  在 15s 内等到回答的调用方已经从 HTTP 回包里看见了。 */
export const uplinkFailureNotice = (frame: Record<string, unknown>, answer: Record<string, unknown>): string | undefined => {
  if (frame.type !== "write") return undefined;
  if (answer.type === "write.res" && answer.ok === true) return undefined;
  const why = answer.type === "write.res"
    ? `中枢拒收 (${String(answer.status ?? "?")}): ${String(answer.reason ?? "")}`
    : `${answer.local === true ? "节点放弃" : "中枢拒收"} (${String(answer.code ?? "error")}): ${String(answer.reason ?? "")}`;
  const d = (frame.draft ?? {}) as Record<string, unknown>;
  const tool = frame.kind === "reply" ? "chat_reply" : "chat_say";
  const re = Array.isArray(d.re) && d.re.length ? ` re=${d.re.join(",")}` : "";
  const text = String(d.text ?? "").replace(/\s+/g, " ").trim();
  const clip = text.length > 160 ? text.slice(0, 160) + "…" : text;
  return `你之前排队上行的 ${tool} (${String(frame.room ?? "")}${re}) 没写进中枢 —— ${why}。原文: 「${clip}」。要补就按原因改好再发一次 (别原样重试)。`;
};

/** 节点 /room/say 点了只在中枢认得的成员 (按副本表认出来的 uid) 时的准入 (纯): 写目标必须是有它们在座的副本 room, 否则给拒绝原话。
 *  不拦的话 roomTargetOf 会给它开本地 dm / adhoc、join 一个中枢 uid, 之后无声悬空。 */
export const hubToRefusal = (hubTo: readonly Who[], room: string | undefined, isReplica: (room: string) => boolean,
  isMember: (room: string, w: Who) => boolean, nameOf: (uid: string) => string | undefined): string | undefined => {
  if (!hubTo.length) return undefined;
  if (room && isReplica(room) && hubTo.every((w) => isMember(room, w))) return undefined;
  return "认不出这个地址: " + hubTo.map((w) => nameOf(w.id) ?? w.id).join(", ") + " 是中枢成员, 只能在有它在座的远端入座 room 里点名 (给 room)";
};
