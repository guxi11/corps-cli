// 阶段 2 步骤 4 (下行 + 节点只读副本 + seen 上报) 的纯规则, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `pull` / `rows` / `seen`、
// A.3 游标、A.6。IO 两边: 中枢 daemon/node-feed.ts (按游标切账本 op、挂起等写入、写 seen op), 节点 daemon/node-replica.ts
// (副本表 node-replicas.json、拉取循环、按 from 校验追加、seen 覆盖层)。
//
// 游标 n = 该 room 账本里已下行的 op 序号 (1 起, 与 RoomState.rev 同口径) —— 不是消息 seq (seq 不数 join / seen / amend …)。
import { MAX_FRAME } from "./node-link.js";
import type { RoomOp } from "./room.js";

/** pull 的 waitMs 上限 (必须小于请求回答超时 30s)。 */
export const PULL_WAIT_MAX_MS = 20_000;
/** 一次 rows 的上限: op 数 / 字节 (JSON 长度之和)。 */
export const ROWS_MAX_OPS = 1000;
export const ROWS_MAX_BYTES = 512 * 1024;
/** 单个 op 序列化后的字节上限: 一帧上限留 64 KiB 给 rows 外壳 / names / v·seq。超过的下发同序号的占位 op (见 fitOp) ——
 *  原样发会被 svr 按 maxPayload 以 1009 断连, 重连后游标没动又拿同一个 op, 下行 (连带上行) 永久停摆。 */
export const OP_MAX_BYTES = MAX_FRAME - 64 * 1024;

const opBytes = (o: RoomOp): number => Buffer.byteLength(JSON.stringify(o));
/** 按字节截一段 UTF-8 (不切坏多字节字符)。 */
const clipBytes = (t: string, max: number): string => {
  if (Buffer.byteLength(t) <= max) return t;
  const b = Buffer.from(t).subarray(0, Math.max(0, max));
  return b.toString("utf8").replace(/\uFFFD+$/, "");
};
/** 超大 op → 同序号的占位 op (纯): 只截 text (其余字段照旧, fold 出的 seq / id / duty / 成员不变), 标 `truncated: true` + 原文字节数
 *  `textBytes`; 节点副本存的就是占位。没超 = 原样返回。截完仍超 (text 之外的字段就超了) 也照发占位, 由调用方记日志。 */
export const fitOp = (o: RoomOp, max = OP_MAX_BYTES): RoomOp => {
  const size = opBytes(o);
  if (size <= max) return o;
  const text = (o as { text?: unknown }).text;
  if (typeof text !== "string") return o;
  const textBytes = Buffer.byteLength(text);
  const keep = Math.max(0, textBytes - (size - max) - 256);
  return { ...o, text: clipBytes(text, keep) + `\n…[下行截断: 原文 ${textBytes} 字节, 超过链路单帧上限; 全文只在中枢]`, truncated: true, textBytes } as RoomOp;
};

/** 规整 pull 的 waitMs: 缺省 / 非法 = 上限, 夹在 [0, PULL_WAIT_MAX_MS]。 */
export const clampWait = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(PULL_WAIT_MAX_MS, Math.floor(v))) : PULL_WAIT_MAX_MS;

/** svr 转 pull / card.pull (都是长轮询, 上限同为 20s) 给 daemon 的 socket 超时: 挂起时长 + 余量; card.send / card.update 要等中枢那头发卡 / 改卡, 10s; 其余帧 5s。 */
export const frameTimeoutMs = (f: { type?: unknown; waitMs?: unknown }): number =>
  f.type === "pull" || f.type === "card.pull" ? clampWait(f.waitMs) + 5_000 : f.type === "card.send" || f.type === "card.update" ? 10_000 : 5_000;

/** cursors 规整: 只收 `{[room]: 非负整数}`, 其余丢掉。 */
export const parseCursors = (v: unknown): Record<string, number> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v as Record<string, unknown>)
    .filter(([room, n]) => !!room && Number.isSafeInteger(n) && (n as number) >= 0) as Array<[string, number]>);
};

/** pull.skip 规整: 节点这一轮不要的 room (它跳过了: 属另一个中枢 / 本地同 id 非副本 …) —— 中枢连在座的也不给, 否则缺游标按 0 从头给、
 *  每轮立刻回它的前 1000 op, 把别的 room 饿死。只收非空字符串, 至多 1000 个。 */
export const parseSkip = (v: unknown): Set<string> =>
  new Set(Array.isArray(v) ? (v.filter((x) => typeof x === "string" && !!x) as string[]).slice(0, 1000) : []);
/** 把列表从第 k 个起转一圈 (纯): 上限截断时按 room 轮转起点, 不总让排前面的大 room 占满每一帧。 */
export const rotate = <T>(xs: readonly T[], k: number): T[] => (xs.length ? [...xs.slice(k % xs.length), ...xs.slice(0, k % xs.length)] : []);

export interface RowsEntry { room: string; from: number; ops: RoomOp[]; rev: number; gone?: true }
/** 占位后仍超 OP_MAX_BYTES 的 op (没有 text 可截: card / 判决之类): room + op 序号 + 字节数, 调用方记 error 日志 / 计数。 */
export interface OversizeOp { room: string; n: number; bytes: number }
export interface RowsPlan { rooms: RowsEntry[]; more: boolean; oversize?: OversizeOp[] }

/** 中枢视角下的一个 room: 当前 op 总数 + 按需读 n 之后的 op (只在 rev > n 时才读盘)。 */
export interface FeedRoom { room: string; rev: number; opsAfter: (n: number) => RoomOp[] }

/** 算一次 rows (纯): seated = 本节点已入座的 room (游标缺 = 0 从头给); left = 游标里报了、已不在座的 room, rev 由调用方
 *  定成「最多给到第几个 op」(离座 = 那条 leave op; 无权读 = 0), 给完标 gone。
 *  在座 room 节点游标比中枢 rev 还大 (中枢账本不是它抄的那一份) = 从 1 起重给, 节点按 from 不连续丢副本重拉;
 *  left 的游标已到 / 超过上限 = 只回 gone 空段, 不重给。
 *  截断: 总 op 数 ≤ maxOps、总字节 (UTF-8) ≤ maxBytes, 但每次至少给一个 op (单个大 op 不能把下行卡死); 截了就 more。
 *  单个 op 超过 OP_MAX_BYTES 的换成占位 (fitOp), 保证一帧发得出去; 截不了 (没有 text) 的照发并列进 oversize。 */
export const planRows = (
  seated: readonly FeedRoom[], left: readonly FeedRoom[], cursors: Readonly<Record<string, number>>,
  lim: { maxOps: number; maxBytes: number } = { maxOps: ROWS_MAX_OPS, maxBytes: ROWS_MAX_BYTES },
): RowsPlan => {
  const out: RowsEntry[] = [];
  const oversize: OversizeOp[] = [];
  let ops = 0, bytes = 0, more = false;
  const take = (r: FeedRoom, gone: boolean): void => {
    const cur = cursors[r.room] ?? 0;
    const n = cur > r.rev ? (gone ? r.rev : 0) : cur;
    if (r.rev <= n) { if (gone) out.push({ room: r.room, from: n + 1, ops: [], rev: r.rev, gone: true }); return; }
    if (more) return;
    const all = r.opsAfter(n).map((o) => fitOp(o));
    const picked: RoomOp[] = [];
    for (const o of all) {
      const size = opBytes(o);
      if ((ops > 0 || picked.length > 0) && (ops + 1 > lim.maxOps || bytes + size > lim.maxBytes)) { more = true; break; }
      if (size > OP_MAX_BYTES) oversize.push({ room: r.room, n: n + 1 + picked.length, bytes: size });
      picked.push(o); ops += 1; bytes += size;
    }
    if (picked.length) out.push({ room: r.room, from: n + 1, ops: picked, rev: r.rev, ...(gone && picked.length === all.length ? { gone: true as const } : {}) });
    else if (all.length) more = true;
  };
  seated.forEach((r) => take(r, false));
  left.forEach((r) => take(r, true));
  return { rooms: out, more, ...(oversize.length ? { oversize } : {}) };
};

/** 节点收到一段 rows 后怎么处理这个 room (纯): 接上就追加; from ≠ n+1 = 丢副本从 0 重拉; 空段只看 gone。 */
export type RowsAction = { act: "append"; ops: RoomOp[]; gone: boolean } | { act: "resync" } | { act: "none"; gone: boolean };
export const judgeRows = (n: number, e: { from: number; ops: readonly RoomOp[]; gone?: boolean }): RowsAction => {
  if (!e.ops.length) return { act: "none", gone: !!e.gone };
  if (e.from !== n + 1) return { act: "resync" };
  return { act: "append", ops: [...e.ops], gone: !!e.gone };
};

/** 中枢记住多少个 (节点, batchAt) → 中枢批次时刻 的映射 (同一批跨 room 对齐成同一个中枢时刻; 只需覆盖一批的几个 room 与重发)。 */
export const BATCH_MAP_MAX = 512;

/** 中枢对一帧 seen 的校验 (纯)。dup = 游标相等且「不算新的一批」, 回 ack 但不写第二行。
 *  游标相等只在一种情况下算新的一批: 已读过的行被后来的 assign 判决补投 (room-hub pending 的 batches 条件) ——
 *  中枢自己核「该成员名下有开着的 assign duty 且它晚于已记的最近一批」(assignPending), 核不到一律 dup:
 *  不信节点的 batchAt (只是批次名), 也就没有限频的边角, 节点拿同 seq 刷 seen 写不出 op。 */
export type SeenVerdict = { ok: true; dup: boolean } | { ok: false; code: string; reason: string };
export const judgeSeen = (a: {
  /** uid 在中枢名册里属于哪个节点 (undefined = 不是远端成员 / 没有这条记录)。 */
  uidNode: string | undefined; nodeId: string; roomExists: boolean; isMember: boolean; seq: number; maxSeq: number; curSeen: number;
  /** 该成员名下有开着的 assign duty, 且 duty.at > 它已记的最近一批 (中枢现算)。 */
  assignPending?: boolean;
}): SeenVerdict => {
  if (a.uidNode !== a.nodeId) return { ok: false, code: "not-seated", reason: "这个 uid 不是本节点的远端成员" };
  if (!a.roomExists) return { ok: false, code: "room-unknown", reason: "中枢没有这个 room" };
  if (!a.isMember) return { ok: false, code: "not-seated", reason: "这个成员不在该 room" };
  if (!Number.isSafeInteger(a.seq) || a.seq < 1) return { ok: false, code: "bad-request", reason: "seq 要正整数" };
  if (a.seq > a.maxSeq) return { ok: false, code: "seen-ahead", reason: `seq ${a.seq} 超过该 room 最大 seq ${a.maxSeq}` };
  if (a.seq < a.curSeen) return { ok: false, code: "seen-regress", reason: `seq ${a.seq} 比中枢已记的 ${a.curSeen} 小 (seen 不回退)` };
  return { ok: true, dup: a.seq === a.curSeen && !a.assignPending };
};

// ── 节点副本表 `<stateDir>/node-replicas.json` ─────────────────────────────

/** 一个副本: 属于哪个中枢、抄到哪 (n, 镜像; 真值是副本文件 fold 出的 rev)、是否已冻结 (离座 = gone, 不再拉)。 */
export interface Replica { hubId: string; n: number; frozen?: boolean; at: number; /** 中枢给的成员 uid → 名字 (rows.names, 最新一次为准)。 */ names?: Readonly<Record<string, string>> }
export type Replicas = Readonly<Record<string, Replica>>;

/** rows.names / 表里的 names 规整: 只收 `{uid: 非空字符串}`。 */
export const parseNames = (v: unknown): Record<string, string> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k, n]) => !!k && typeof n === "string" && !!n.trim()) as Array<[string, string]>)
    : {};
/** 副本表里找一个 uid 的中枢名 (任一副本认得就算)。 */
export const replicaNameOf = (t: Replicas, uid: string): string | undefined =>
  Object.values(t).map((r) => r.names?.[uid]).find((n): n is string => !!n);

/** 反查: 中枢名 → uid (节点上 chat_say 的 to 写中枢成员名字时用; 不分大小写)。 */
export const replicaUidOf = (t: Replicas, name: string): string | undefined => {
  const want = name.toLowerCase();
  return Object.values(t).flatMap((r) => Object.entries(r.names ?? {})).find(([, n]) => n.toLowerCase() === want)?.[0];
};

export const parseReplicas = (v: unknown): Replicas => {
  const t = (v as { replicas?: unknown } | null)?.replicas;
  if (!t || typeof t !== "object" || Array.isArray(t)) return {};
  return Object.fromEntries(Object.entries(t as Record<string, unknown>).flatMap(([room, r]) => {
    const x = r as Record<string, unknown> | null;
    if (!room || !x || typeof x.hubId !== "string") return [];
    const names = parseNames(x.names);
    return [[room, { hubId: x.hubId, n: Number.isSafeInteger(x.n) && (x.n as number) >= 0 ? (x.n as number) : 0, ...(x.frozen === true ? { frozen: true } : {}), at: Number(x.at) || 0,
      ...(Object.keys(names).length ? { names } : {}) }]];
  }));
};
export const serializeReplicas = (t: Replicas): string => `${JSON.stringify({ version: 1, replicas: t }, null, 2)}\n`;

/** 这一轮 pull 报哪些游标: 本中枢名下未冻结的副本 ∪ node-seats.json 里入座过的 room (没有副本的报 0)。
 *  rev = 副本此刻的 op 数 (文件真值; 没有文件 = 0)。 */
export const cursorsFor = (t: Replicas, hubId: string, seatedRooms: readonly string[], rev: (room: string) => number): Record<string, number> => {
  const frozen = (room: string): boolean => t[room]?.hubId === hubId && !!t[room]?.frozen;
  const rooms = new Set([...Object.entries(t).filter(([, r]) => r.hubId === hubId).map(([room]) => room), ...seatedRooms].filter((r) => !frozen(r)));
  return Object.fromEntries([...rooms].map((room) => [room, rev(room)]));
};

// ── seen 覆盖层 (节点内存) ───────────────────────────────────────────────

/** 「已报未回」: 投递成功、seen 帧发了、中枢写的 seen op 还没下行。有效游标 = max(副本上的 seen, 覆盖层); 批次同理
 *  (room-hub 把 max(副本 batches 末项, 覆盖层 at) 当最近一批 —— 否则 assign 补投条件 `判决 at > 最近一批` 在下行前一直成立)。 */
export const effectiveSeen = (replicaSeen: number, overlay: number | undefined): number => Math.max(replicaSeen, overlay ?? 0);
/** 覆盖层里还没拿到中枢 ack 的一条的批次时刻: 当作无穷晚 —— ack 之前一律挡 assign 补投 (节点钟与中枢钟不可比, 不拿节点时刻去比)。 */
export const PENDING_AT = Number.MAX_SAFE_INTEGER;
/** 覆盖层这条可以撤了: 副本上的 seen 与最近一批都已追上 (批次时刻 = 中枢 ack 回的 at, 与副本 batches 同一个钟)。 */
export const overlayCaughtUp = (replica: { seen: number; lastBatch: number }, overlay: { seq: number; at: number }): boolean =>
  replica.seen >= overlay.seq && replica.lastBatch >= overlay.at;
