// 显示名层 (纯函数): 注册名 / 原始 id 不变 (寻址、pickName、me-room 都不动), 只在「喂给 rolepage / svr 的事实」那一处换成人读得懂的写法。
//
// ① me 分身: 注册名是 `me-<userid 规整>` (旧版 normalizeTag 截 32 位, 飞书是 `me-feishu-ou_5062c052522f336e7b3`),
//    显示成 `me-<昵称>`; 没有昵称退 `me-用户<开放 id 前 4 位>` (企微 userid 这类本就可读的 id 原样), 永不露 `ou_` / `feishu-ou`。
// ② 同一个人的几种 id 写法 (真 id `feishu:ou_x` / 旧版 me-room 的有损 normalizeTag 写法 `feishu-ou_x` / meUser 编码 `~…`):
//    昵称表只记真 id, 旧写法靠这里认回同一个人, 名字才一致、标题成员才能去重。
import { normalizeTag } from "./session-label.js";
import { meUser, unmeUser } from "./user-id.js";
import { userKeyOf, userNameOf, type UserNames } from "./user-names.js";

/** 一个人 id 的各种写法 (去掉 human:/user: 前缀后): 自身 · normalizeTag 形 · meUser 编码形 · 解码形。 */
const formsOf = (id: string): readonly string[] => {
  const k = userKeyOf(id);
  return k ? [k, unmeUser(k), normalizeTag(unmeUser(k)), meUser(unmeUser(k))] : [];
};

/** 两个 id 是不是同一个人 (含旧版有损写法: 真 id 的 normalizeTag 截断形)。 */
export const sameHuman = (a: string, b: string): boolean => {
  const fa = formsOf(a), fb = formsOf(b);
  return fa.length > 0 && fa.some((x) => fb.includes(x));
};

/** 昵称: 先精确查表, 再认旧写法; 没有 = ""。 */
export const nickOf = (table: UserNames, id: string): string =>
  userNameOf(table, id) || (Object.entries(table).find(([k]) => sameHuman(k, id))?.[1] ?? "");

const OPEN_ID = /(?:^|[:-])(?:ou|oc|om)_([0-9a-f]{4})/i;
/** 没有昵称时的可读写法: 开放 id → `用户<前 4 位>`, 其余 (企微 userid) 去掉传输前缀后原样。 */
export const humanShort = (id: string): string => {
  const real = unmeUser(userKeyOf(id));
  const hit = OPEN_ID.exec(real);
  return hit ? "用户" + hit[1] : real.replace(/^[a-z]+(?:@[^:]+)?[:-]/i, "") || "用户";
};

const ME_TARGET = /^user:([^#]+)#me$/;
/** me 分身 target 的用户 id; 不是 me → undefined。 */
export const meUserOfTarget = (target: string): string | undefined => {
  const m = ME_TARGET.exec(target);
  return m ? unmeUser(m[1]!) : undefined;
};

export interface DisplayRec { readonly target: string; readonly name: string; readonly kind?: string }

/** 显示名里的最长字符数 —— 回复头 / 提及的名字 token 上限 (session-label NAME_CHARS {1,32}), 超了头就反解不出。 */
const SHOWN_MAX = 32;
/** 昵称 / id 清成名字 token 字符 (字母数字 `_` `-`): 其余连续字符折成一个 `-`, 首尾 `-` 去掉。 */
const tokenOf = (s: string): string => s.replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
const clip = (s: string, n: number): string => Array.from(s).slice(0, n).join("");

/** target → 显示名, 只含 me 分身: `me-<昵称>`, 一律是合法的名字 token (回复头 / 提及能反解), 总长 ≤ 32。
 *  昵称清成 token 字符, 清完为空退 `用户<id 前 4 位>` (企微 userid 同样先清); 两个人同名时后者加 `-<id 前 4 位>`;
 *  也不与非 me 成员的注册名撞 (撞了同样加后缀)。 */
export const meDisplayMap = (recs: readonly DisplayRec[], table: UserNames): ReadonlyMap<string, string> => {
  const isMe = (r: DisplayRec): boolean => r.kind === "me" || ME_TARGET.test(r.target);
  const taken = new Set(recs.filter((r) => !isMe(r)).map((r) => r.name.toLowerCase()));
  // 同一个人可能有两条 me 记录 (现行无损编码 `~…` + 旧版有损写法), 昵称相同: 现行的先占干净名, 只给旧的加后缀 (头里不多余带 id);
  // 稳定排序, 其余顺序不变 (真撞名仍是后来者加后缀)。
  const current = (r: DisplayRec): number => (/^user:~/.test(r.target) ? 0 : 1);
  return new Map([...recs].sort((a, b) => current(a) - current(b)).flatMap((r) => {
    const user = isMe(r) ? meUserOfTarget(r.target) : undefined;
    if (!user) return [];
    const who = tokenOf(nickOf(table, user)) || tokenOf(humanShort(user)) || "用户";
    const base = clip("me-" + who, SHOWN_MAX);
    const id4 = tokenOf(humanShort(user).replace(/^用户/, "")).slice(0, 4);
    const name = taken.has(base.toLowerCase()) ? `${clip(base, SHOWN_MAX - 1 - id4.length)}-${id4}` : base;
    taken.add(name.toLowerCase());
    return [[r.target, name] as const];
  }));
};

/** 换名后的记录 (其余字段不动)。 */
export const withDisplayNames = <R extends DisplayRec>(recs: readonly R[], table: UserNames): R[] => {
  const dm = meDisplayMap(recs, table);
  return recs.map((r) => (dm.has(r.target) ? { ...r, name: dm.get(r.target)! } : r));
};

/** humanNames 的旧写法别名: 昵称表只记真 id, 这里补出它的 normalizeTag / meUser 形, 键形同 `human:<id>`。 */
export const humanAliasNames = (table: UserNames): Record<string, string> =>
  Object.fromEntries(Object.entries(table).flatMap(([id, n]) =>
    [...new Set(formsOf(id))].filter((f) => f !== id).map((f) => ["human:" + f, n] as const)));

/** 文本里的注册名换成显示名 (长的先换, 免得带 -2 后缀的被前缀截胡); 别名表空 = 原样。 */
export const scrubNames = (aliases: Readonly<Record<string, string>> | undefined) => {
  const pairs = Object.entries(aliases ?? {}).sort((a, b) => b[0].length - a[0].length);
  return (text: string): string => (pairs.length && text ? pairs.reduce((t, [real, shown]) => t.split(real).join(shown), text) : text);
};
