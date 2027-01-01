// 节点侧上行队列 (阶段 2 步骤 5, 契约 docs/design/multi-deploy-cochannel.md 附录 A.3 / A.6「上行幂等的落盘」):
//  - `<stateDir>/node-outbox.jsonl`: 每行 `{idem, frame, at}`。**先落盘 (fsync) 再发**, 收到中枢的回答才删 (整文件原子重写) ——
//    节点 daemon 重启后重发用的是同一个 idem, 中枢按 (nodeId, idem) 认出来, 不产生第二行。
//  - 两条 lane (write / seen), 各自严格按队列顺序、同一时刻只在飞一帧: 同一成员先 progress 后 done 的两句不会在中枢倒序落账;
//    投递多时一串 seen 不会把 write 挤到 15s 之后 (假 202)。两条 lane 共用这一个文件 (seen 的「已报未回」因此跨重启, 见 node-replica.ts)。
//  - 链路问题 (不通 / 超时 / error retry:true) = 留在队头, 2s 后再试; 其余回答 (write.res / ack / error retry:false) = 删掉并交给等的人。
//  - 队头不能永远堵着: 没拿到回答 ≥ GIVE_UP_TRIES 次且排队 ≥ GIVE_UP_AGE_MS = 出队放弃 (不分原因累计 up 满 GIVE_UP_HARD_MS 也放弃); 条目记着排队时的中枢 (hubId),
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

export interface OutboxEntry {
  idem: string; frame: Record<string, unknown>; at: number; /** 排队时连的中枢 (老条目没有 = 当前中枢)。 */ hubId?: string;
  /** 链路 up 着已试的累计时长 (跨 reload 接着算, 见 UP_PERSIST_STEP_MS); 老条目没有 = 0。 */ upMs?: number;
}

/** 上行一帧的字节上限: 链路帧上限留 16 KiB 给 v / seq / idem 与 svr → daemon 的转发包装。 */
export const UPLINK_FRAME_MAX = MAX_FRAME - 16 * 1024;
/** 这帧发出去有多大 (按最长的 idem / seq 估)。 */
export const frameBytes = (f: Record<string, unknown>): number =>
  Buffer.byteLength(JSON.stringify({ v: 1, ...f, idem: "x".repeat(64), seq: Number.MAX_SAFE_INTEGER }));
export class FrameTooLarge extends Error {
  readonly code = "frame-too-large";
  constructor(readonly bytes: number) { super(`这一帧 ${bytes} 字节, 超过链路上限 ${UPLINK_FRAME_MAX} 字节 —— 正文太长, 拆成几条或写进文件`); }
}
/** 队头放弃的门槛: 没拿到回答的次数 + 链路 up 的累计时长两个都满足才放弃。只数「没回答」(超时 / 断链), 中枢回的 hub-down 之类
 *  可重试 error 不计次数; 时长只累计链路 up 着、且在试的时间 (相邻两次尝试的间隔封顶 UP_GAP_CAP_MS) —— 笔记本合盖几小时回来恰逢中枢 reload,
 *  不至于 20s 内把整串积压放弃掉。 */
export const GIVE_UP_TRIES = 10;
export const GIVE_UP_AGE_MS = 30 * 60_000;
export const UP_GAP_CAP_MS = 10_000;
/** 不分原因的总兜底: 队头链路 up 着累计试了这么久还没结掉 (含中枢一直回 retry:true 的 error —— 那种不计次数) = 放弃。
 *  upMs 随条目落盘 (每多 UP_PERSIST_STEP_MS 写回一次), daemon 隔几小时 reload 一次也接着累计; 再加一道排队墙钟上限
 *  GIVE_UP_WALL_MS (entry.at 起算), 两条任一满足即放弃。只在一次尝试没结掉之后判 —— 合盖三天回来的条目先照常试一次。 */
export const GIVE_UP_HARD_MS = 24 * 60 * 60_000;
export const GIVE_UP_WALL_MS = 72 * 60 * 60_000;
export const UP_PERSIST_STEP_MS = 60_000;
export const shouldGiveUp = (tries: number, upMs: number, ageMs = 0): boolean =>
  (tries >= GIVE_UP_TRIES && upMs >= GIVE_UP_AGE_MS) || upMs >= GIVE_UP_HARD_MS || ageMs >= GIVE_UP_WALL_MS;
export type Lane = "write" | "seen";
export const laneOf = (f: Record<string, unknown>): Lane => (f.type === "seen" ? "seen" : "write");

/** seen lane 自己一个文件: 每条 settle 都整文件重写 + fsync, 分开后一串 seen 的回答不再连带重写排着的 write。 */
export const outboxSeenFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-outbox-seen.jsonl");

const parseLine = (l: string): OutboxEntry | undefined => {
  try {
    const x = JSON.parse(l) as Partial<OutboxEntry>;
    if (typeof x.idem !== "string" || !x.frame || typeof x.frame !== "object") return undefined;
    return { idem: x.idem, frame: x.frame, at: Number(x.at) || 0, ...(typeof x.hubId === "string" && x.hubId ? { hubId: x.hubId } : {}),
      ...(typeof x.upMs === "number" && Number.isFinite(x.upMs) && x.upMs > 0 ? { upMs: x.upMs } : {}) };
  } catch { return undefined; }
};

/** 一个 lane 的队列文件: 读一次进内存 (读不懂的行跳过, 同 idem 留第一条); 追加 + fsync, 删 = tmp 写完 fsync 再 rename。 */
const openLaneFile = (file: string, log?: Logger) => {
  let q: OutboxEntry[] = [];
  try {
    const seen = new Set<string>();
    q = readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).flatMap((l) => {
      const e = parseLine(l);
      if (!e || seen.has(e.idem)) return [];
      seen.add(e.idem);
      return [e];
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
  const clear = (): OutboxEntry[] => { const was = q; if (was.length) rewrite([]); return was; };
  /** 改一条 (upMs 写回): 整文件原子重写; 没有这条 = false。 */
  const patch = (idem: string, fields: Partial<Pick<OutboxEntry, "upMs">>): boolean => {
    if (!q.some((e) => e.idem === idem)) return false;
    rewrite(q.map((e) => (e.idem === idem ? { ...e, ...fields } : e)));
    return true;
  };
  return { all: (): readonly OutboxEntry[] => q, put, del, clear, rewrite, patch };
};

/** 上行队列: write lane 在 node-outbox.jsonl, seen lane 在 node-outbox-seen.jsonl。老版本写在同一个文件里的 seen 启动时搬过去。 */
export const openOutbox = (stateDir: string, log?: Logger) => {
  const file = outboxFileOf(stateDir);
  const seenFile = outboxSeenFileOf(stateDir);
  const lanes: Record<Lane, ReturnType<typeof openLaneFile>> = { write: openLaneFile(file, log), seen: openLaneFile(seenFile, log) };
  const stray = lanes.write.all().filter((e) => laneOf(e.frame) === "seen");
  if (stray.length) {
    // 先落到 seen 文件再从 write 文件摘: 崩在中间 = 两边都有, 下次启动 seen 那边按 idem 去重。
    const have = new Set(lanes.seen.all().map((e) => e.idem));
    stray.filter((e) => !have.has(e.idem)).forEach((e) => lanes.seen.put(e));
    lanes.write.rewrite(lanes.write.all().filter((e) => laneOf(e.frame) !== "seen"));
  }
  const all = (): readonly OutboxEntry[] => [...lanes.write.all(), ...lanes.seen.all()];
  return {
    file, seenFile, all,
    /** 这条 lane 的队头。 */
    head: (lane: Lane): OutboxEntry | undefined => lanes[lane].all()[0],
    put: (e: OutboxEntry): void => lanes[laneOf(e.frame)].put(e),
    del: (idem: string): boolean => lanes.write.del(idem) || lanes.seen.del(idem),
    patch: (idem: string, fields: Partial<Pick<OutboxEntry, "upMs">>): boolean => lanes.write.patch(idem, fields) || lanes.seen.patch(idem, fields),
    /** 清空 (corps detach): 返回被清掉的条目。 */
    clear: (): OutboxEntry[] => [...lanes.write.clear(), ...lanes.seen.clear()],
  };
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
  /** 链路没连着时条目记哪个中枢 (node-link.json 的 hubId)。 */
  hubIdOf?: () => string | undefined;
}

export type AnswerListener = (e: OutboxEntry, answer: Record<string, unknown>) => void;

export const createUplink = (deps: UplinkDeps) => {
  const now = deps.now ?? Date.now;
  const hex8 = deps.hex8 ?? (() => randomBytes(4).toString("hex"));
  const waiters = new Map<string, (f: Record<string, unknown>) => void>();
  const listeners: AnswerListener[] = [];
  const lanes: Record<Lane, { inflight?: string; draining: boolean }> = { write: { draining: false }, seen: { draining: false } };
  /** 队头没拿到回答的次数与链路 up 着在试的累计时长 (内存; 重启从 0 数)。last = 上一次尝试的时刻。 */
  const tries = new Map<string, { n: number; upMs: number; last: number }>();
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
        const head = deps.outbox.head(lane);
        if (!head || st.state !== "up") return;
        if (head.hubId && st.hubId && head.hubId !== st.hubId) {
          deps.log.warn({ idem: head.idem, was: head.hubId, now: st.hubId }, "node outbox: 排队时是另一个中枢, 不发给新中枢");
          if (!settle(head, localError("hub-changed", `排队时连的是中枢 ${head.hubId}, 现在连的是 ${st.hubId} —— 没发出去`))) return;
          continue;
        }
        L.inflight = head.idem;
        stats = { ...stats, sent: stats.sent + 1 };
        const started = now();
        const r = await deps.link.request({ ...head.frame, idem: head.idem }, REQ_TIMEOUT_MS);
        L.inflight = undefined;
        if (!r.ok || retryable(r.frame)) {
          // 链路 up 着在试的时长: 相邻两次尝试的间隔 (封顶, 合盖 / 断链期间不算) + 这一次等回答的时间。
          const t = tries.get(head.idem) ?? { n: 0, upMs: head.upMs ?? 0, last: started };
          const upMs = t.upMs + Math.min(UP_GAP_CAP_MS, Math.max(0, started - t.last)) + Math.max(0, now() - started);
          // 只数「没回答」; 中枢回的可重试 error (hub-down …) 说明链路与中枢 svr 都在, 等它好, 不算次数。
          const n = t.n + (r.ok ? 0 : 1);
          tries.set(head.idem, { n, upMs, last: now() });
          // 累计 up 时长每多一分钟写回条目: reload 后接着算 (次数 n 不落盘, 只用于「30 分钟 + 10 次」那条快门槛)。
          if (upMs - (head.upMs ?? 0) >= UP_PERSIST_STEP_MS) {
            try { deps.outbox.patch(head.idem, { upMs }); } catch (e) { deps.log.warn({ idem: head.idem, err: (e as Error).message }, "node outbox: upMs 写回失败 (内存里照算)"); }
          }
          const ageMs = head.at > 0 ? Math.max(0, now() - head.at) : 0;
          stats = { ...stats, retries: stats.retries + 1 };
          const why = r.ok ? String(r.frame.reason ?? r.frame.code ?? "") : r.reason;
          if (shouldGiveUp(n, upMs, ageMs)) {
            stats = { ...stats, gaveUp: stats.gaveUp + 1 };
            deps.log.warn({ idem: head.idem, type: head.frame.type, tries: n, upMs, reason: why }, "node outbox: 队头一直没拿到回答, 出队放弃");
            if (!settle(head, localError("gave-up", `排队 ${Math.round(ageMs / 3_600_000)} 小时、链路通着试了 ${Math.round(upMs / 60_000)} 分钟 (${n} 次没拿到回答) 都没结掉 (最后一次: ${why}), 放弃 —— 可能已落账也可能没有`))) return;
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
    // 链路不通时 status 里可能没有 hubId: 退回 node-link.json 里的。
    const hubId = deps.link.status().hubId ?? deps.hubIdOf?.();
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

/** 提醒 trigger 落哪个 room (纯): 缺省它的 base room; base 是副本 (节点上只读) 就退到它在座的第一个本地 room; 都没有 = undefined。 */
export const triggerRoomOf = (base: string, isReplica: (room: string) => boolean, localRoomsWith: () => readonly string[]): string | undefined =>
  !isReplica(base) ? base : localRoomsWith().find((r) => !isReplica(r));
