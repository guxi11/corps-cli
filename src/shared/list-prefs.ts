// 对话列表的 per-viewer 偏好 (手工「已完成」与 pin 置顶) 的纯判定 —— 无 IO。
// 落盘在 daemon <stateDir>/web/list-prefs.json (见 web-chat.ts), 跨浏览器 / 换设备保留。
// 形状: { viewers: { "human:<id>" | "role:<target>": { done: { roomId: {at,seq} }, pin: { roomId: {at} } } } }
// done 的 {at,seq} 是标记完成那一刻的 last 基线; 语义: 新消息不自动取消已完成, 只由人手动再点取消。
// pin 的 at = 置顶时刻 (排序同桶内用)。

export interface DonePref { at: number; seq: number }
export interface PinPref { at: number }
export interface ViewerPrefs { done: Record<string, DonePref>; pin: Record<string, PinPref> }
export interface ListPrefsFile { viewers: Record<string, ViewerPrefs> }

export const emptyViewerPrefs = (): ViewerPrefs => ({ done: {}, pin: {} });
export const MAX_PREF_ROOMS = 1000;
const MAX_KEY_LEN = 512;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const finiteNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** 房间 id 合法性 (非空、限长、无控制字符)。 */
export const validPrefRoom = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_KEY_LEN && !/[\u0000-\u001f]/.test(v);

/** 登录人的 key: human:<id>。 */
export const humanViewerKey = (human: string): string => "human:" + human;

/** 未登录 role 视角的 key: 只认 role:<target>, 绝不接受 human:*. */
export const roleViewerKey = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  if (!raw.startsWith("role:")) return undefined;
  const target = raw.slice(5);
  if (!target || target.length > 200 || /[\s\u0000-\u001f]/.test(target)) return undefined;
  return "role:" + target;
};

const normDone = (v: unknown): DonePref | undefined => {
  if (!isObj(v)) return undefined;
  const at = v.at, seq = v.seq;
  if (!finiteNonNeg(at) || !finiteNonNeg(seq) || !Number.isInteger(seq)) return undefined;
  return { at, seq };
};
const normPin = (v: unknown): PinPref | undefined => {
  if (!isObj(v)) return undefined;
  const at = v.at;
  return finiteNonNeg(at) ? { at } : undefined;
};

/** 把任意 JSON 形状收敛成合法 ViewerPrefs (丢坏项 / 超限截断)。 */
export const sanitizeViewerPrefs = (raw: unknown): ViewerPrefs => {
  const out = emptyViewerPrefs();
  if (!isObj(raw)) return out;
  if (isObj(raw.done)) {
    for (const [room, v] of Object.entries(raw.done)) {
      const d = normDone(v);
      if (validPrefRoom(room) && d) out.done[room] = d;
      if (Object.keys(out.done).length >= MAX_PREF_ROOMS) break;
    }
  }
  if (isObj(raw.pin)) {
    for (const [room, v] of Object.entries(raw.pin)) {
      const p = normPin(v);
      if (validPrefRoom(room) && p) out.pin[room] = p;
      if (Object.keys(out.pin).length >= MAX_PREF_ROOMS) break;
    }
  }
  return out;
};

export const sanitizePrefsFile = (raw: unknown): ListPrefsFile => {
  const viewers: Record<string, ViewerPrefs> = {};
  if (isObj(raw) && isObj(raw.viewers)) {
    for (const [k, v] of Object.entries(raw.viewers)) {
      if (!(k.startsWith("human:") || k.startsWith("role:"))) continue;
      const p = sanitizeViewerPrefs(v);
      if (Object.keys(p.done).length || Object.keys(p.pin).length) viewers[k] = p;
    }
  }
  return { viewers };
};

const sameDone = (a: DonePref | undefined, b: DonePref | undefined): boolean => !!a && !!b && a.at === b.at && a.seq === b.seq;
const samePin = (a: PinPref | undefined, b: PinPref | undefined): boolean => !!a && !!b && a.at === b.at;

/** 合并 (高水位): done 取 seq 更大者 (同 seq 取 at 更大); pin 取更早的置顶时刻 (同刻任意)。返回新对象。 */
export const mergePrefs = (base: ViewerPrefs, incoming: ViewerPrefs): ViewerPrefs => {
  const out: ViewerPrefs = { done: { ...base.done }, pin: { ...base.pin } };
  for (const [room, d] of Object.entries(incoming.done)) {
    const cur = out.done[room];
    if (!cur || d.seq > cur.seq || (d.seq === cur.seq && d.at > cur.at)) out.done[room] = d;
  }
  for (const [room, p] of Object.entries(incoming.pin)) {
    const cur = out.pin[room];
    if (!cur || p.at < cur.at) out.pin[room] = p;
  }
  // 上限保护: 丢最旧的 (done 按 seq, pin 按 at 最旧即 at 最小? pin 保留较早的置顶; 超出时简单保留前 MAX 个)
  trimMap(out.done, MAX_PREF_ROOMS);
  trimMap(out.pin, MAX_PREF_ROOMS);
  return out;
};

const trimMap = <T>(m: Record<string, T>, max: number): void => {
  const ks = Object.keys(m);
  if (ks.length <= max) return;
  ks.sort((a, b) => JSON.stringify(m[a]).localeCompare(JSON.stringify(m[b]))).slice(0, ks.length - max).forEach((k) => { delete m[k]; });
};

export type PrefOpResult =
  | { ok: true; prefs: ViewerPrefs; changed: boolean }
  | { ok: false; status: number; reason: string };

/** 单条变更: op = done / pin / merge; value 为 null = 取消 (仅 done/pin)。 */
export const applyPrefOp = (base: ViewerPrefs, body: Record<string, unknown>): PrefOpResult => {
  const op = body.op;
  if (op === "merge") {
    if (!isObj(body.prefs)) return { ok: false, status: 400, reason: "需要 prefs" };
    const incoming = sanitizeViewerPrefs(body.prefs);
    const merged = mergePrefs(base, incoming);
    const changed = Object.keys(merged.done).length !== Object.keys(base.done).length
      || Object.keys(merged.pin).length !== Object.keys(base.pin).length
      || Object.keys(merged.done).some((r) => !sameDone(merged.done[r], base.done[r]))
      || Object.keys(merged.pin).some((r) => !samePin(merged.pin[r], base.pin[r]));
    return { ok: true, prefs: merged, changed };
  }
  if (op !== "done" && op !== "pin") return { ok: false, status: 400, reason: "op 只能是 done / pin / merge" };
  const room = body.room;
  if (!validPrefRoom(room)) return { ok: false, status: 400, reason: "需要合法 room" };
  const next: ViewerPrefs = { done: { ...base.done }, pin: { ...base.pin } };
  if (body.value === null) {
    const had = room in next[op];
    delete next[op][room];
    return { ok: true, prefs: next, changed: had };
  }
  if (op === "done") {
    const d = normDone(body.value);
    if (!d) return { ok: false, status: 400, reason: "done value 需要 {at, seq}" };
    if (!(room in next.done) && Object.keys(next.done).length >= MAX_PREF_ROOMS) return { ok: false, status: 400, reason: "done 标记已达上限" };
    const changed = !sameDone(next.done[room], d);
    next.done[room] = d;
    return { ok: true, prefs: next, changed };
  }
  const p = normPin(body.value);
  if (!p) return { ok: false, status: 400, reason: "pin value 需要 {at}" };
  if (!(room in next.pin) && Object.keys(next.pin).length >= MAX_PREF_ROOMS) return { ok: false, status: 400, reason: "pin 标记已达上限" };
  const changed = !samePin(next.pin[room], p);
  next.pin[room] = p;
  return { ok: true, prefs: next, changed };
};
