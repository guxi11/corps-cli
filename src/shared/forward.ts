// 引用转发 (docs/design/forward-not-summarize.md P1): 管家 / lead 把子件的交代原样「转」给上游, 自己只写增量。
// 派活 (chat_ask / spawn) 也能转: 把冲管家说的人话原样交给看不到原 room 的执行者, 管家只写解读。
// 账本只存引用 (MsgRow.forward); 这里是几件纯判定 ——
//   judgeForward: 谁能往上转哪一条 (v1 隐私边界, §3.2);
//   judgeDispatchForward: 派活时能往下转哪一条 (只转冲转发者说的话);
//   forwardPlan : IM 出站先发什么、再发什么 (先转发, 再总结)。
// 被转那一行的正文截取是确定性的 (不经模型), 所以同一行转到哪里都一样, 也不会被转述走样。

import { closeBrief, dutyTitle } from "./duty-title.js";
import { holderOf, isBoundRoom, mirrors, rowText, sameWho, type MsgRow, type RoomState, type Who } from "./room.js";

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

/** 逐条认出、核成员资格, 再交给 `check` 判这一行能不能转 (给理由 = 拒)。两个方向共用的前半截。 */
const judgeRows = (a: { by: Who; ids: readonly string[]; locate: (id: string) => Located | undefined },
  check: (l: Located, id: string) => string | undefined): ForwardVerdict => {
  const ids = [...new Set(a.ids)];
  if (!ids.length) return { ok: false, status: 400, reason: "forward 至少给一条消息 id" };
  if (ids.length > FORWARD_MAX) return { ok: false, status: 400, reason: "forward 一次最多 " + FORWARD_MAX + " 条" };
  const rows: Located[] = [];
  for (const id of ids) {
    const l = a.locate(id);
    if (!l) return { ok: false, status: 400, reason: "forward 的消息认不出: " + id };
    if (!l.state.members.has(a.by.kind + ":" + a.by.id)) return { ok: false, status: 403, reason: "forward 只能转你所在 room 里的行: 你不是 " + l.room + " 的成员 (" + id + ")" };
    const refused = check(l, id);
    if (refused) return { ok: false, status: 403, reason: refused };
    rows.push(l);
  }
  return { ok: true, rows };
};

/** 转发的 v1 边界 (上行: 交代往上转; 纯, 跨 room 的定位由调用方注入):
 *  ① 认得出、不超过 FORWARD_MAX 条; ② 转发者是源 room 的成员 (看得见它);
 *  ③ 只转成员 (非自己) 对**你派出去的活**的回话 —— 别的 room 里人说的话 / daemon 行 / 别人之间的往来都不转;
 *  ④ 不跨传输: 源是绑定 room 时只能在同一个 room 里引用 (别的群 / 别的传输的话不搬过去)。 */
export const judgeForward = (a: { by: Who; target: string; ids: readonly string[]; locate: (id: string) => Located | undefined }): ForwardVerdict =>
  judgeRows(a, (l, id) =>
    l.row.author.kind !== "wizard" || sameWho(l.row.author, a.by) || l.row.kind !== "reply" || !answersAskOf(l, a.by)
      ? "forward 只转成员对你派出去的活的回话 (" + id + " 不是): 人在别处说的话、系统行、别人之间的往来都不能转"
      : isBoundRoom(l.room) && l.room !== a.target
        ? "forward 不跨群 / 跨传输: " + id + " 在 " + l.room + ", 只能在那个 room 里引用"
        : undefined);

/** 派活能转的正文行: 人 / 成员说的话 (系统行、trigger、入群申请不算「原话」)。 */
const SPOKEN: ReadonlySet<MsgRow["kind"]> = new Set(["say", "ask", "task", "reply", "file"]);

/** 这一行是不是冲 `by` 说的: 点名了它 (to)、唤醒了它 (wake), 或它名下有以这一行开的 duty (感知判决派给它的人话、host 槽位的人话)。 */
const addressedTo = (l: Located, by: Who): boolean =>
  (l.row.to ?? []).some((w) => sameWho(w, by))
  || (by.kind === "wizard" && l.row.wake.includes(by.id))
  || [...l.state.duties.values()].some((d) => d.msg === l.row.id && sameWho(holderOf(l.state, d), by));

/** 派活转发的边界 (下行: 把交给你的原话原样交给执行者; 纯):
 *  ①② 同上; ③ 只转**冲你说的**人话 / 成员话 —— 你在 room 里看得见但不是对你说的 (别人之间的往来、群里旁人的闲聊)、
 *  系统行、你自己的话都不转: 派活是把「交给你的事」往下交, 不是把你看得见的一切搬给陌生人;
 *  ④ 目标是绑定 room 时只能引用同一个 room 的行 (派活行在绑定 room 里也进聊天, 别的群 / dm 的话不搬进去);
 *     目标是 dm / adhoc (缺省落点) 时不限源 —— 执行者看不到原 room, 这正是要转的情形。 */
export const judgeDispatchForward = (a: { by: Who; target: string; ids: readonly string[]; locate: (id: string) => Located | undefined }): ForwardVerdict =>
  judgeRows(a, (l, id) =>
    l.row.author.kind === "daemon" || sameWho(l.row.author, a.by) || !SPOKEN.has(l.row.kind) || !addressedTo(l, a.by)
      ? "派活的 forward 只转冲你说的原话 (" + id + " 不是): 点名 / 唤醒你的那条、或你名下 duty 的起点; 系统行、你自己的话、别人之间的往来都不能转"
      : isBoundRoom(a.target) && l.room !== a.target
        ? "派活落在绑定 room " + a.target + " 时只能转同一个 room 的行 (" + id + " 在 " + l.room + "): 别处的话不搬进聊天"
        : undefined);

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

/** 派活转发在执行者唤醒里的展开 (纯): 头一行标明是哪条、谁说的、在哪个 room, 下面原文全文逐行引用 (换行 / @图片路径原样)。 */
export const forwardedBlock = (src: MsgRow, roomLabel: string, author: string): string =>
  "↪ 转发的原话 [" + src.id + "] " + author + " (【" + roomLabel + "】):\n" + blockquote(rowText(src).trim());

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
