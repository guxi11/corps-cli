// 会话 sid 轨迹的落盘: 包住 mirror-store, 每次绑定写入顺手记「这个 target 现在是哪个 sid」(shared/sid-trail.ts)。
// 绑定表只留当前 sid, 旧会话的转录还在盘上却没人说它是谁的 —— peek_peer 的 `session` 读旧会话靠这张表认归属。
// 删绑定 (drop) 不删轨迹: 会话结束 / 成员 forget 之后旧会话仍认得出。
// 与绑定表不同, 轨迹丢了**补不回来** (旧 sid 没处可查), 所以落盘走 tmp + rename (崩溃只会留下旧的或新的整份);
// 写失败仍只丢轨迹、不挡绑定, 记一条 warn。
import { loadJsonMap, type JsonMap } from "../shared/json-map-store.js";
import { noteSid, trimTrails, type SidTrail } from "../shared/sid-trail.js";
import type { MirrorAttachment, MirrorStore } from "./mirror-store.js";

export interface SidTrailApi {
  /** 这个 target 用过的 sid, 旧 → 新; 活绑定的当前 sid (哪怕轨迹还没记到) 一定在末尾。 */
  sidsOf: (target: string) => string[];
  /** 轨迹里有记录的全部 target。 */
  targets: () => string[];
  /** 全部已知 sid → 它所属的 target (同一个 sid 出现在多个 target 时取最近见到的)。 */
  ownerOfSid: () => Map<string, string>;
}

export interface SidTrailOpts {
  now?: () => number;
  /** 此刻占着这个 target 键的成员 uid (没有 / 不认识 = undefined)。键被新成员复用时靠它丢掉旧成员的会话。 */
  uidOf?: (target: string) => string | undefined;
  warn?: (msg: string) => void;
}

export const withSidTrail = (inner: MirrorStore, trailFile: string, opts: SidTrailOpts = {}): MirrorStore & SidTrailApi => {
  const now = opts.now ?? Date.now;
  const uidOf = (t: string): string | undefined => { try { return opts.uidOf?.(t); } catch { return undefined; } };
  const warn = opts.warn ?? ((m: string) => console.warn("[sid-trail] " + m));
  const trail: JsonMap<SidTrail> = loadJsonMap<SidTrail>(trailFile, trimTrails, {
    atomic: true,
    onWriteError: (e) => warn("轨迹写盘失败 (旧会话归属可能丢): " + String(e)),
  });
  const note = (target: string, rec: MirrorAttachment | undefined): void => {
    if (!rec?.sessionId) return;
    const was = trail.get(target);
    const next = noteSid(was, rec.sessionId, now(), uidOf(target));
    if (next !== was) trail.set(target, next);
  };
  // 升级后第一次启动: 把眼下的绑定记进来, 轨迹从「当前」起算。
  for (const [target, rec] of Object.entries(inner.all())) note(target, rec);
  /** 读侧也按 uid 过滤: 键被复用后, 还没来得及写盘的读也不把旧成员的会话算给新成员。 */
  const sidsOf = (target: string): string[] => noteSid(trail.get(target), inner.get(target)?.sessionId ?? "", 0, uidOf(target)).sids;
  return {
    ...inner,
    set: (k, v) => { note(k, v); return inner.set(k, v); },
    merge: (rows) => { for (const [k, v] of Object.entries(rows)) note(k, v); inner.merge(rows); },
    sidsOf,
    targets: () => Object.keys({ ...trail.all(), ...inner.all() }),
    ownerOfSid: () => new Map(
      Object.entries(trail.all()).sort(([, a], [, b]) => a.at - b.at).flatMap(([t, tr]) => sidsOf(t).filter((s) => tr.sids.includes(s)).map((s) => [s, t] as const)),
    ),
  };
};
