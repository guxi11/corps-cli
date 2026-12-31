// 识别「回复被 safety classifier 拦下」(纯函数, 无 IO)。
// Claude Code 在模型输出被分类器截断后, 往 transcript 追一行 user 记录 (isMeta, refusalRetry: true,
// 正文 `Your response above was stopped by a safety classifier …`) 并自动再发一次请求。同一段上下文
// 往往每次都被拦: 会话看着「忙」(重发的请求挂着), 却永远写不出一句回复。daemon 以前只看 pane 脚注判忙,
// 于是 Esc → 重投 → 再被拦 → 再 Esc 地循环, 提问者什么提示也没有 (2026-12-31 .me 事故)。
export const REFUSAL_NOTE_PREFIX = "Your response above was stopped by a safety classifier";

interface RowLike { type?: unknown; isSidechain?: unknown; refusalRetry?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown } }

const textOf = (content: unknown): string =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.map((b) => (b && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("") : "";

/** 这一行是不是分类器拦截的旁注: 认 `refusalRetry` 标记, 也认正文前缀 (标记字段将来改名时仍能认)。 */
export const isRefusalNote = (row: RowLike): boolean =>
  row.refusalRetry === true || textOf(row.message?.content).trimStart().startsWith(REFUSAL_NOTE_PREFIX);

/** transcript 尾巴 (原文) 里「最后一条真消息」若是拦截旁注, 返回它的时刻 (ms, 认不出时间戳给 1);
 *  最后一条消息不是旁注 = 0 (后面有 assistant 回复 / 新的人话, 拦截已翻篇); 窗口里没有任何消息行 = undefined (再翻远点读)。
 *  无 message 的行 (system / api-request / attachment …) 与 sidechain 不算消息。 */
export const refusalAtTail = (raw: string): number | undefined => {
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let row: RowLike;
    try { row = JSON.parse(line) as RowLike; } catch { continue; }
    if (row.isSidechain === true || !row.message || (row.message.role !== "user" && row.message.role !== "assistant")) continue;
    if (!isRefusalNote(row)) return 0;
    const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    return Number.isFinite(at) ? at : 1;
  }
  return undefined;
};
