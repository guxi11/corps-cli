// 用户自设的名字: 人的身份 id (飞书是一长串 open_id / `feishu:…`, 企微是 userid) → 一个人读得懂的名字。
//
// 键 = 账本里人话行的 `Who.id` (入站时 `speaker` 去掉 `user:` 前缀的那个), 表落在
// `<stateDir>/user-names.json`。纯函数在这里 (解析 / 规整 / 不可变更新 / 显示), 文件 IO 在
// daemon/user-names.ts。没设名字的人一律显示原 id —— 读侧永远 `displayUser`, 不另做 fallback。
import type { Who } from "./room.js";
import { SIGIL_SRC, isSystemAuthor } from "./brand-ids.js";

export type UserNames = Readonly<Record<string, string>>;

/** 键的规范形: 去掉 `human:` / `user:` 前缀 (账本、speaker、/api 里三种写法指同一个人)。 */
export const userKeyOf = (id: string): string => String(id ?? "").trim().replace(/^(?:human|user):/, "");

export const USER_NAME_MAX = 24;

const SIGIL_RE = new RegExp(SIGIL_SRC, "u");
/** 名字会不会被当成别人: 含 wizard 回复头的 emoji (品牌 emoji / 档位 emoji / 旧代: SIGIL_SRC)、冒号 (半 / 全角: 回复头的 `名字：`)、或就是系统作者 (`corps` / 旧名 `wezard`, 不分大小写)。
 *  人名会被 bot 放进 IM 气泡和 rolepage —— 这三类拼得出 `<品牌 emoji> corps-4：` 头或让人话行看起来像系统行。 */
const impersonates = (s: string): boolean => SIGIL_RE.test(s) || /[:\uff1a]/u.test(s) || isSystemAuthor(s.toLowerCase());

/** 人写的名字 → 规整名; 不合法 (空 / 过长 / 含换行与控制符) = ""。去引号 / 首尾空白, 剥习惯性的 `@` `#` `.` 前缀
 *  (`.name` 是成员的地址, 人名不占它), 内部空白折成一个。 */
export const normUserName = (raw: unknown): string => {
  const s = String(raw ?? "").trim().replace(/^[\s'"‘’“”`]+|[\s'"‘’“”`]+$/gu, "").replace(/^[@#.]+/, "").trim();
  return s.length > 0 && s.length <= USER_NAME_MAX && !/[\p{Cc}\n]/u.test(s) && !impersonates(s) ? s.replace(/\s+/g, " ") : "";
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

// ── 引导人设昵称: daemon 一次性私聊提示 (daemon/user-name-ask.ts 是 IO 壳, 判据都在这里) ──

/** 「问过」表的一行: asked = 提示送达过 (永久, 之后不再问); tried / reason = 上次没送到的时刻与原因 (节流用, 不算问过)。 */
export interface NameAskRow { readonly asked?: number; readonly tried?: number; readonly reason?: string }

/** 私聊不可达后同一个人再试的最短间隔: 免得他每说一句话都去打一次平台 API。 */
export const NAME_ASK_RETRY_MS = 24 * 3600_000;

/** 要不要此刻去问: 已有昵称 / 问过 / 上次没送到还没过节流窗 = 不问。纯函数。 */
export const decideNameAsk = (a: { named: boolean; row?: NameAskRow; now: number; retryMs?: number }): "ask" | "skip" =>
  a.named || a.row?.asked !== undefined ? "skip"
  : a.row?.tried !== undefined && a.now - a.row.tried < (a.retryMs ?? NAME_ASK_RETRY_MS) ? "skip"
  : "ask";

/** 人 id → 他与 bot 的私聊 room id: 企微 `user:<id>`; 带传输命名空间的 id (`feishu:ou_x` / `wecom@b:x` / `slack:U…`) → `<ns>:user:<id>`。 */
export const dmRoomOfHuman = (userid: string): string => {
  const id = userid.trim();
  const i = id.indexOf(":");
  return i > 0 ? id.slice(0, i) + ":user:" + id.slice(i + 1) : "user:" + id;
};

/** 平台给的显示名 → 能放进提示里的候选; 不合法 (空 / 过长 / 含控制符) 或含反引号 (会拆坏提示里的 `/me …` 行内码) = ""。 */
export const askCandidate = (raw: unknown): string => {
  const n = normUserName(raw);
  return n && !n.includes("`") ? n : "";
};

/** 私聊里的那句话: 带候选 (飞书显示名) 就当默认建议, 没有就问一句通用的。两种都说清怎么答、不答也行、只问一次。 */
export const renderNameAsk = (candidate = ""): string =>
  candidate
    ? `你好, 怎么称呼你? 大家在群里看到的是你的账号 id。平台上你叫「${candidate}」, 要用它就回复 \`/me ${candidate}\`; 想换个叫法就回 \`/me 你想要的名字\`。不想设就不用管, 我只问这一次, 之后随时可发 \`/me\` 改。`
    : "你好, 怎么称呼你? 大家在群里看到的是你的账号 id。回复 `/me 名字` 就行 (1-24 个字); 不想设就不用管, 我只问这一次, 之后随时可发 `/me` 改。";

/** 成员「记住用户名字」要改的那个人: who 可以是账本里的人 id、`human:` / `user:` 前缀写法, 或他已有的昵称 (唯一时); 都认不出 = undefined。 */
export const resolveUserRef = (table: UserNames, known: ReadonlyArray<string>, ref: string): string | undefined => {
  const key = userKeyOf(ref);
  if (!key) return undefined;
  if (known.includes(key)) return key;
  const byName = known.filter((id) => table[id] === key);
  return byName.length === 1 ? byName[0] : undefined;
};
