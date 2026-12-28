// 用户自设的名字: 人的身份 id (飞书是一长串 open_id / `feishu:…`, 企微是 userid) → 一个人读得懂的名字。
//
// 键 = 账本里人话行的 `Who.id` (入站时 `speaker` 去掉 `user:` 前缀的那个), 表落在
// `<stateDir>/user-names.json`。纯函数在这里 (解析 / 规整 / 不可变更新 / 显示), 文件 IO 在
// daemon/user-names.ts。没设名字的人一律显示原 id —— 读侧永远 `displayUser`, 不另做 fallback。
import type { Who } from "./room.js";

export type UserNames = Readonly<Record<string, string>>;

/** 键的规范形: 去掉 `human:` / `user:` 前缀 (账本、speaker、/api 里三种写法指同一个人)。 */
export const userKeyOf = (id: string): string => String(id ?? "").trim().replace(/^(?:human|user):/, "");

export const USER_NAME_MAX = 24;

/** 人写的名字 → 规整名; 不合法 (空 / 过长 / 含换行与控制符) = ""。去引号 / 首尾空白, 剥习惯性的 `@` `#` `.` 前缀
 *  (`.name` 是成员的地址, 人名不占它), 内部空白折成一个。 */
export const normUserName = (raw: unknown): string => {
  const s = String(raw ?? "").trim().replace(/^[\s'"‘’“”`]+|[\s'"‘’“”`]+$/gu, "").replace(/^[@#.]+/, "").trim();
  return s.length > 0 && s.length <= USER_NAME_MAX && !/[\p{Cc}\n]/u.test(s) ? s.replace(/\s+/g, " ") : "";
};

/** 不可变更新: name 为空 = 删除这个人的名字。 */
export const withUserName = (table: UserNames, id: string, name: string): UserNames => {
  const key = userKeyOf(id);
  const { [key]: _old, ...rest } = table;
  return !key ? table : name ? { ...rest, [key]: name } : rest;
};

export const userNameOf = (table: UserNames, id: string): string => table[userKeyOf(id)] ?? "";

/** 显示用: 有名字用名字, 没有就原 id。 */
export const displayUser = (table: UserNames, id: string): string => userNameOf(table, id) || id;

/** 一个 Who 的显示名里「人」那一支; 非人返回 undefined 让调用方走自己的分支。 */
export const humanDisplay = (table: UserNames, w: Who): string | undefined =>
  w.kind === "human" ? displayUser(table, w.id) : undefined;

/** 世界事实里 `humanNames` 的键形 (`human:<id>`): 表整张翻成 rolepage 读的形状。 */
export const humanNamesOf = (table: UserNames): Record<string, string> =>
  Object.fromEntries(Object.entries(table).map(([id, n]) => ["human:" + id, n] as const));

/** `/me` 看 · `/me clear` 清 · `/me <名字>` 设。名字不合法 = `invalid` (带原文, 让回话能指出来)。 */
export type MeCommand = { op: "show" } | { op: "clear" } | { op: "set"; name: string } | { op: "invalid"; raw: string };
export const parseMeCommand = (text: string): MeCommand | undefined => {
  const m = /^\/me(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!m) return undefined;
  const arg = (m[1] ?? "").trim();
  if (!arg) return { op: "show" };
  if (/^(?:clear|清除|清空)$/iu.test(arg)) return { op: "clear" };
  const name = normUserName(arg);
  return name ? { op: "set", name } : { op: "invalid", raw: arg };
};

/** 引导账本里「最近一个说话的人」: 引导 (onboard_bind 的 userName) 给的名字记在他名下。没有人话行 = undefined。 */
export const lastHumanOf = (rooms: ReadonlyArray<{ msgs: ReadonlyArray<{ author: Who; at?: number; seq: number }> }>): string | undefined =>
  rooms
    .flatMap((s) => s.msgs.filter((m) => m.author.kind === "human"))
    .reduce<{ id: string; at: number } | undefined>((best, m) => (!best || (m.at ?? m.seq) >= best.at ? { id: m.author.id, at: m.at ?? m.seq } : best), undefined)?.id;
