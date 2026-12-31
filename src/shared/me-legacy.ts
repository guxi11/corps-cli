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
