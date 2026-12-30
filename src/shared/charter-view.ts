// 宪章视图 —— 一个 wizard 出生时 corps 压进它系统提示的那份身份, 按小节拆开、标上体量,
// 再配一个实测的开局底座, 让人看得出「这个 wizard 一睁眼就背着多少, 其中多少是 corps 给的」。
// 纯函数: 输入是 detail store 的记录, daemon 与独立 svr 共用。
import type { CharterRecord, DetailRecord, TurnDetailRecord } from "./detail-store.js";

/** 粗估 token: CJK 约一字一 token, 其余约 3.6 字符一 token。只为看比例, 不冒充计费口径。 */
export const estTokens = (s: string): number => {
  const cjk = (s.match(/[　-鿿＀-￯]/g) ?? []).length;
  return Math.round(cjk * 1.1 + (s.length - cjk) / 3.6);
};

export interface CharterSection { title: string; tokens: number; body: string }

/** 按 `## ` 切节; 第一节是 `# ` 总起那段。 */
export const sectionsOf = (text: string): CharterSection[] =>
  text.split(/^(?=## )/m).filter((x) => x.trim()).map((chunk) => {
    const [head = "", ...rest] = chunk.split("\n");
    return { title: head.replace(/^#+\s*/, "").replace(/`/g, "").trim(), tokens: estTokens(chunk), body: rest.join("\n").trim() };
  });

const isCharter = (r: DetailRecord): r is CharterRecord => r.kind === "charter";
const isTurnRec = (r: DetailRecord): r is TurnDetailRecord => r.kind === "turn";

export const charterOf = (records: readonly DetailRecord[], role: string, sessionId?: string): CharterRecord | undefined => {
  const all = records.filter(isCharter).filter((r) => r.target === role);
  if (!all.length) return undefined;
  if (sessionId !== undefined) {
    const exact = all.filter((r) => r.sessionId === sessionId).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (exact) return exact;
    const legacy = all.filter((r) => !r.sessionId);
    return legacy.length === 1 ? legacy[0] : undefined;
  }
  return all.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
};

/** 按会话归档的宪章: sessionId → 最新一份。没有 sessionId 的老记录归到最后一段会话
 *  (旧口径每个 wizard 只留最新一份, 那份就是最后一段会话的)。 */
export const chartersForSessions = (
  records: readonly DetailRecord[],
  role: string,
  latestSid = "",
): Map<string, CharterRecord> => {
  const out = new Map<string, CharterRecord>();
  const cs = records.filter(isCharter).filter((r) => r.target === role).slice().sort((a, b) => a.createdAt - b.createdAt);
  for (const c of cs) {
    const sid = c.sessionId || latestSid;
    if (sid) out.set(sid, c);
  }
  return out;
};

/** 实测底座: 宪章落下之后这个 wizard 的第一轮 (主会话, 不算子 agent) 第一次调用送入的上下文。
 *  `resumed` = 那一段是 --resume 续上的老会话, 底座里还含着它之前的对话, 不是纯开局。 */
export const baselineOf = (records: readonly DetailRecord[], c: CharterRecord): { ctx: number; at: number; resumed: boolean } | undefined => {
  const turns = records.filter(isTurnRec).filter((t) => t.target === c.target && !t.agent);
  const first = turns.filter((t) => t.createdAt >= c.createdAt).sort((a, b) => a.createdAt - b.createdAt)[0];
  const ctx = first?.usage?.ctxFirst;
  if (!first || !ctx) return undefined;
  return { ctx, at: first.createdAt, resumed: turns.some((t) => t.createdAt < c.createdAt && !!first.sessionId && t.sessionId === first.sessionId) };
};

/** 侧栏入口要的那一点: 有没有、多大、何时。 */
export const charterBrief = (records: readonly DetailRecord[], role: string, sessionId?: string): { tokens: number; at: number } | undefined => {
  const c = charterOf(records, role, sessionId);
  return c && { tokens: estTokens(c.text), at: c.createdAt };
};

/** 每个会话的宪章摘要: sessionId → { tokens, at } (给时间轴上每个 /new 分界线下的宪章栏用)。 */
export const charterBriefs = (
  records: readonly DetailRecord[],
  role: string,
  latestSid = "",
): Record<string, { tokens: number; at: number }> => {
  const out: Record<string, { tokens: number; at: number }> = {};
  for (const [sid, c] of chartersForSessions(records, role, latestSid)) out[sid] = { tokens: estTokens(c.text), at: c.createdAt };
  return out;
};

export const charterViewOf = (records: readonly DetailRecord[], c: CharterRecord | undefined) => {
  if (!c) return undefined;
  return { at: c.createdAt, tokens: estTokens(c.text), sections: sectionsOf(c.text), baseline: baselineOf(records, c), ...(c.sessionId ? { sessionId: c.sessionId } : {}) };
};

export const charterView = (records: readonly DetailRecord[], role: string, sessionId?: string) =>
  charterViewOf(records, charterOf(records, role, sessionId));
