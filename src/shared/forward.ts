// 引用转发 (docs/design/forward-not-summarize.md P1): 管家 / lead 把子件的交代原样「转」给上游, 自己只写增量。
// 账本只存引用 (MsgRow.forward); 这里是两件纯判定 ——
//   judgeForward: 谁能转哪一条 (v1 隐私边界, §3.2);
//   forwardPlan : IM 出站先发什么、再发什么 (先转发, 再总结)。
// 被转那一行的正文截取是确定性的 (不经模型), 所以同一行转到哪里都一样, 也不会被转述走样。

import { closeBrief, dutyTitle } from "./duty-title.js";
import { isBoundRoom, mirrors, rowText, sameWho, type MsgRow, type RoomState, type Who } from "./room.js";

/** 一行最多转几条 (多了就不是「带着引用补一句」, 而是在搬运)。 */
export const FORWARD_MAX = 5;
/** IM 侧被转那条的截取上限 (字); 超了截断并指向全文。 */
export const FORWARD_EXCERPT_MAX = 600;
/** 同群引用块的截取上限 (字): 人已经看过原文, 只需认得出是哪条。 */
export const QUOTE_EXCERPT_MAX = 80;

export interface Located { room: string; state: RoomState; row: MsgRow }
export type ForwardVerdict = { ok: true; rows: Located[] } | { ok: false; status: 400 | 403; reason: string };

/** 这条交代回的是不是 `by` 派出去的活: re 指向的行里有 `by` 开的 ask / task, 或它关掉的 duty 提问方是 `by`。 */
const answersAskOf = (l: Located, by: Who): boolean =>
  (l.row.re ?? []).some((id) => { const r = l.state.byId.get(id); return !!r && (r.kind === "ask" || r.kind === "task") && sameWho(r.author, by); })
  || (l.row.closes ?? []).some((k) => sameWho(l.state.duties.get(k)?.asker, by));

/** 转发的 v1 边界 (纯; 跨 room 的定位由调用方注入):
 *  ① 认得出、不超过 FORWARD_MAX 条; ② 转发者是源 room 的成员 (看得见它);
 *  ③ 只转成员 (非自己) 对**你派出去的活**的回话 —— 别的 room 里人说的话 / daemon 行 / 别人之间的往来都不转;
 *  ④ 不跨传输: 源是绑定 room 时只能在同一个 room 里引用 (别的群 / 别的传输的话不搬过去)。 */
export const judgeForward = (a: { by: Who; target: string; ids: readonly string[]; locate: (id: string) => Located | undefined }): ForwardVerdict => {
  const ids = [...new Set(a.ids)];
  if (!ids.length) return { ok: false, status: 400, reason: "forward 至少给一条消息 id" };
  if (ids.length > FORWARD_MAX) return { ok: false, status: 400, reason: "forward 一次最多 " + FORWARD_MAX + " 条" };
  const rows: Located[] = [];
  for (const id of ids) {
    const l = a.locate(id);
    if (!l) return { ok: false, status: 400, reason: "forward 的消息认不出: " + id };
    if (!l.state.members.has(a.by.kind + ":" + a.by.id)) return { ok: false, status: 403, reason: "forward 只能转你所在 room 里的行: 你不是 " + l.room + " 的成员 (" + id + ")" };
    if (l.row.author.kind !== "wizard" || sameWho(l.row.author, a.by) || l.row.kind !== "reply" || !answersAskOf(l, a.by))
      return { ok: false, status: 403, reason: "forward 只转成员对你派出去的活的回话 (" + id + " 不是): 人在别处说的话、系统行、别人之间的往来都不能转" };
    if (isBoundRoom(l.room) && l.room !== a.target)
      return { ok: false, status: 403, reason: "forward 不跨群 / 跨传输: " + id + " 在 " + l.room + ", 只能在那个 room 里引用" };
    rows.push(l);
  }
  return { ok: true, rows };
};

/** 正文截取: 去掉 ARTIFACT 行以外原样保留段落, 到上限为止; 返回截取与是否截断。 */
export const excerptOf = (text: string, max: number): { text: string; cut: boolean } => {
  const t = text.trim();
  if (t.length <= max) return { text: t, cut: false };
  const paras = t.split(/\n\s*\n/);
  const out: string[] = [];
  let used = 0;
  for (const p of paras) {
    if (used + p.length > max) break;
    out.push(p);
    used += p.length + 2;
  }
  return { text: out.length ? out.join("\n\n") : t.slice(0, max).trimEnd() + "…", cut: true };
};

const blockquote = (text: string): string => text.split("\n").map((l) => "> " + l).join("\n");

/** 被转那条在 IM 里的正文 (作者头由出站按它的作者补): 标明谁转的、交代的是哪件活, 截取原文, 截断时点出全文在哪。 */
export const forwardBody = (src: MsgRow, a: { forwarder: string; author: string; ask?: MsgRow }): string => {
  const ex = excerptOf(rowText(src), FORWARD_EXCERPT_MAX);
  const brief = closeBrief(rowText(src));
  const title = a.ask ? "「" + dutyTitle(rowText(a.ask)) + "」" : "";
  // 截断时 commit / ARTIFACT 可能落在被截掉的那半: 单独补一行, 人最关心的证据不丢。
  const tail = ex.cut
    ? [brief.commits.length ? "commit " + brief.commits.join(", ") : "", ...brief.artifacts.map((x) => "ARTIFACT: " + x)].filter((x) => x && !ex.text.includes(x))
    : [];
  return [
    "↪ " + a.forwarder + " 转发" + (title ? " · 交代 " + title : ""),
    ex.text,
    ...tail,
    ...(ex.cut ? ["(全文 " + rowText(src).length + " 字, 见 " + a.author + ")"] : []),
  ].join("\n\n");
};

/** 同群引用块: 人已经在群里看过原文, 只认出是哪条。 */
export const quoteLine = (src: MsgRow, author: string): string => {
  const one = rowText(src).replace(/\s+/g, " ").trim();
  return blockquote(author + ": " + (one.length > QUOTE_EXCERPT_MAX ? one.slice(0, QUOTE_EXCERPT_MAX) + "…" : one));
};

export interface ForwardNames {
  nameOf: (w: Who) => string;
  /** 被转那条交代回的是哪条派活 (标题用); 认不出 = 不带标题。 */
  askOf?: (src: Located) => MsgRow | undefined;
}

/** 出站计划 (纯): 先发 `pre` (被转那几条, 作者是原作者, 一条一个气泡), 再发 `row` (去掉 forward 的本行, 同群转发在正文前加引用块)。
 *  row 的正文可能为空 (只转不补): 调用方就不再发它。 */
export const forwardPlan = (row: MsgRow, srcs: readonly Located[], n: ForwardNames): { pre: MsgRow[]; row: MsgRow } => {
  // 同一个绑定 room 里本来就出过站的行, 人已经看过: 不重发, 改成本行正文前的引用块。
  const seen = (l: Located): boolean => l.room === row.room && mirrors(l.row);
  const quotes = srcs.filter(seen).map((l) => quoteLine(l.row, n.nameOf(l.row.author)));
  const pre = srcs.filter((l) => !seen(l)).map((l, i): MsgRow => ({
    ...row, id: row.id + "~fwd" + i, author: l.row.author, kind: "say",
    text: forwardBody(l.row, { forwarder: n.nameOf(row.author), author: n.nameOf(l.row.author), ...(n.askOf?.(l) ? { ask: n.askOf(l)! } : {}) }),
    re: undefined, to: undefined, status: undefined, closes: undefined, files: undefined, forward: undefined, bubble: undefined,
  }));
  const rest: MsgRow = { ...row, forward: undefined };
  const text = [quotes.join("\n"), row.text.trim()].filter(Boolean).join("\n\n");
  return { pre, row: { ...rest, text } };
};
