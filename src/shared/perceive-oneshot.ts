// perceptron 的一次性判决 (monitor 无头化, 2026-12-31) —— 纯核: 拼 prompt、解析判决。
//
// 常驻 pane 的 perceptron 每条没点名的人话都要被贴一次, 上下文越滚越长, 还会因为工具面缺 room_activate /
// pane 死了 / 卡住让人话悬空 (monitor-fallback 就是为它写的)。它的活其实只有「读账本 + 一次判断」:
// daemon 手里已经有判断需要的全部事实 —— 群笔记、候选成员的职责、最近几条消息、待判的那句人话 ——
// 一次 `-p` (无工具、无会话) 把它们给模型, 回一行 JSON 名单, daemon 照 room_activate 的口径落 perceive op。
import { clipLine } from "./std.js";

export interface PerceiveCandidate { name: string; description: string; host: boolean }
export interface PerceiveLine { id: string; author: string; text: string }

export interface PerceiveFacts {
  room: string;
  /** room 显示名 (没有 = 空)。 */
  label: string;
  notice: string;
  /** room 管家的 monitor 笔记 / 群记忆 (已截断; 没有 = 空)。 */
  note: string;
  candidates: readonly PerceiveCandidate[];
  /** 最近 N 条对话 (旧 → 新; 可含待判那句)。 */
  recent: readonly PerceiveLine[];
  target: PerceiveLine;
}

export interface PerceiveVerdict { to: string[]; reason: string }

const ROW_CHARS = 400;
const lineOf = (l: PerceiveLine): string => `[${l.id}] ${l.author}: ${clipLine(l.text, ROW_CHARS)}`;

export const perceivePrompt = (f: PerceiveFacts): string => [
  `你是 room「${f.label || f.room}」的 perceptron (感知器)。只做一件事: 判断「待判的人话」该由下面哪些候选成员回应。你不回答它, 只给名单。`,
  ...(f.note ? ["", "## 群笔记 (room 管家记下的分工与规矩, 判断以它为准)", f.note] : []),
  ...(f.notice ? ["", "## 群公告", f.notice] : []),
  "",
  "## 候选成员 (只能从这里选)",
  ...f.candidates.map((c) => `- ${c.host ? "host · " : ""}${c.name}: ${clipLine(c.description, 200) || "(未写职责)"}`),
  "",
  "## 最近的消息 (旧 → 新)",
  ...(f.recent.length ? f.recent.map(lineOf) : ["(无)"]),
  "",
  "## 待判的人话",
  lineOf(f.target),
  "",
  "## 规则",
  "- 结合每个候选的职责、群笔记与最近的消息判断; 名单少而准, 通常 1 个, 确实横跨多个职责才给多个。",
  "- 不需要任何人回应 (闲聊 / 致谢 / 与职责无关 / 显然是人和人之间说话 / 别的成员正在答) → to 留空。",
  "- 需要回应但拿不准该谁 → 写 \"host\"。本 room 的 host 也一律写 \"host\"。",
  "",
  "只输出一行 JSON, 不要任何别的文字: {\"to\": [\"名字或 host\"], \"reason\": \"一句话理由\"}",
].join("\n");

/** 模型原文 → 判决: 取最后一个能解析、带 `to` 数组的 JSON 对象 (容忍代码块 / 前后废话); 名字剥掉开头的 `.`。解析不出 = undefined。 */
export const parseVerdict = (raw: string): PerceiveVerdict | undefined => {
  const objs = raw.match(/\{[^{}]*\}/g) ?? [];
  for (const s of [...objs].reverse()) {
    let v: unknown;
    // 模型偶尔把换行写进字符串里 (实测 `["\n.doc"]`): 裸换行在 JSON 里本来只能是空白, 一律压成空格再解析。
    try { v = JSON.parse(s.replace(/[\r\n\t]+/g, " ")); } catch { continue; }
    if (!v || typeof v !== "object") continue;
    const { to, reason } = v as { to?: unknown; reason?: unknown };
    if (!Array.isArray(to) || !to.every((x) => typeof x === "string")) continue;
    const names = [...new Set((to as string[]).map((x) => x.trim().replace(/^\.+/, "")).filter(Boolean))];
    return { to: names, reason: typeof reason === "string" ? clipLine(reason, 300) : "" };
  }
  return undefined;
};

export type PerceiveModeCfg = "auto" | "oneshot" | "pane";

/** 这次唤醒 perceptron 用哪种判法 (与 judgeDriver 同型: 一次纯判定, 不满足就回 pane)。
 *  auto = 后端有一次性 (-p) 模式就 oneshot, 否则 pane; 显式 oneshot 而后端没有 = 回 pane 并带一句告警
 *  (不然每条人话都「失败 → 转 host」, 实际全转 host)。warn 只在这种配置错位时有。 */
export const judgePerceiveMode = (cfg: PerceiveModeCfg, backend: { name: string; hasOneShot: boolean }): { mode: "oneshot" | "pane"; warn?: string } =>
  cfg === "pane" ? { mode: "pane" }
  : backend.hasOneShot ? { mode: "oneshot" }
  : cfg === "oneshot" ? { mode: "pane", warn: `wrc.channel.monitor.mode=oneshot 但后端 ${backend.name} 没有一次性 (-p) 模式, perceptron 回常驻 pane 模式` }
  : { mode: "pane" };

// ── 设置隔离的连续失败告警 (纯判定 + 小状态机) ────────────────────────────
// isolateSettings 给 claude 加了 `--setting-sources project`: 若用户把 API 地址 / key / apiKeyHelper 放在
// ~/.claude/settings.json, 隔离之后判决会一直连不上, 表现只是每条人话都「失败 → 转 host」。单次失败看不出来,
// 连续 N 次才值得提醒 (一段连续失败只告一次, 成功一次清零并重新武装)。

/** 隔离是否实际生效: 只有 claude 后端且开关开着才会带 `--setting-sources` (其余后端不加, 见 daemon/index.ts)。 */
export const isolationActive = (backendName: string, isolateSettings: boolean): boolean => backendName === "claude" && isolateSettings;

export const SETTINGS_HINT = "isolateSettings 开着, 若 API 地址 / key / apiKeyHelper 在 ~/.claude/settings.json 请关掉 (wrc.channel.monitor.isolateSettings=false)";
export const STREAK_WARN_AT = 3;

export interface FailStreak { fails: number; warned: boolean }
export const FRESH_STREAK: FailStreak = { fails: 0, warned: false };

/** 记一次判决结果: ok = 调用走通 (含判决被拒, 那是账本状态问题, 不是设置问题) → 清零并重新武装;
 *  失败 → 计数 +1, 连续达 `at` 且 `armed` (隔离实际生效) 且这段还没告过 → warn。
 *  armed=false 时不标记「已告」: 之后若开了隔离、失败仍在继续, 下一次失败就会告。 */
export const stepStreak = (s: FailStreak, ok: boolean, armed: boolean, at: number = STREAK_WARN_AT): { next: FailStreak; warn: boolean } => {
  if (ok) return { next: FRESH_STREAK, warn: false };
  const fails = s.fails + 1;
  const warn = armed && !s.warned && fails >= at;
  return { next: { fails, warned: s.warned || warn }, warn };
};
