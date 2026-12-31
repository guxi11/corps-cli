// 旧版有损编码遗留的 me (纯函数, 无 IO)。
// 旧版把用户 id 过 normalizeTag (截 32 位) 写进 target / me-room id (`user:feishu-ou_5062…#me` / `me:feishu-ou_5062…`);
// 现行是 meUser 的无损编码 (`user:~<base64url>#me` / `me:~…`)。ensureMeWizard 只认现行写法, 所以同一个人
// 留下了两个 me 会话 + 两个 me-room, 顶层出现两项。这里只判「哪些旧的有现役兄弟」, 不碰任何存储。
import { normalizeTag } from "./session-label.js";
import { unmeUser } from "./user-id.js";

const LEGACY_TARGET = /^user:([^~#][^#]*)#me$/;
const CURRENT_TARGET = /^user:(~[^#]+)#me$/;
const LEGACY_ROOM = /^me:([^~].*)$/;
const CURRENT_ROOM = /^me:(~.+)$/;

/** 现行编码 → 旧版有损写法 (真实 id 过 normalizeTag): 旧写法与它相等才算同一个人。 */
const lossyOf = (enc: string): string => normalizeTag(unmeUser(enc));

const lossySet = (encoded: readonly (string | undefined)[]): ReadonlySet<string> =>
  new Set(encoded.flatMap((e) => (e ? [lossyOf(e)] : [])));

/** 在 targets 里挑出「旧写法且同一批里有现役兄弟」的 me target; 没有兄弟的旧 me 仍是那人唯一的 me, 不挑。 */
export const legacyMeTargets = (targets: readonly string[]): string[] => {
  const current = lossySet(targets.map((t) => CURRENT_TARGET.exec(t)?.[1]));
  return targets.filter((t) => { const k = LEGACY_TARGET.exec(t)?.[1]; return !!k && current.has(k); });
};

/** 在 room id 里挑出「旧写法且有现役兄弟 me-room」的: 列表层折叠用 (账本不动, 直接点名仍可读)。 */
export const legacyMeRooms = (ids: readonly string[]): Set<string> => {
  const current = lossySet(ids.map((id) => CURRENT_ROOM.exec(id)?.[1]));
  return new Set(ids.filter((id) => { const k = LEGACY_ROOM.exec(id)?.[1]; return !!k && current.has(k); }));
};

/** target 是旧写法且同一批里有现役兄弟 → 换成现役 target; 其余原样返回。纯函数: 定时任务 / 点名 / 投递在最后一步过它,
 *  任何路径拿着旧编码 key 也只会落到同一个 .me (全局唯一不变量的读侧兜底; 写侧是 daemon/me-legacy.ts 的退役)。 */
export const canonMeTarget = (targets: readonly string[], target: string): string => {
  const k = LEGACY_TARGET.exec(target)?.[1];
  if (!k) return target;
  return targets.find((t) => { const e = CURRENT_TARGET.exec(t)?.[1]; return !!e && lossyOf(e) === k; }) ?? target;
};

const userKeyOf = (target: string): string | undefined => {
  const legacy = LEGACY_TARGET.exec(target)?.[1];
  if (legacy) return legacy;
  const cur = CURRENT_TARGET.exec(target)?.[1];
  return cur ? lossyOf(cur) : undefined;
};

/** 这个 target 是不是一个 me (现行或旧编码): 只有它们参与 extraMeTargets 的分组, 别的不必算新旧戳。 */
export const isMeTarget = (target: string): boolean => userKeyOf(target) !== undefined;

export interface MeCandidate { target: string; /** 新旧戳: max(创建时刻, 最近一次 transcript 写入) ms。 */ stamp: number }

/** 同一个人的 me 只留一个, 返回该退役的 target (纯函数)。判据 (人 z 2026-12-31: 保留最新的):
 *  ① 现行编码 (`user:~…#me`) 的那个优先 —— me-room / meUserOfTarget / ensureMeWizard 只认得它, 旧编码是有损截断的 id,
 *    留下它就还得再造一个现行的; 现行的同时也几乎总是最新的 (旧编码是老版本写的);
 *  ② 没有现行的 (只剩旧编码若干个) → 留 stamp 最大 (创建 / 最近活动更晚) 的, 平手按 target 字典序小者;
 *  ③ 不同人的 me 互不相干 (按用户分组); 不是 me target 的原样忽略。 */
export const extraMeTargets = (cands: readonly MeCandidate[]): string[] => {
  const groups = cands.reduce<Map<string, MeCandidate[]>>((m, c) => {
    const k = userKeyOf(c.target);
    return k ? m.set(k, [...(m.get(k) ?? []), c]) : m;
  }, new Map());
  return [...groups.values()].flatMap((g) => {
    const cur = g.filter((c) => CURRENT_TARGET.test(c.target));
    const pool = cur.length ? cur : g;
    const keep = [...pool].sort((a, b) => b.stamp - a.stamp || (a.target < b.target ? -1 : 1))[0]!;
    return g.filter((c) => c.target !== keep.target).map((c) => c.target);
  });
};
