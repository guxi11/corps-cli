// rolepage「我」面板的读模型 (设计: docs/design/me-panel.md)。
// 把画像目录 <memoryRoot>/users/<meUser(uid)>/ 里的 profile.md / candidates.jsonl / decisions.jsonl / state.json 折成一份只读 JSON。
// 折叠是纯函数 (meViewOf); 盘上读口 (createMeReader) 只管读文件, 不写、不建目录 —— 写是 cli/me-shadow.ts 的事。
// 数字口径全部复用 me-shadow.ts (statsOf / parseRules / shadowEnd): 面板与 CLI 报告同一份算法, 前端不重算。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { meUser } from "./user-id.js";
import {
  parseRules, shadowEnd, statsOf,
  type Candidate, type CandStatus, type DecisionRow, type Outcome, type Prediction, type ShadowState, type Stats,
} from "./me-shadow.js";

export const ME_ROWS_MAX = 60;

export interface MeRule {
  id: string; situation: string; choice: string; scope: string; tier: string; evidence: string[];
  /** 命中 / 推翻: 只来自 state.json ruleStats (P0 为空 → undefined, 前端写「—」)。 */
  hit?: number; overturned?: number;
  /** 解析不出格式的行原样给 (人手写的规则不一定守格式)。 */
  raw?: string;
}
export interface MeCand { id: string; at: number; situation: string; choice: string; scope: string; status: CandStatus; evidence: string[]; briefedAt?: number }
export type MeVerdict = "agree" | "partial" | "opposite" | "unclear" | "lapsed" | "waiting";
export interface MeRow {
  key: string; /** 开账的那条消息 id (key = `<id>@<human>`)。 */ msg: string; room: string; at: number;
  cls: string; rule?: string; prediction: string; basis?: string;
  verdict: MeVerdict; actual?: string; actualAt?: number; affirm?: boolean; note?: string;
}
export interface MeView {
  /** 画像目录在不在 (没 install 影子期 = false, 面板写怎么开)。 */
  has: boolean;
  shadow?: { start: number; end: number; hours: number; phase: "running" | "ended"; distilledAt?: number; reportedAt?: number };
  stats: Stats;
  rules: MeRule[];
  candidates: MeCand[];
  rows: MeRow[];
  rowsTotal: number;
}

export interface MeFiles { profile: string; candidates: readonly Candidate[]; decisions: readonly DecisionRow[]; state?: ShadowState }

const FIELD = /^(情境|选择|范围|档位|证据):\s*(.*)$/;
/** `- R1 · 情境: … · 选择: … · 范围: … · 档位: 建议 · 证据: a,b` → 字段; 缺字段不报错 (人手改过), 全认不出就带 raw。 */
export const ruleOfLine = (id: string, line: string, stat?: { hit: number; overturned: number }): MeRule => {
  const f = Object.fromEntries(line.replace(/^\s*[-*]\s*R\d+\s*·?\s*/, "").split(" · ").flatMap((p) => { const m = FIELD.exec(p.trim()); return m ? [[m[1]!, m[2]!] as const] : []; }));
  const ok = !!(f["情境"] || f["选择"]);
  return {
    id, situation: f["情境"] ?? "", choice: f["选择"] ?? "", scope: f["范围"] ?? "", tier: f["档位"] ?? "",
    evidence: (f["证据"] ?? "").split(/[,，\s]+/).filter(Boolean),
    ...(stat ? { hit: stat.hit, overturned: stat.overturned } : {}),
    ...(ok ? {} : { raw: line.trim() }),
  };
};

/** candidates.jsonl 是只追加的快照流: 同 id 后写的赢。 */
export const latestCands = (rows: readonly Candidate[]): Candidate[] =>
  [...rows.reduce((m, c) => m.set(c.id, c), new Map<string, Candidate>()).values()];

const rowOf = (p: Prediction, o: Outcome | undefined): MeRow => ({
  key: p.key, msg: p.key.split("@")[0] ?? p.key, room: p.room, at: p.at, cls: p.cls,
  ...(p.rule ? { rule: p.rule } : {}), prediction: p.prediction, ...(p.basis ? { basis: p.basis } : {}),
  verdict: o ? o.verdict : "waiting",
  ...(o ? { actual: o.actual, actualAt: o.at, affirm: o.affirm, ...(o.note ? { note: o.note } : {}) } : {}),
});

export const meViewOf = (f: MeFiles, now: number = Date.now()): MeView => {
  const outs = new Map(f.decisions.filter((r): r is Outcome => r.t === "outcome").map((o) => [o.key, o] as const));
  const preds = f.decisions.filter((r): r is Prediction => r.t === "predict");
  const rows = preds.map((p) => rowOf(p, outs.get(p.key))).sort((a, b) => b.at - a.at);
  const st = f.state?.ruleStats ?? {};
  return {
    has: true,
    ...(f.state ? { shadow: { start: f.state.start, end: shadowEnd(f.state), hours: f.state.hours, phase: now < shadowEnd(f.state) ? "running" as const : "ended" as const, ...(f.state.distilledAt ? { distilledAt: f.state.distilledAt } : {}), ...(f.state.reportedAt ? { reportedAt: f.state.reportedAt } : {}) } } : {}),
    stats: statsOf(f.decisions),
    rules: parseRules(f.profile).map((r) => ruleOfLine(r.id, r.line, st[r.id])),
    candidates: latestCands(f.candidates).map((c) => ({
      id: c.id, at: c.at, situation: c.situation, choice: c.choice, scope: c.scope, status: c.status, evidence: c.evidence,
      ...(c.briefedAt ? { briefedAt: c.briefedAt } : {}),
    })),
    rows: rows.slice(0, ME_ROWS_MAX),
    rowsTotal: rows.length,
  };
};

export const emptyMeView = (): MeView => ({ has: false, stats: statsOf([]), rules: [], candidates: [], rows: [], rowsTotal: 0 });

// ── 盘上读口 ───────────────────────────────────────────────────────

const readText = (file: string): string => { try { return existsSync(file) ? readFileSync(file, "utf8") : ""; } catch { return ""; } };
const readJsonl = <T>(file: string): T[] =>
  readText(file).split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l) as T] : []; } catch { return []; } });
const readState = (file: string): ShadowState | undefined => { try { const t = readText(file); return t ? (JSON.parse(t) as ShadowState) : undefined; } catch { return undefined; } };

/** `usersDir` = `<memoryRoot>/users`。uid 经 meUser 编成目录名 (与 cli/me-shadow.ts 同一写法), 只会落在 usersDir 下: 编码结果不含 `/`。 */
export interface MeReader { read: (uid: string) => MeView }
export const createMeReader = (usersDir: string): MeReader => ({
  read: (uid) => {
    const dir = join(usersDir, meUser(uid));
    if (!existsSync(dir)) return emptyMeView();
    return meViewOf({
      profile: readText(join(dir, "profile.md")),
      candidates: readJsonl<Candidate>(join(dir, "candidates.jsonl")),
      decisions: readJsonl<DecisionRow>(join(dir, "decisions.jsonl")),
      state: readState(join(dir, "state.json")),
    });
  },
});
