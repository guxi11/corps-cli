// 一个 target 用过的会话 sid 轨迹 (peek_peer 读旧会话的来源) + `session` 参数的解析。纯函数, 无 IO。
//
// 为什么要单记: 绑定表 (mirror-store) 只留**当前**那一个 sid, /new / /clear / 换会话 / 结束都会把旧的覆盖或删掉;
// 转录文件还在盘上 (<projectsDir>/<cwd 编码>/<sid>.jsonl), 却没有任何地方说「哪个 sid 是谁的」。turn store 能反查但只留 24h。
// 轨迹随绑定写入点增量记, 并且**不随绑定删除而删** —— 结束 / forget 之后旧会话仍认得出是谁的。

export interface SidTrail {
  /** 旧 → 新; 最后一个是最近一次见到的 (活着的绑定上就是当前会话)。 */
  sids: string[];
  at: number;
  /** 记这条轨迹时 target 对应成员的 uid。target 键 (`chat:x#slot`) forget 后可能被新成员复用; uid 对不上 = 旧成员的会话, 不算新成员的。
   *  升级前的轨迹没有它 (不过滤)。 */
  uid?: string;
}
export type TrailMap = Record<string, SidTrail>;

/** 每个 target 最多留多少个 sid; 超出丢最旧的。 */
export const TRAIL_SIDS_MAX = 30;
/** 轨迹表最多留多少个 target (按最近见到的); 超出丢最久没动的。 */
export const TRAIL_TARGETS_MAX = 1000;

/** 记一次「这个 target 现在是 sid」: 与最后一个相同 = 不变; 曾经用过 (resume 回去) = 挪到末尾; 否则追加。
 *  `uid` = 此刻占着这个 target 键的成员: 与轨迹里记的不同 = 键被新成员复用, 旧成员的 sid 丢掉从头记; 轨迹没记过 uid 就认下它。 */
export const noteSid = (t: SidTrail | undefined, sid: string, now: number, uid?: string): SidTrail => {
  const reused = !!(uid && t?.uid && uid !== t.uid);
  const base: SidTrail | undefined = reused ? { sids: [], at: now, uid } : t;
  if (!sid) return base ?? { sids: [], at: now, ...(uid ? { uid } : {}) };
  const prev = base?.sids ?? [];
  const tagged = uid && !base?.uid ? { uid } : {};
  if (prev.at(-1) === sid && !Object.keys(tagged).length && !reused) return t!;
  return { sids: [...prev.filter((x) => x !== sid), sid].slice(-TRAIL_SIDS_MAX), at: now, ...(base?.uid ? { uid: base.uid } : {}), ...tagged };
};

/** 超出 TRAIL_TARGETS_MAX 时丢最久没动的 target。 */
export const trimTrails = (m: TrailMap): TrailMap => {
  const keys = Object.keys(m);
  if (keys.length <= TRAIL_TARGETS_MAX) return m;
  const keep = new Set(keys.sort((a, b) => m[b]!.at - m[a]!.at).slice(0, TRAIL_TARGETS_MAX));
  return Object.fromEntries(Object.entries(m).filter(([k]) => keep.has(k)));
};

/** peek_peer `session` 参数的三种意思。 */
export type SessionRef =
  | { kind: "list" }
  /** 往前数第 n 个: 0 = 最近 / 当前, 1 = 上一个 …… */
  | { kind: "age"; n: number }
  /** sid 或其前缀 (≥ 6 位十六进制 / 连字符)。 */
  | { kind: "sid"; sid: string }
  | { kind: "bad"; reason: string };

export const SESSION_REF_HELP = "`list` (列出它用过的会话) · `prev` / 数字 (往前数: 1 = 上一个, 2 = 上上个, 0 = 最近一个) · 或 sid (前缀 ≥ 6 位)";

export const parseSessionRef = (raw: string): SessionRef => {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return { kind: "bad", reason: "session 是空的 —— 写 " + SESSION_REF_HELP };
  if (s === "list" || s === "ls") return { kind: "list" };
  if (s === "prev" || s === "previous") return { kind: "age", n: 1 };
  if (s === "last" || s === "current" || s === "cur") return { kind: "age", n: 0 };
  const num = /^(\d{1,3})$/.exec(s);
  if (num) return { kind: "age", n: Number(num[1]) };
  if (/^[0-9a-f-]{6,}$/.test(s)) return { kind: "sid", sid: s };
  return { kind: "bad", reason: "认不出 session '" + raw + "' —— 写 " + SESSION_REF_HELP };
};

/** 往前数第 n 个 (0 = 最新); 数过头 = undefined。 */
export const sidByAge = (sids: readonly string[], n: number): string | undefined => sids[sids.length - 1 - n];

/** sid 前缀在候选里唯一命中才算; 多个 = ambiguous, 没有 = none。 */
export const matchSidPrefix = (cands: readonly string[], prefix: string): { sid: string } | { error: "none" | "ambiguous" } => {
  const hit = [...new Set(cands.filter((c) => c.toLowerCase().startsWith(prefix)))];
  return hit.length === 1 ? { sid: hit[0]! } : { error: hit.length ? "ambiguous" : "none" };
};
