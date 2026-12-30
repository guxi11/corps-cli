// 「最近投递过哪些行」的持久记录 —— 短 id (纯 seq) 补全的唯一依据。
//
// 注入文本里的行 id 只写 seq (hash 段在块头); 模型过一会儿才回 `re: "229"`, 那时这一轮早已
// 轮终、daemon 也可能 reload 过 —— 内存里的 turns 已经没了。所以按**投递事实**记账: 每次
// 注入成功写下这一批渲染过的 {room, seqs}, 保留最近 N 批 / 时间窗内, 落 stateDir 下一个小
// json (读写都不抛, 坏了当空重开 —— 它只是补全依据, 丢了顶多让短 id 退回可行动报错)。
//
// 同一份记录也是工具「缺省 room」的落盘依据 (room-hub `defaultRoom`): 内存里的 turns 在 reload 后没了,
// 但「这一轮被哪些 room 唤醒」= 最近一次**轮终标记**之后投进去的那些批次。轮终标记 (`closeTurn`) 由 hub 的
// onIdle 写, 作为一条 `closed` 的空批次夹在批次之间 (只留最新一枚, 读侧一律按数组次序而非时间戳判先后)。
import { loadJsonMap } from "../shared/json-map-store.js";

export interface DeliveryBatch {
  at: number;
  /** 这一批注入里渲染过的 room 与行号 (row id 的 seq 段)。 */
  rooms: Array<{ room: string; seqs: number[] }>;
  /** 轮终标记 (不是投递): 其后的批次才属于「当前这一轮」。 */
  closed?: boolean;
  /** 有轮终标记的版本写的批次 (=2)。旧版 daemon 写的批次没有它, 也没有谁给它们补过轮终标记 ——
   *  `turnShown` 一律当「已结束」不认, 否则升级那一刻起 60 分钟内的旧批次会被读成「当前这一轮」。 */
  v?: 2;
}

export interface ShortIdLog {
  /** 记一批成功的投递 (同一批跨 room 共用一个 at)。 */
  record: (uid: string, batch: DeliveryBatch) => void;
  /** 这个 uid 最近投递过 seq 的 room (去重); 0 个 = 没投过 / 已出窗。 */
  roomsOfSeq: (uid: string, seq: number) => string[];
  /** 这一轮结束了 (hub.onIdle): 之后 `turnRooms` 不再返回此前的批次。已是轮终 / 没有记录 = 不写盘。 */
  closeTurn: (uid: string) => void;
  /** 当前这一轮投进去的批次里渲染过的 room 与行号: 最近一次轮终标记之后、且是有轮终标记的版本写的批次 (旧版批次不认); 出窗 / 没有 = []。 */
  turnShown: (uid: string) => Array<{ room: string; seqs: number[] }>;
  /** 当前这一轮最近一批投递的时刻 (同 `turnShown` 的口径: 最近一次轮终标记之后、有轮终标记版本、窗口内); 0 = 没有。 */
  turnAt: (uid: string) => number;
  /** `turnShown` 涉及的 room (去重, 先到先排)。 */
  turnRooms: (uid: string) => string[];
  /** 诊断 / 测试: 这个 uid 现存的批次 (已出窗的不算, 轮终标记不算)。 */
  batches: (uid: string) => DeliveryBatch[];
}

/** 保留最近 20 批, 且只认 60 分钟内的 —— 再早的引用该用全形 (块头 hash + 行号) 自救。 */
export const SHORT_ID_MAX_BATCHES = 20;
export const SHORT_ID_WINDOW_MS = 60 * 60_000;

export const openShortIdLog = (
  filePath: string,
  opts: { now?: () => number; maxBatches?: number; windowMs?: number } = {},
): ShortIdLog => {
  const now = opts.now ?? Date.now;
  const max = opts.maxBatches ?? SHORT_ID_MAX_BATCHES;
  const win = opts.windowMs ?? SHORT_ID_WINDOW_MS;
  const fresh = (rows: readonly DeliveryBatch[]): DeliveryBatch[] => {
    const at = now();
    return rows.filter((b) => !!b && typeof b.at === "number" && at - b.at <= win).slice(-max);
  };
  // gc: 每次落盘前清过期批次, 文件不会无限长。
  const store = loadJsonMap<DeliveryBatch[]>(filePath, (all) => {
    const out: Record<string, DeliveryBatch[]> = {};
    for (const [uid, rows] of Object.entries(all)) {
      const keep = Array.isArray(rows) ? fresh(rows) : [];
      if (keep.length) out[uid] = keep;
    }
    return out;
  });
  const log: ShortIdLog = {
    record: (uid, batch) => store.set(uid, fresh([...(store.get(uid) ?? []), { ...batch, v: 2 }])),
    closeTurn: (uid) => {
      const rows = fresh(store.get(uid) ?? []);
      if (!rows.length || rows[rows.length - 1]!.closed) return;
      store.set(uid, fresh([...rows.filter((b) => !b.closed), { at: now(), rooms: [], closed: true }]));
    },
    turnShown: (uid) => {
      const rows = fresh(store.get(uid) ?? []);
      const lastClose = rows.map((b) => !!b.closed).lastIndexOf(true);
      return rows.slice(lastClose + 1).filter((b) => b.v === 2).flatMap((b) => b.rooms ?? []);
    },
    turnAt: (uid) => {
      const rows = fresh(store.get(uid) ?? []);
      const lastClose = rows.map((b) => !!b.closed).lastIndexOf(true);
      return rows.slice(lastClose + 1).filter((b) => b.v === 2).reduce((m, b) => Math.max(m, b.at), 0);
    },
    turnRooms: (uid) => [...new Set(log.turnShown(uid).map((r) => r.room))],
    roomsOfSeq: (uid, seq) => {
      const hits = new Set<string>();
      for (const b of fresh(store.get(uid) ?? [])) {
        for (const r of b.rooms ?? []) if ((r.seqs ?? []).includes(seq)) hits.add(r.room);
      }
      return [...hits];
    },
    batches: (uid) => fresh(store.get(uid) ?? []).filter((b) => !b.closed),
  };
  return log;
};
