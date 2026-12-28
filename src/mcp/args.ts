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
