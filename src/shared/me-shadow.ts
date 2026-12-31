// 全局 me · 第一步「零权限影子模式」的纯核 (设计: docs/design/global-me-proposal.md §6 P0)。
// 影子 = 只预测、不发言: 对人名下过了宽限期还开着的 duty 写下「他会怎么答」, 等人真实答复后对账。
// 本文件无 IO —— 账本读写、画像目录、命令行在 cli/me-shadow.ts。
//
// 三条纪律 (各对应提案里的失败模式):
//   · 对账的「人的真实答复」只取账本里关账那一行, 绝不取模型转述 (actual / affirm 由代码算, 不由 me 填);
//   · 单独统计「人没说好」的那部分样本 —— 人八成回「好」, 永远说好的孪生也有八成命中 (失败模式 ②);
//   · 候选规则要有 ≥2 条证据, 人在简报之后点头才进 profile.md (adopt 校验在 CLI 里按账本做)。
import { rowText, whoKey, type MsgRow, type RoomOp } from "./room.js";
import { clipLine } from "./std.js";

export const GRACE_MIN = 10;
export const LOOKBACK_H = 48;
export const BATCH_MAX = 8;
export const SHADOW_HOURS = 24;
export const MIN_EVIDENCE = 2;
const MIN = 60_000;
const HOUR = 3_600_000;

// ── 账本 → 人名下的 duty ───────────────────────────────────────────

export interface Closure { id: string; at: number; text: string; byHuman: boolean }
export interface DutyView { key: string; id: string; room: string; at: number; asker: string; text: string; closed?: Closure }

/** 一个 room 的账本里「向 uid 反问 (need)」开的 duty 及其关账行。me-room 不算 (me 向它自己的人提问不是预测对象)。 */
export const dutiesOf = (room: string, ops: readonly RoomOp[], uid: string): DutyView[] => {
  if (room.startsWith("me:")) return [];
  const human = whoKey({ kind: "human", id: uid });
  const msgs = ops.filter((o): o is MsgRow => o.op === "msg");
  const closer = new Map<string, MsgRow>();
  msgs.forEach((m) => (m.closes ?? []).forEach((k) => { if (!closer.has(k)) closer.set(k, m); }));
  return msgs
    .filter((m) => m.status === "need" && (m.to ?? []).some((t) => whoKey(t) === human))
    .map((m): DutyView => {
      const key = `${m.id}@${human}`;
      const c = closer.get(key);
      return {
        key, id: m.id, room, at: m.at, asker: whoKey(m.author), text: rowText(m),
        ...(c ? { closed: { id: c.id, at: c.at, text: rowText(c), byHuman: whoKey(c.author) === human } } : {}),
      };
    });
};

/** 人答复里「说好」的词法判定 —— 只用来切样本 (单看「人没说好」那一半), 不参与预测。短句 + 肯定开头 + 无否定 / 改动词。 */
export const isAffirm = (text: string): boolean => {
  const t = text.trim();
  return t.length <= 24
    && /^(好|行|可以|可|ok|okay|yes|y|是|对|同意|没问题|继续|发|推|批准|通过|嗯|go|lgtm)/i.test(t)
    && !/(不|别|没有|否|no\b|改|但|先不)/i.test(t.replace(/^没问题/, ""));
};

// ── 画像目录里的数据 ───────────────────────────────────────────────

export type Cls = "A0" | "A1" | "A2" | "A3" | "none";
export type VerdictKind = "agree" | "partial" | "opposite" | "unclear";
export const CLASSES: readonly Cls[] = ["A0", "A1", "A2", "A3", "none"];
export const VERDICTS: readonly VerdictKind[] = ["agree", "partial", "opposite", "unclear"];

export interface Prediction { t: "predict"; at: number; key: string; room: string; cls: Cls; rule?: string; prediction: string; basis?: string }
export interface Outcome { t: "outcome"; at: number; key: string; verdict: VerdictKind | "lapsed"; actual: string; affirm: boolean; note?: string }
export type DecisionRow = Prediction | Outcome;

export interface ShadowState {
  /** 影子期起点 (首次 init); 终点 = + hours。 */
  start: number;
  hours: number;
  distilledAt?: number;
  reportedAt?: number;
  /** 最近一次每日摘要交出的时刻 (digest --done 写); 与影子期无关, 影子期结束后摘要照发。 */
  digestAt?: number;
  /** 「他回了候选」工作单每条 (候选@证据行) 已让 gate 放行过几次: 说不清的话 (问题 / 没点头) 不会让 gate 永远放行 (ANSWER_SURFACE_MAX 次封顶)。 */
  surfaced?: Record<string, number>;
  /** 每条规则的命中 / 推翻计数: 只进 state.json, 不回写人能编辑的 profile.md。 */
  ruleStats: Record<string, { hit: number; overturned: number }>;
}
export const newState = (now: number, hours = SHADOW_HOURS): ShadowState => ({ start: now, hours, ruleStats: {} });
export const shadowEnd = (s: ShadowState): number => s.start + s.hours * HOUR;

const keysOf = <T extends { key: string }>(rows: readonly T[]): Set<string> => new Set(rows.map((r) => r.key));
export const predictionsOf = (rows: readonly DecisionRow[]): Prediction[] => rows.filter((r): r is Prediction => r.t === "predict");
export const outcomesOf = (rows: readonly DecisionRow[]): Outcome[] => rows.filter((r): r is Outcome => r.t === "outcome");

// ── 一轮要做什么 (全从账本 + decisions 重算, 不留队列) ───────────────

export interface ToJudge { prediction: Prediction; actual: Closure }
export interface Work {
  toPredict: DutyView[];
  toJudge: ToJudge[];
  /** 没人答复就被系统关掉 / 取消的预测: CLI 自己记 lapsed, 不劳 me。 */
  lapsed: Prediction[];
}

/** 要预测的 = 仍开着、过了宽限期、没超回看窗、还没预测过的 duty (先给人自己答的机会; 人先答了的不补预测 —— 事后写的预测不算数)。 */
export const toPredictOf = (duties: readonly DutyView[], rows: readonly DecisionRow[], now: number): DutyView[] => {
  const done = keysOf(predictionsOf(rows));
  return duties
    .filter((d) => !d.closed && !done.has(d.key) && now - d.at >= GRACE_MIN * MIN && now - d.at <= LOOKBACK_H * HOUR)
    .sort((a, b) => a.at - b.at)
    .slice(0, BATCH_MAX);
};

export const workOf = (duties: readonly DutyView[], rows: readonly DecisionRow[], now: number): Work => {
  const judged = keysOf(outcomesOf(rows));
  const byKey = new Map(duties.map((d) => [d.key, d] as const));
  const open = predictionsOf(rows).flatMap((p) => {
    const d = byKey.get(p.key);
    return judged.has(p.key) || !d?.closed ? [] : [{ p, c: d.closed }];
  });
  return {
    toPredict: toPredictOf(duties, rows, now),
    toJudge: open.filter((x) => x.c.byHuman).map((x) => ({ prediction: x.p, actual: x.c })),
    lapsed: open.filter((x) => !x.c.byHuman).map((x) => x.p),
  };
};

// ── 统计 ───────────────────────────────────────────────────────────

export interface Slice { n: number; agree: number; partial: number; opposite: number }
export interface Stats {
  predicted: number; judged: number; lapsed: number; waiting: number; unclear: number;
  all: Slice; byClass: Record<string, Slice>;
  /** 只看人**没**说好的答复 (失败模式 ②): 全说好的孪生在 all 上也很高, 这一行才是真本事。 */
  nonAffirm: Slice;
  affirmShare: number;
  ruleCovered: number;
}
const slice = (): Slice => ({ n: 0, agree: 0, partial: 0, opposite: 0 });
const add = (s: Slice, v: VerdictKind): Slice => ({ ...s, n: s.n + 1, ...(v === "agree" || v === "partial" || v === "opposite" ? { [v]: s[v] + 1 } : {}) });

export const statsOf = (rows: readonly DecisionRow[]): Stats => {
  const preds = predictionsOf(rows);
  const outs = new Map(outcomesOf(rows).map((o) => [o.key, o] as const));
  const judged = preds.flatMap((p) => { const o = outs.get(p.key); return o && o.verdict !== "lapsed" && o.verdict !== "unclear" ? [{ p, o, v: o.verdict }] : []; });
  const byClass = judged.reduce<Record<string, Slice>>((m, { p, v }) => ({ ...m, [p.cls]: add(m[p.cls] ?? slice(), v) }), {});
  return {
    predicted: preds.length,
    judged: judged.length,
    lapsed: preds.filter((p) => outs.get(p.key)?.verdict === "lapsed").length,
    unclear: preds.filter((p) => outs.get(p.key)?.verdict === "unclear").length,
    waiting: preds.filter((p) => !outs.has(p.key)).length,
    all: judged.reduce((s, x) => add(s, x.v), slice()),
    byClass,
    nonAffirm: judged.filter((x) => !x.o.affirm).reduce((s, x) => add(s, x.v), slice()),
    affirmShare: judged.length ? judged.filter((x) => x.o.affirm).length / judged.length : 0,
    ruleCovered: preds.filter((p) => !!p.rule).length,
  };
};

const pct = (a: number, b: number): string => (b ? `${Math.round((a / b) * 100)}%` : "—");
const sliceLine = (s: Slice): string => `n=${s.n} · 一致 ${s.agree} · 部分 ${s.partial} · 相反 ${s.opposite} · 严格一致率 ${pct(s.agree, s.n)}`;

/** 到期对账简报 (给人看的 markdown)。样本不够就明说, 不拿小样本下结论。 */
export const reportText = (st: Stats, s: ShadowState): string => [
  `**影子期对账** (${new Date(s.start).toISOString().slice(0, 16)}Z 起 ${s.hours}h)`,
  `- 预测 ${st.predicted} 件 · 已对账 ${st.judged} · 看不清 ${st.unclear} · 无人答复就被系统关 ${st.lapsed} · 还在等人 ${st.waiting}`,
  `- 全部: ${sliceLine(st.all)}`,
  `- **人没说好的那部分**: ${sliceLine(st.nonAffirm)} (人这批里说好占 ${pct(Math.round(st.affirmShare * st.judged), st.judged)}; 全猜「好」的基线就是这个数)`,
  ...Object.entries(st.byClass).map(([c, v]) => `- ${c} 类: ${sliceLine(v)}`),
  `- 规则覆盖: ${st.ruleCovered}/${st.predicted} 条预测引用了已采纳规则 (其余是凭上下文判断, 不能升自动)`,
  st.judged < 30 ? `- ⚠ 已对账样本 ${st.judged} < 30: 一天的影子期只够看流程通不通, **不足以**决定放权; 进 P2 的门槛 (A2 类 n≥30 且一致率≥90%) 仍需继续累积` : "",
].filter(Boolean).join("\n");

// ── 画像 profile.md (人可直接编辑; CLI 只追加) ───────────────────────

export interface Rule { id: string; line: string }
const RULE_RE = /^\s*[-*]\s*(R\d+)\b/;
export const parseRules = (md: string): Rule[] =>
  md.split("\n").flatMap((l) => { const m = RULE_RE.exec(l); return m ? [{ id: m[1]!, line: l.trim() }] : []; });
export const nextId = (prefix: "R" | "C", ids: readonly string[]): string =>
  prefix + (ids.reduce((n, id) => Math.max(n, Number(id.slice(1)) || 0), 0) + 1);

export type CandStatus = "proposed" | "briefed" | "adopted" | "rejected";
export interface Candidate {
  id: string; at: number; situation: string; choice: string; scope: string;
  evidence: string[]; status: CandStatus; briefedAt?: number; by?: string;
}

/** 候选的结构校验: 情境 / 选择非空, 证据 ≥ MIN_EVIDENCE 条 (单条不成规则)、都得是账本里真有的行。返回错误列表。 */
export const candidateErrors = (c: Pick<Candidate, "situation" | "choice" | "evidence">, known: (id: string) => boolean): string[] => [
  ...(c.situation.trim() ? [] : ["situation 为空"]),
  ...(c.choice.trim() ? [] : ["choice 为空"]),
  ...(c.evidence.length >= MIN_EVIDENCE ? [] : [`evidence 少于 ${MIN_EVIDENCE} 条 (单条不成规则)`]),
  ...c.evidence.filter((e) => !known(e)).map((e) => `evidence ${e} 在账本里查不到`),
];

// ── 采纳的证据: 「人点头」只认他在 me-room 里、简报之后、点了这条候选的话 ──

/** 证据校验要看的账本行 (MsgRow 的子集, 纯函数不依赖 room.ts)。 */
export interface EvRow { id: string; at: number; room: string; text: string; re?: string[]; byUser: boolean; proxy: boolean; kind?: string; /** 作者 whoKey (确认行要认得出是 .me 写的) */ by?: string }

/** 简报那一行: 候选所在 me-room 里、简报时刻之后、非人写的第一行, 且正文带这条候选的编号行 (`- C1 ·`)。 */
export const briefRowOf = (cand: Pick<Candidate, "id" | "briefedAt">, meRoom: string, rows: readonly EvRow[]): EvRow | undefined =>
  rows.filter((r) => r.room === meRoom && !r.byUser && r.at >= (cand.briefedAt ?? Infinity) && r.text.includes(`- ${cand.id} ·`))
    .sort((a, b) => a.at - b.at)[0];

const idMentioned = (text: string, id: string): boolean => new RegExp(`(^|[^A-Za-z0-9])${id}(?![0-9])`, "i").test(text);
const squash = (t: string): string => t.replace(/\s+/g, "");
/** 去掉入站 quote 渲染出的 `> …` 引用行: 引用的是别人 (可能是成员) 的话, 编号 / 改写文字只认他自己写的那部分。 */
export const stripQuote = (t: string): string => t.split("\n").filter((l) => !/^\s*>/.test(l)).join("\n");

// ── 泛肯定要确认: 他说「好 / 全部采纳」没点编号 → .me 先发一行确认, 他回「是」才办 (取代「泛肯定一律不算」) ──

/** 确认行的开头: 采纳的编号只取这一行第一行里的 `C<n>` (取自 .me 自己写的确认, 不取他的原话 —— 防成员往他的引用里埋词)。 */
export const CONFIRM_HEAD = "我理解你是 采纳 ";
const confirmIds = (text: string): string[] => text.startsWith(CONFIRM_HEAD) ? (text.split("\n")[0]!.match(/C\d+/g) ?? []) : [];
/** 回确认的肯定词 (剥引用块后整句): 是 / 对 / 好 / 确认 …。 */
export const isConfirmReply = (t: string): boolean => { const o = stripQuote(t).trim(); return isAffirm(o) || /^确认[\s!！。.~]*$/.test(o); };
/** 泛泛的肯定 (没点编号): 「好」「同意」「全部采纳」…; 点了任一 C<n> 的是点名, 不算泛肯定。 */
export const isGenericYes = (t: string): boolean => {
  const o = stripQuote(t).trim();
  return !/\bC\d+/i.test(o) && (isAffirm(o) || (o.length <= 24 && /^(全部|都|全都)?(采纳|同意|通过|确认)/.test(o) && !/(不|别|改|但|没有|否)/.test(o)));
};
const byWizard = (r: EvRow, meWho?: string): boolean => !r.byUser && (r.by ?? "").startsWith("wizard:") && (!meWho || r.by === meWho);

/** 采纳 / 驳回候选 cand 的证据行 ev 为什么不成立 (空串 = 成立)。三条都要过, 缺一不可:
 *   ① 本人写的、不是 .me 代发, 且发生在 me-room 或他自己的单聊 dmRoom (不是别的群里一句「好」; 单聊只有他一个人说话, 作者判据看账本 author, 成员 / 转述伪造不了);
 *   ② 晚于简报那一行 (简报行必须在账本里找得到);
 *   ③ 这句话是冲着这条候选说的: `re` 指向简报行, 或他自己写的正文 (不含 `>` 引用行) 点了候选编号 (「采纳 C1」) ——
 *      一句泛泛的「好」不指向任何东西, 不算点头。
 *  改写 (--text): 改写后的规则文字必须原样出现在这句话里 (忽略空白), 即「改 C2 为 …」是他自己写的, 不是 me 代他编的。 */
export const evidenceError = (
  cand: Pick<Candidate, "id" | "briefedAt">, ev: EvRow | undefined, meRoom: string, rows: readonly EvRow[], rewrite?: string, dmRoom?: string, meWho?: string,
): string => {
  if (!ev) return "账本里查不到这行";
  if (!ev.byUser || ev.proxy) return "要的是他本人写的一行 (不是成员、也不是 .me 代发)";
  if (ev.room !== meRoom && ev.room !== dmRoom) return `必须是他在自己的 me-room (${meRoom})${dmRoom ? ` 或单聊 (${dmRoom})` : ""} 里写的, 这行在 ${ev.room}`;
  const brief = briefRowOf(cand, meRoom, rows);
  if (!brief) return `me-room 里找不到 ${cand.id} 的简报行 (简报要原样 chat_say 进 ${meRoom})`;
  if (ev.at <= brief.at) return "要晚于简报那一行";
  const own = stripQuote(ev.text);
  // 回确认: 确认行 (me-room · .me 写的 · 简报之后 · 第一行点了这个编号) 之后、同房间里紧接着的第一句肯定
  const ask = rows.filter((r) => r.room === meRoom && byWizard(r, meWho) && r.at > brief.at && r.at < ev.at && confirmIds(r.text).includes(cand.id)).sort((a, b) => b.at - a.at)[0];
  const confirmed = !!ask && isConfirmReply(ev.text) && !rows.some((r) => r.room === ev.room && r.id !== ev.id && r.at > ask.at && r.at < ev.at);
  if (!(ev.re ?? []).includes(brief.id) && !idMentioned(own, cand.id) && !confirmed) return `这句话没指向 ${cand.id}: 要引用简报那一行, 或正文点名「${cand.id}」`;
  if (rewrite && !squash(own).includes(squash(rewrite))) return "改写后的规则文字必须是他自己在这句话里写的原文 (--text 要逐字出现在证据行里)";
  return "";
};

export const ruleLine = (id: string, c: Candidate, choice = c.choice): string =>
  `- ${id} · 情境: ${c.situation} · 选择: ${choice} · 范围: ${c.scope || "全部"} · 档位: 建议 · 证据: ${c.evidence.join(",")}`;

/** 简报正文: 编号 + 情境 → 选择 + 证据数。人在自己的单聊 (或 me-room) 回「采纳 C1 C3 / 改 C2 为 … / 驳回 C4」。 */
export const briefText = (cs: readonly Candidate[]): string => [
  `**我从你过去的答复里学到 ${cs.length} 条候选规则** (只是候选, 你点头才写进 profile.md; 采纳后档位是「建议」, 不会自动代答)`,
  ...cs.map((c) => `- ${c.id} · ${c.situation} → ${c.choice} (范围 ${c.scope || "全部"} · 证据 ${c.evidence.length} 条)`),
  "请在这个单聊里直接回「采纳 C1 C3」/「改 C2 为 …」/「驳回 C4」(要点名编号, 不必带 .me; 在别的群里说的不算点头); 也可以直接编辑 profile.md。",
].join("\n");

// ── 历史对子: need → 人的答复 (蒸馏原料) ─────────────────────────────

export interface Pair { key: string; room: string; at: number; need: string; reply: string; replyId: string; affirm: boolean }
export const pairsOf = (duties: readonly DutyView[]): Pair[] =>
  duties
    .filter((d): d is DutyView & { closed: Closure } => !!d.closed?.byHuman)
    .map((d) => ({ key: d.key, room: d.room, at: d.at, need: d.text, reply: d.closed.text, replyId: d.closed.id, affirm: isAffirm(d.closed.text) }))
    .sort((a, b) => b.at - a.at);

// ── 每日摘要 (设计 §4.3 强制项: 「今天我替你做了 N 件」, N=0 也发) ──────────

/** 摘要在本地几点之后到期 (晚间收口; 任务窗口 08:00-23:00 内)。 */
export const DIGEST_HOUR = 21;
export const DIGEST_LIST_MAX = 10;
export interface DigestFacts { proxied: { id: string; room: string; text: string }[]; dispatched: number; waiting: number }

const dayOf = (ms: number): string => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
/** 今天的摘要到期了吗: 本地过了 DIGEST_HOUR 点、且今天还没交过。 */
export const digestDue = (s: Pick<ShadowState, "digestAt">, now: number): boolean =>
  new Date(now).getHours() >= DIGEST_HOUR && (s.digestAt === undefined || dayOf(s.digestAt) !== dayOf(now));

/** 近 24h 的事实, 全取自账本: 代答 = 用户名下的 me-proxy 代发行 (me-deleg 受托行落地后在此并入); 派出 = me 自己开的 ask / task 行; 等你 = 仍开着的人名下 need。 */
export const digestFacts = (rooms: readonly { room: string; ops: readonly RoomOp[] }[], uid: string, meUid: string | undefined, now: number): DigestFacts => {
  const human = whoKey({ kind: "human", id: uid });
  const since = now - 24 * HOUR;
  const rows = rooms.flatMap((r) => r.ops.filter((o): o is MsgRow => o.op === "msg" && o.at >= since));
  return {
    proxied: rows.filter((m) => m.via === "me-proxy" && whoKey(m.author) === human).map((m) => ({ id: m.id, room: m.room, text: rowText(m) })),
    dispatched: meUid ? rows.filter((m) => (m.kind === "ask" || m.kind === "task") && whoKey(m.author) === whoKey({ kind: "wizard", id: meUid })).length : 0,
    waiting: rooms.flatMap((r) => dutiesOf(r.room, r.ops, uid)).filter((d) => !d.closed && now - d.at <= LOOKBACK_H * HOUR).length,
  };
};

/** 摘要正文: N=0 也一行; 代答逐条带消息 id (可逐条撤)。 */
export const digestText = (f: DigestFacts): string => [
  `**今日摘要**: 今天 ${f.proxied.length} 次代答, 派出 ${f.dispatched} 件, 等你 ${f.waiting} 件`,
  ...f.proxied.slice(0, DIGEST_LIST_MAX).map((p) => `- [${p.id}] ${p.room}: ${clipLine(p.text, 80)}`),
  ...(f.proxied.length > DIGEST_LIST_MAX ? [`- …另 ${f.proxied.length - DIGEST_LIST_MAX} 条`] : []),
].join("\n");

// ── 他回了候选: 简报之后他点名某候选的话 → gate 放行, 让 me 带这行 id 跑 cand adopt / reject ──

export const ANSWER_SURFACE_MAX = 3;
export interface Answer { cand: Candidate; ev: EvRow; key: string }

/** 已简报未决的候选, 各取他**最近一句**过得了证据判据的话 (evidenceError 与 cand adopt 同一把尺子: 本人 · 单聊或 me-room · 晚于简报行 · 点名编号)。
 *  放行与采纳判据一致, 所以放行出去的行 me 一定拿得去当 --evidence; 他想的是采纳 / 驳回 / 改写, 由 me 读原话判。 */
export const answersOf = (cands: readonly Candidate[], rows: readonly EvRow[], meRoom: string, dmRoom: string, meWho?: string): Answer[] =>
  cands.filter((c) => c.status === "briefed").flatMap((c) => {
    const ev = rows.filter((r) => !evidenceError(c, r, meRoom, rows, undefined, dmRoom, meWho)).sort((a, b) => b.at - a.at)[0];
    return ev ? [{ cand: c, ev, key: `${c.id}@${ev.id}` }] : [];
  });

/** 还没被放行满 ANSWER_SURFACE_MAX 次的那些。 */
export const freshAnswers = (all: readonly Answer[], surfaced: Readonly<Record<string, number>> = {}): Answer[] =>
  all.filter((a) => (surfaced[a.key] ?? 0) < ANSWER_SURFACE_MAX);

// ── 泛肯定 → 先确认 ──
export interface ConfirmAsk { yes: EvRow; cands: Candidate[]; text: string }
/** 确认行正文 (命令算好, me 原样发; 采纳的编号以后只认这一行的第一行)。 */
export const confirmText = (cs: readonly Candidate[]): string => [
  CONFIRM_HEAD + cs.map((c) => c.id).join(" ") + ":",
  ...cs.map((c) => `- ${c.id} · ${clipLine(c.situation, 60)} → ${clipLine(c.choice, 80)}`),
  "回「是」我就办; 要改 / 驳回哪条, 直接告诉我。",
].join("\n");

/** 他简报之后说了泛肯定、还没被点名答复也没被确认过的已简报候选: 取最近那句泛肯定, 该问一次「我理解你是 采纳 …」。没有 → undefined。 */
export const confirmAskOf = (cands: readonly Candidate[], rows: readonly EvRow[], meRoom: string, dmRoom: string, answered: readonly Answer[], meWho?: string): ConfirmAsk | undefined => {
  const done = new Set(answered.map((a) => a.cand.id));
  const per = cands.filter((c) => c.status === "briefed" && !done.has(c.id)).flatMap((c) => {
    const brief = briefRowOf(c, meRoom, rows);
    const yes = brief && rows.filter((r) => r.byUser && !r.proxy && (r.room === meRoom || r.room === dmRoom) && r.at > brief.at && isGenericYes(r.text)).sort((a, b) => b.at - a.at)[0];
    const asked = yes && rows.some((r) => r.room === meRoom && byWizard(r, meWho) && r.at > yes.at && confirmIds(r.text).includes(c.id));
    return yes && !asked ? [{ c, yes }] : [];
  });
  const top = per.sort((a, b) => b.yes.at - a.yes.at)[0]?.yes;
  const cs = per.filter((x) => x.yes.id === top?.id).map((x) => x.c);
  return top ? { yes: top, cands: cs, text: confirmText(cs) } : undefined;
};
