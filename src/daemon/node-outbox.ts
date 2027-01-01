// 节点侧上行队列 (阶段 2 步骤 5, 契约 docs/design/multi-deploy-cochannel.md 附录 A.3 / A.6「上行幂等的落盘」):
//  - `<stateDir>/node-outbox.jsonl`: 每行 `{idem, frame, at}`。**先落盘 (fsync) 再发**, 收到中枢的回答才删 (整文件原子重写) ——
//    节点 daemon 重启后重发用的是同一个 idem, 中枢按 (nodeId, idem) 认出来, 不产生第二行。
//  - 两条 lane (write / seen), 各自严格按队列顺序、同一时刻只在飞一帧: 同一成员先 progress 后 done 的两句不会在中枢倒序落账;
//    投递多时一串 seen 不会把 write 挤到 15s 之后 (假 202)。两条 lane 共用这一个文件 (seen 的「已报未回」因此跨重启, 见 node-replica.ts)。
//  - 链路问题 (不通 / 超时 / error retry:true) = 留在队头, 2s 后再试; 其余回答 (write.res / ack / error retry:false) = 删掉并交给等的人。
//  - 队头不能永远堵着: 没拿到回答 ≥ GIVE_UP_TRIES 次且排队 ≥ GIVE_UP_AGE_MS = 出队放弃; 条目记着排队时的中枢 (hubId),
//    换中枢 attach 之后旧条目不发给新中枢。放弃 / 不发都以一个本地 `error` (local: true) 交给监听方 —— 由 index.ts 叫醒作者。
//  - 超过一帧上限的 submit 当场抛 FrameTooLarge (否则 svr 按 maxPayload 1009 断连 → 重连 → 再发同一队头, 上下行全停)。
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "pino";
import { MAX_FRAME } from "../shared/node-link.js";
import { idemOf } from "../shared/node-write.js";
import { expandHome } from "../shared/paths.js";
import type { DownlinkLink } from "./node-replica.js";

export const outboxFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-outbox.jsonl");

export interface OutboxEntry { idem: string; frame: Record<string, unknown>; at: number; /** 排队时连的中枢 (老条目没有 = 当前中枢)。 */ hubId?: string }

/** 上行一帧的字节上限: 链路帧上限留 16 KiB 给 v / seq / idem 与 svr → daemon 的转发包装。 */
export const UPLINK_FRAME_MAX = MAX_FRAME - 16 * 1024;
/** 这帧发出去有多大 (按最长的 idem / seq 估)。 */
export const frameBytes = (f: Record<string, unknown>): number =>
  Buffer.byteLength(JSON.stringify({ v: 1, ...f, idem: "x".repeat(64), seq: Number.MAX_SAFE_INTEGER }));
export class FrameTooLarge extends Error {
  readonly code = "frame-too-large";
  constructor(readonly bytes: number) { super(`这一帧 ${bytes} 字节, 超过链路上限 ${UPLINK_FRAME_MAX} 字节 —— 正文太长, 拆成几条或写进文件`); }
}
/** 队头放弃的门槛: 两个都满足才放弃 (链路断着时不发, 不算次数; 中枢短暂不可达不至于丢)。 */
export const GIVE_UP_TRIES = 10;
export const GIVE_UP_AGE_MS = 30 * 60_000;
export const shouldGiveUp = (tries: number, ageMs: number): boolean => tries >= GIVE_UP_TRIES && ageMs >= GIVE_UP_AGE_MS;
export type Lane = "write" | "seen";
export const laneOf = (f: Record<string, unknown>): Lane => (f.type === "seen" ? "seen" : "write");

/** 队列文件: 读一次进内存 (读不懂的行跳过, 同 idem 留第一条)。 */
export const openOutbox = (stateDir: string, log?: Logger) => {
  const file = outboxFileOf(stateDir);
  let q: OutboxEntry[] = [];
  try {
    const seen = new Set<string>();
    q = readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).flatMap((l) => {
      try {
        const x = JSON.parse(l) as Partial<OutboxEntry>;
        if (typeof x.idem !== "string" || !x.frame || typeof x.frame !== "object" || seen.has(x.idem)) return [];
        seen.add(x.idem);
        return [{ idem: x.idem, frame: x.frame, at: Number(x.at) || 0, ...(typeof x.hubId === "string" && x.hubId ? { hubId: x.hubId } : {}) }];
      } catch { return []; }
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log?.warn({ file, err: (e as Error).message }, "node outbox: 队列读不了, 按空起");
  }
  const ensureDir = (): void => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); };
  const put = (e: OutboxEntry): void => {
    ensureDir();
    const fd = openSync(file, "a", 0o600);
    try { writeSync(fd, JSON.stringify(e) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
    q = [...q, e];
  };
  /** 整文件原子重写: tmp 写完 fsync 再 rename (否则崩在 rename 之后可能留下空文件, 排着的全丢)。 */
  const rewrite = (next: OutboxEntry[]): void => {
    ensureDir();
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try { writeFileSync(fd, next.map((e) => JSON.stringify(e) + "\n").join("")); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
    q = next;
  };
  const del = (idem: string): boolean => {
    if (!q.some((e) => e.idem === idem)) return false;
    rewrite(q.filter((e) => e.idem !== idem));
    return true;
  };
  /** 清空 (corps detach): 返回被清掉的条目。 */
  const clear = (): OutboxEntry[] => {
    const was = q;
    if (was.length) rewrite([]);
    return was;
  };
  return { file, all: (): readonly OutboxEntry[] => q, put, del, clear };
};
export type Outbox = ReturnType<typeof openOutbox>;

/** 一帧的回答超时: 小于链路的 30s 心跳判死 (node-link-client 把在等 >30s 的请求当链路坏)。 */
const REQ_TIMEOUT_MS = 15_000;
const RETRY_MS = 2_000;

export interface UplinkDeps {
  link: DownlinkLink;
  outbox: Outbox;
  log: Logger;
  now?: () => number;
  hex8?: () => string;
}

export type AnswerListener = (e: OutboxEntry, answer: Record<string, unknown>) => void;

export const createUplink = (deps: UplinkDeps) => {
  const now = deps.now ?? Date.now;
  const hex8 = deps.hex8 ?? (() => randomBytes(4).toString("hex"));
  const waiters = new Map<string, (f: Record<string, unknown>) => void>();
  const listeners: AnswerListener[] = [];
  const lanes: Record<Lane, { inflight?: string; draining: boolean }> = { write: { draining: false }, seen: { draining: false } };
  /** 队头没拿到回答的次数 (内存; 重启从 0 数, 排队时长按条目的 at 算)。 */
  const tries = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;
  let stats = { sent: 0, answered: 0, retries: 0, gaveUp: 0 };

  const retryable = (f: Record<string, unknown>): boolean => f.type === "error" && f.retry === true;
  const localError = (code: string, reason: string): Record<string, unknown> => ({ type: "error", code, reason, retry: false, local: true });

  /** 一条有了结果 (中枢回答 / 本地放弃): 删掉、交给监听方与等的人。删不掉 = false (重启后按同键重发, 中枢认得出)。 */
  const settle = (e: OutboxEntry, answer: Record<string, unknown>): boolean => {
    try { deps.outbox.del(e.idem); } catch (err) {
      deps.log.error({ err: (err as Error).message }, "node outbox: 删队头写不进去 (重启后会按同键重发, 中枢认得出)");
      return false;
    }
    tries.delete(e.idem);
    stats = { ...stats, answered: stats.answered + 1 };
    listeners.forEach((fn) => { try { fn(e, answer); } catch { /* 监听方自己的错不挡队列 */ } });
    const w = waiters.get(e.idem);
    waiters.delete(e.idem);
    w?.(answer);
    return true;
  };

  /** 按序发这条 lane 的队头, 直到队空 / 链路问题。 */
  const drain = async (lane: Lane): Promise<void> => {
    const L = lanes[lane];
    if (L.draining) return;
    L.draining = true;
    try {
      for (;;) {
        const st = deps.link.status();
        const head = deps.outbox.all().find((e) => laneOf(e.frame) === lane);
        if (!head || st.state !== "up") return;
        if (head.hubId && st.hubId && head.hubId !== st.hubId) {
          deps.log.warn({ idem: head.idem, was: head.hubId, now: st.hubId }, "node outbox: 排队时是另一个中枢, 不发给新中枢");
          if (!settle(head, localError("hub-changed", `排队时连的是中枢 ${head.hubId}, 现在连的是 ${st.hubId} —— 没发出去`))) return;
          continue;
        }
        L.inflight = head.idem;
        stats = { ...stats, sent: stats.sent + 1 };
        const r = await deps.link.request({ ...head.frame, idem: head.idem }, REQ_TIMEOUT_MS);
        L.inflight = undefined;
        if (!r.ok || retryable(r.frame)) {
          const n = (tries.get(head.idem) ?? 0) + 1;
          tries.set(head.idem, n);
          stats = { ...stats, retries: stats.retries + 1 };
          const why = r.ok ? String(r.frame.reason ?? r.frame.code ?? "") : r.reason;
          if (shouldGiveUp(n, now() - head.at)) {
            stats = { ...stats, gaveUp: stats.gaveUp + 1 };
            deps.log.warn({ idem: head.idem, type: head.frame.type, tries: n, reason: why }, "node outbox: 队头一直没拿到回答, 出队放弃");
            if (!settle(head, localError("gave-up", `排队 ${Math.round((now() - head.at) / 60_000)} 分钟、试了 ${n} 次都没拿到中枢的回答 (最后一次: ${why}), 放弃 —— 可能已落账也可能没有`))) return;
            continue;
          }
          deps.log.info({ idem: head.idem, type: head.frame.type, tries: n, reason: why }, "node outbox: 没拿到回答, 留在队头稍后重发");
          return;
        }
        if (!settle(head, r.frame)) return;
      }
    } finally { L.draining = false; }
  };
  const kick = (): void => { void drain("write"); void drain("seen"); };

  /** 先落盘再发; answer 在中枢回答时 resolve (可能在很久以后 —— 调用方自己限时)。frame 不带 idem, 这里生成。
   *  超过一帧上限 = 抛 FrameTooLarge (不进队列)。 */
  const submit = (frame: Record<string, unknown>): { idem: string; answer: Promise<Record<string, unknown>> } => {
    const bytes = frameBytes(frame);
    if (bytes > UPLINK_FRAME_MAX) throw new FrameTooLarge(bytes);
    const idem = idemOf(now(), hex8());
    const answer = new Promise<Record<string, unknown>>((resolve) => waiters.set(idem, resolve));
    const hubId = deps.link.status().hubId;
    deps.outbox.put({ idem, frame: { ...frame, idem }, at: now(), ...(hubId ? { hubId } : {}) });
    kick();
    return { idem, answer };
  };

  const inflight = (idem: string): boolean => lanes.write.inflight === idem || lanes.seen.inflight === idem;
  /** 撤掉一条还没在飞的 (被同 key 的新 seen 取代)。在飞的不撤: 回答照常来。 */
  const cancel = (idem: string): boolean => {
    if (inflight(idem)) return false;
    waiters.delete(idem);
    tries.delete(idem);
    return deps.outbox.del(idem);
  };

  /** corps detach: 清空队列, 每条以本地 error (detached) 交给监听方 (作者要知道这几句没发出去)。 */
  const clear = (): number => {
    const gone = deps.outbox.clear();
    for (const e of gone) {
      tries.delete(e.idem);
      const a = localError("detached", "节点已 detach, 排队中的这一条没发出去");
      listeners.forEach((fn) => { try { fn(e, a); } catch { /* 同上 */ } });
      const w = waiters.get(e.idem);
      waiters.delete(e.idem);
      w?.(a);
    }
    return gone.length;
  };

  const start = (): void => { if (!timer) { timer = setInterval(kick, RETRY_MS); timer.unref?.(); } kick(); };
  const stop = (): void => { if (timer) clearInterval(timer); timer = undefined; };
  const status = () => {
    const q = deps.outbox.all();
    return { queued: q.length, seenQueued: q.filter((e) => laneOf(e.frame) === "seen").length,
      ...(lanes.write.inflight ? { inflight: lanes.write.inflight } : {}), ...(lanes.seen.inflight ? { seenInflight: lanes.seen.inflight } : {}), ...stats };
  };

  return { submit, cancel, clear, kick, start, stop, status, pending: (): readonly OutboxEntry[] => deps.outbox.all(), onAnswer: (fn: AnswerListener): void => { listeners.push(fn); } };
};
export type Uplink = ReturnType<typeof createUplink>;

/** 上行 write 最终没写进中枢、而 HTTP 调用方已不在等 (回过 202 / 节点重启过) 时叫醒作者 (index.ts 接 fire = 作者自己 room 的 trigger)。
 *  awaited = 调用方还在 15s 窗口里等的 idem: 它们的结果在 HTTP 回包里, 不重复提醒。 */
export const watchUplinkFailures = (up: { onAnswer: (fn: AnswerListener) => void }, o: {
  awaited: ReadonlySet<string>;
  notice: (frame: Record<string, unknown>, answer: Record<string, unknown>) => string | undefined;
  fire: (uid: string, text: string) => void;
  log: Logger;
}): void => {
  up.onAnswer((e, a) => {
    if (o.awaited.has(e.idem)) return;
    const text = o.notice(e.frame, a);
    if (!text) return;
    if (typeof e.frame.as !== "string") { o.log.warn({ idem: e.idem }, "nodes: 上行失败, 帧上没有作者"); return; }
    try { o.fire(e.frame.as, text); } catch (err) { o.log.warn({ idem: e.idem, err: String(err) }, "nodes: 上行失败提醒没落下"); }
  });
};
