// 节点侧上行队列 (阶段 2 步骤 5, 契约 docs/design/multi-deploy-cochannel.md 附录 A.3 / A.6「上行幂等的落盘」):
//  - `<stateDir>/node-outbox.jsonl`: 每行 `{idem, frame, at}`。**先落盘 (fsync) 再发**, 收到中枢的回答才删 (整文件原子重写) ——
//    节点 daemon 重启后重发用的是同一个 idem, 中枢按 (nodeId, idem) 认出来, 不产生第二行。
//  - 发送严格按队列顺序、同一时刻只在飞一帧: 同一成员先 progress 后 done 的两句不会在中枢倒序落账。
//  - 链路问题 (不通 / 超时 / error retry:true) = 留在队头, 2s 后再试; 其余回答 (write.res / ack / error retry:false) = 删掉并交给等的人。
//  - write 与 seen 共用这一个队列 (seen 的「已报未回」因此跨重启, 见 node-replica.ts)。
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "pino";
import { idemOf } from "../shared/node-write.js";
import { expandHome } from "../shared/paths.js";
import type { DownlinkLink } from "./node-replica.js";

export const outboxFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-outbox.jsonl");

export interface OutboxEntry { idem: string; frame: Record<string, unknown>; at: number }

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
        return [{ idem: x.idem, frame: x.frame, at: Number(x.at) || 0 }];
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
  const del = (idem: string): boolean => {
    if (!q.some((e) => e.idem === idem)) return false;
    const next = q.filter((e) => e.idem !== idem);
    ensureDir();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, next.map((e) => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
    renameSync(tmp, file);
    q = next;
    return true;
  };
  return { file, all: (): readonly OutboxEntry[] => q, put, del };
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
  let inflight: string | undefined;
  let draining = false;
  let timer: NodeJS.Timeout | undefined;
  let stats = { sent: 0, answered: 0, retries: 0 };

  const retryable = (f: Record<string, unknown>): boolean => f.type === "error" && f.retry === true;

  /** 按序发队头, 直到队空 / 链路问题。 */
  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      for (;;) {
        const head = deps.outbox.all()[0];
        if (!head || deps.link.status().state !== "up") return;
        inflight = head.idem;
        stats = { ...stats, sent: stats.sent + 1 };
        const r = await deps.link.request({ ...head.frame, idem: head.idem }, REQ_TIMEOUT_MS);
        inflight = undefined;
        if (!r.ok || retryable(r.frame)) {
          stats = { ...stats, retries: stats.retries + 1 };
          deps.log.info({ idem: head.idem, type: head.frame.type, reason: r.ok ? r.frame.reason : r.reason }, "node outbox: 没拿到回答, 留在队头稍后重发");
          return;
        }
        try { deps.outbox.del(head.idem); } catch (e) {
          deps.log.error({ err: (e as Error).message }, "node outbox: 删队头写不进去 (重启后会按同键重发, 中枢认得出)");
          return;
        }
        stats = { ...stats, answered: stats.answered + 1 };
        listeners.forEach((fn) => { try { fn(head, r.frame); } catch { /* 监听方自己的错不挡队列 */ } });
        const w = waiters.get(head.idem);
        waiters.delete(head.idem);
        w?.(r.frame);
      }
    } finally { draining = false; }
  };
  const kick = (): void => { void drain(); };

  /** 先落盘再发; answer 在中枢回答时 resolve (可能在很久以后 —— 调用方自己限时)。frame 不带 idem, 这里生成。 */
  const submit = (frame: Record<string, unknown>): { idem: string; answer: Promise<Record<string, unknown>> } => {
    const idem = idemOf(now(), hex8());
    const answer = new Promise<Record<string, unknown>>((resolve) => waiters.set(idem, resolve));
    deps.outbox.put({ idem, frame: { ...frame, idem }, at: now() });
    kick();
    return { idem, answer };
  };

  /** 撤掉一条还没在飞的 (被同 key 的新 seen 取代)。在飞的不撤: 回答照常来。 */
  const cancel = (idem: string): boolean => {
    if (inflight === idem) return false;
    waiters.delete(idem);
    return deps.outbox.del(idem);
  };

  const start = (): void => { if (!timer) { timer = setInterval(kick, RETRY_MS); timer.unref?.(); } kick(); };
  const stop = (): void => { if (timer) clearInterval(timer); timer = undefined; };
  const status = () => ({ queued: deps.outbox.all().length, ...(inflight ? { inflight } : {}), ...stats });

  return { submit, cancel, kick, start, stop, status, pending: (): readonly OutboxEntry[] => deps.outbox.all(), onAnswer: (fn: AnswerListener): void => { listeners.push(fn); } };
};
export type Uplink = ReturnType<typeof createUplink>;
