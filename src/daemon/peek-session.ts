// peek_peer 的 `session`: 读一个成员的旧会话 (/new、/clear、换会话之前的那些), 或按 sid 直读。
// 纯编排 + 注入的读口, 不碰 daemon 全局 —— 测试里用假的 sid 表和临时 jsonl 就能跑。
//
// 范围 (刻意收窄): 只读 corps 认得的会话 —— 某个 target 的轨迹里有的、克隆的 fork 来源、spawn 落过宪章的 sid (charters/<sid>.md)。
// 按 sid 直读也要求这个 sid 在已知集合里: peek_peer 不是「读本机任意 CLI 会话」的口子。
// 调用者: 外部接待成员 (RECEPTION_DENY "POST /peers/peek#session") 与 kind=me (`sessionPeekDenial`) 整分支拒绝, 路由层挂。
import { statSync } from "node:fs";
import { matchSidPrefix, parseSessionRef, sidByAge, type SessionRef } from "../shared/sid-trail.js";
import { stamp } from "../shared/room-view.js";
import { lastAskOf, peekDialogOf } from "./peers.js";

export interface PeekSessionDeps {
  /** target 用过的 sid, 旧 → 新 (活绑定的当前 sid 在末尾)。 */
  sidsOf: (target: string) => string[];
  /** target 此刻有没有活绑定 (末尾那个 sid 是不是「当前」)。 */
  bound: (target: string) => boolean;
  /** 克隆的 fork 来源 sid (`clonedFrom`); 没有 = undefined。 */
  ancestorOf: (target: string) => string | undefined;
  /** 不给成员、只给 sid 时的候选: corps 认得的全部 sid → 所属 target (可能是 "")。 */
  knownSids: () => Map<string, string>;
  /** sid → 转录文件; 找不到 = undefined。 */
  findJsonl: (sid: string) => string | undefined;
  /** target 的显示名 (给首行)。 */
  label: (target: string) => string;
}

export type PeekSessionResult =
  | { ok: true; text: string }
  | { ok: false; status: number; reason: string };

const fail = (status: number, reason: string): PeekSessionResult => ({ ok: false, status, reason });
const short = (sid: string): string => sid.slice(0, 8);
const kb = (n: number): string => (n < 1024 * 100 ? (n / 1024).toFixed(0) + "KB" : (n / 1048576).toFixed(1) + "MB");

const statOf = (path: string | undefined): { at: number; size: number } | undefined => {
  if (!path) return undefined;
  const st = statSync(path, { throwIfNoEntry: false });
  return st ? { at: st.mtimeMs, size: st.size } : undefined;
};

/** `.me` (kind=me) 的 peek_peer 只许读现役会话: 它的读范围是「用户所在的 room」, 旧会话 / 按 sid 直读会越出这条线。undefined = 放行。 */
export const sessionPeekDenial = (callerKind: string | undefined): string | undefined =>
  callerKind === "me"
    ? ".me 不能用 peek_peer 的 session 读旧会话 / 按 sid 读 —— 旧会话含各个 room 的内容, 超出 .me 只看用户所在 room 的范围; 要上文用 room_read (给 query 就是搜)"
    : undefined;

/** 这个调用要走旧会话分支吗: 只有「0 / last = 当前」且有活绑定时, 它就是 peek_peer 原来的行为。 */
export const isCurrentRef = (ref: SessionRef, bound: boolean): boolean => ref.kind === "age" && ref.n === 0 && bound;

export const peekSession = (
  d: PeekSessionDeps, target: string | undefined, rawRef: string, turns: number, now = Date.now(),
): PeekSessionResult => {
  const ref = parseSessionRef(rawRef);
  if (ref.kind === "bad") return fail(400, ref.reason);
  const sids = target ? d.sidsOf(target) : [];
  const ancestor = target ? d.ancestorOf(target) : undefined;
  const bound = target ? d.bound(target) : false;
  const who = target ? d.label(target) : "";

  if (ref.kind === "list") {
    if (!target) return fail(400, "session=list 要指明哪个成员 (name)");
    if (!sids.length && !ancestor) return fail(404, who + " 没有记过会话 (轨迹从这个版本起才开始记; 它之前换过的会话要按 sid 读)");
    const rows = [...sids].reverse().map((sid, age) => {
      const path = d.findJsonl(sid);   // findJsonl 要扫各后端的项目目录, 每行只查一次
      const st = statOf(path);
      const ask = st ? lastAskOf(path!) : "";
      const tag = age === 0 && bound ? "当前" : age === 0 ? "最近一个 (已无活会话)" : "";
      return "[" + age + "] " + short(sid) + (tag ? " · " + tag : "")
        + (st ? " · 最后写入 " + stamp(st.at, now) + " · " + kb(st.size) + (ask ? " · 最后一问: " + ask : "") : " · (转录已不在盘上)");
    });
    const anc = ancestor ? ["fork 来源 (克隆自它, 不计入序号): " + short(ancestor) + (d.findJsonl(ancestor) ? "" : " · (转录已不在盘上)")] : [];
    return { ok: true, text: [who + " 的会话 (序号往前数, 读法 `session: <序号 | sid>`):", ...rows, ...anc].join("\n") };
  }

  const pick: { sid: string; label: string } | PeekSessionResult = (() => {
    if (ref.kind === "age") {
      if (!target) return fail(400, "按序号读旧会话要指明哪个成员 (name); 只知道 sid 就直接给 sid");
      const sid = sidByAge(sids, ref.n);
      return sid
        ? { sid, label: ref.n === 0 ? (bound ? "当前会话" : "最近一个会话 (已结束)") : "往前第 " + ref.n + " 个会话" }
        : fail(404, who + " 只记得 " + sids.length + " 个会话 (含当前), 没有往前第 " + ref.n + " 个 —— session=list 看全部");
    }
    const cands = target ? [...sids, ...(ancestor ? [ancestor] : [])] : [...d.knownSids().keys()];
    const m = matchSidPrefix(cands, ref.sid);
    if ("sid" in m) return { sid: m.sid, label: m.sid === ancestor ? "fork 来源会话" : "指定会话" };
    return fail(m.error === "ambiguous" ? 400 : 404,
      m.error === "ambiguous" ? "sid 前缀 " + ref.sid + " 对上了不止一个会话, 多给几位"
        : target ? who + " 的会话里没有 sid 以 " + ref.sid + " 开头的 (session=list 看全部)"
        : "corps 不认识 sid " + ref.sid + " (只读 corps 起过 / 记过的会话; 给 name + session=list 看某个成员的)");
  })();
  if ("ok" in pick) return pick;

  const jsonl = d.findJsonl(pick.sid);
  const st = statOf(jsonl);
  if (!jsonl || !st) return fail(404, "会话 " + short(pick.sid) + " 的转录文件已经不在盘上 (CLI 清理过?), 读不到");
  const owner = target ?? d.knownSids().get(pick.sid) ?? "";
  const dialog = peekDialogOf(jsonl, turns);
  const head = [owner ? d.label(owner) : "(未知成员)", "旧会话 " + short(pick.sid) + " (" + pick.label + ")", "最后写入 " + stamp(st.at, now), "只读历史, 不是它现在的状态"].join(" · ");
  return { ok: true, text: head + "\n" + (dialog || "(这个会话的转录里没有对话)") };
};
