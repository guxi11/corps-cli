import { clipLine } from "../shared/std.js";
// MCP 工具入参的纯整形 (无 IO, 可单测): 模型把参数写成什么样都是「写错一点点」, 能无歧义收下的就收下,
// 但**收下时说一声** (回包 `note`), 免得「写错也能过」变成两种写法都流行 (2026-12-27 分析 §2)。

/** 一个名字 / 消息 id 列表参数: 数组 / 单个字符串 / JSON 字符串形式的数组 (`'["a","b"]'`) 都收, 一律归成 string[]。
 *  `'[…]'` 解析失败或不是纯字符串数组 → 当成一个普通字符串原样交给 daemon (它会给出针对性的报错)。
 *  `unpacked` = 有 JSON 字符串被拆成了数组 (回包 note 用)。 */
export const listArg = (raw: string | readonly string[] | undefined): { list: string[]; unpacked: boolean } | undefined => {
  if (raw === undefined) return undefined;
  const one = (s: string): { parts: string[]; unpacked: boolean } => {
    const t = s.trim();
    if (!(t.startsWith("[") && t.endsWith("]"))) return { parts: [s], unpacked: false };
    try {
      const v: unknown = JSON.parse(t);
      return Array.isArray(v) && v.every((x): x is string => typeof x === "string") ? { parts: v, unpacked: true } : { parts: [s], unpacked: false };
    } catch { return { parts: [s], unpacked: false }; }
  };
  const each = (typeof raw === "string" ? [raw] : [...raw]).map(one);
  return { list: each.flatMap((e) => e.parts), unpacked: each.some((e) => e.unpacked) };
};

export type AskText = { ok: true; text: string; note?: string } | { ok: false; error: string };

/** chat_ask 的正文: `text` 是正名, `task` 是别的派活工具 (delegate / spawn_wizard / clone_wizard) 的叫法, 当别名收。
 *  两个都给 → 拒 (哪个算数说不清); 都不给 → 拒; 只给 `task` → 收下并带一句 note, 别名不进宪章。 */
export const askText = (a: { text?: string | undefined; task?: string | undefined }): AskText => {
  const hasText = a.text !== undefined;
  const hasTask = a.task !== undefined;
  if (hasText && hasTask) return { ok: false, error: "chat_ask 的正文参数叫 `text`, 同时给了 `text` 和 `task` —— 只留 `text`。" };
  if (hasText) return { ok: true, text: a.text! };
  if (hasTask) return { ok: true, text: a.task!, note: "chat_ask 的正文参数名是 `text` (task 是 delegate / spawn_wizard / clone_wizard 的叫法); 这次已按 task 收下, 下次请写 text。" };
  return { ok: false, error: "chat_ask 缺正文: 参数名是 `text` (task 是 delegate / spawn_wizard / clone_wizard 的叫法)。" };
};

/** 给一个 JSON 回包 (已 present 过的对象) 补一句 note; 回包不是对象就原样。 */
export const withNote = (shown: unknown, note: string | undefined): unknown =>
  note && shown !== null && typeof shown === "object" && !Array.isArray(shown) ? { ...(shown as Record<string, unknown>), note } : shown;

/** spawn 第一件活的正文: `text` 是正名, `task` 是旧名 (spawn_wizard / clone_wizard / delegate 时代), 静默收。
 *  两个都给且不同 → 拒 (哪个算数说不清); 都不给 = 就位待命。 */
export const spawnText = (a: { text?: string | undefined; task?: string | undefined }): { ok: true; text?: string } | { ok: false; error: string } =>
  a.text !== undefined && a.task !== undefined && a.text !== a.task
    ? { ok: false, error: "spawn 的正文参数叫 `text`, 同时给了不同的 `text` 和 `task` —— 只留 `text`。" }
    : { ok: true, ...(a.text ?? a.task) !== undefined ? { text: (a.text ?? a.task)! } : {} };

/** 旧 `delegate` 调用 (已退役, 只留别名给缓存了旧工具表的 pane) 翻成现行两个动词之一:
 *  带 `to` = 问已有的人 → chat_ask (`/room/ask`, kind task); 其余 = 生一个人 → spawn (`/wizard/clone`, 白板)。
 *  自动选人随 delegate 删掉: 不带 `to` 一律白板生。taskFile 模板与 dryRun 零使用, 不再支持。 */
export type DelegateArgs = {
  task?: string; taskFile?: string; params?: Record<string, string>; for?: string; name?: string; description?: string;
  tier?: string; to?: string; spawn?: boolean; force?: boolean; lead?: boolean; planId?: string; room?: string; dryRun?: boolean;
};
export type DelegateRoute = { ok: true; tool: "chat_ask" | "spawn"; path: "/room/ask" | "/wizard/clone"; body: Record<string, unknown> } | { ok: false; error: string };

export const delegateRoute = (a: DelegateArgs): DelegateRoute => {
  if (a.taskFile !== undefined || a.params !== undefined)
    return { ok: false, error: "delegate 已退役, taskFile 模板随之不再支持: 把正文写进 `text`, 给已有成员用 chat_ask, 要新成员用 spawn。" };
  if (a.dryRun) return { ok: false, error: "delegate 已退役, 没有 daemon 选人可预览了: 给已有成员用 chat_ask({to, text}), 要新成员用 spawn({description, text, tier})。" };
  const task = (a.task ?? "").trim();
  if (!task) return { ok: false, error: "delegate 缺正文 `task` (delegate 已退役: 改用 chat_ask / spawn, 正文都叫 text)。" };
  const shared = { ...(a.for ? { for: a.for } : {}), ...(a.planId ? { planId: a.planId } : {}), ...(a.room ? { room: a.room } : {}) };
  const to = (a.to ?? "").trim();
  if (to) return { ok: true, tool: "chat_ask", path: "/room/ask", body: { to: [to], text: task, kind: "task", ...shared } };
  const description = (a.description ?? "").trim() || clipLine(task, 60);
  return { ok: true, tool: "spawn", path: "/wizard/clone", body: {
    inherit: false, description, task, tier: a.tier || (a.lead ? "hard" : "standard"),
    ...((a.name ?? "").trim() ? { name: a.name!.trim() } : {}), ...(a.lead ? { lead: true } : {}), ...shared,
  } };
};
