// `corps audit errors [--since 7d] [--member <name>] [--self] [--all] [--json]`: 扫本机各成员的 transcript,
// 把 tool call 报错按「与 corps 有关」分类汇总 (纯核心在 shared/tool-errors.ts)。只读文件, 不要求 daemon 在跑:
// 会话 → 成员走 sid-trail.json (target → sids) + wizards.json (target → 名字); 认不出的会话按项目目录 / sid 标出处。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { loadConfig } from "../shared/config.js";
import { expandHome } from "../shared/paths.js";
import { createCorpsServer } from "../mcp/tools.js";
import { foldName } from "../daemon/wizard.js";
import { classify, errorsOfTranscript, groupErrors, renderErrorReport, type AuditRow } from "../shared/tool-errors.js";

const PROJECT_BASES = [".claude", ".claude-internal", ".codebuddy"].map((d) => join(homedir(), d, "projects"));

interface Opts { sinceMs: number; window: string; member?: string; self: boolean; all: boolean; json: boolean; }

const DUR = /^(\d+)([mhd])$/;
const UNIT: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** argv → 选项; 认不出的参数直接报错 (别静默当成成员名)。 */
export const parseErrorArgs = (argv: readonly string[]): Opts => {
  const o: Opts = { sinceMs: 7 * UNIT.d!, window: "近 7d", self: false, all: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--self") o.self = true;
    else if (a === "--all") o.all = true;
    else if (a === "--json") o.json = true;
    else if (a === "--since" || a === "--member") {
      const v = argv[++i];
      if (!v) throw new Error(`${a} 要带值`);
      if (a === "--member") o.member = v;
      else {
        const m = DUR.exec(v);
        if (!m) throw new Error(`--since 认不出 ${v} (写 30m / 12h / 7d)`);
        o.sinceMs = Number(m[1]) * UNIT[m[2]!]!;
        o.window = `近 ${v}`;
      }
    } else throw new Error(`认不出参数 ${a}`);
  }
  return o;
};

/** corps 工具短名全集 (现行 + 退役别名): 直接问工具面本身, 不另抄一份名单。 */
const corpsToolNames = (): Set<string> =>
  new Set(Object.keys((createCorpsServer({ face: "all", aliases: true }) as unknown as { _registeredTools: Record<string, unknown> })._registeredTools ?? {}));

const readJson = <T>(p: string, dflt: T): T => { try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return dflt; } };

/** sid → 成员名 (名字带 `.`); 认不出的不在表里。 */
const memberOfSid = (): Map<string, string> => {
  const mirror = loadConfig().config.wrc.mirror;
  const trail = readJson<Record<string, { sids?: string[] }>>(join(dirname(expandHome(mirror.attachmentsFile)), "sid-trail.json"), {});
  const wizards = readJson<Record<string, { target?: string; name?: string }>>(expandHome(mirror.wizardsFile), {});
  const nameOf = new Map(Object.values(wizards).filter((w) => w.target && w.name).map((w) => [w.target!, `.${w.name}`]));
  return new Map(Object.entries(trail).flatMap(([target, t]) => (t.sids ?? []).map((sid) => [sid, nameOf.get(target) ?? target] as const)));
};

interface Transcript { path: string; sid: string; sub: boolean; project: string; }

/** 各 CLI 项目目录下 mtime 在窗口内的 transcript (含 `<sid>/subagents/agent-*.jsonl`, 归到父 sid)。 */
const listTranscripts = (since: number): Transcript[] => {
  const fresh = (p: string): boolean => { try { return statSync(p).mtimeMs >= since; } catch { return false; } };
  const ls = (d: string): string[] => { try { return readdirSync(d); } catch { return []; } };
  return PROJECT_BASES.flatMap((base) => ls(base).flatMap((project) => {
    const dir = join(base, project);
    const mains = ls(dir).filter((f) => f.endsWith(".jsonl")).map((f) => ({ path: join(dir, f), sid: basename(f, ".jsonl"), sub: false, project }));
    const subs = ls(dir).filter((f) => !f.includes(".")).flatMap((sid) =>
      ls(join(dir, sid, "subagents")).filter((f) => f.endsWith(".jsonl")).map((f) => ({ path: join(dir, sid, "subagents", f), sid, sub: true, project })));
    return [...mains, ...subs].filter((t) => fresh(t.path));
  }));
};

export const runErrorAudit = (argv: readonly string[]): void => {
  const opts = parseErrorArgs(argv);
  const since = Date.now() - opts.sinceMs;
  const members = memberOfSid();
  const selfSid = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || "";
  if (opts.self && !selfSid) throw new Error("--self 要在成员会话里跑 (没有 CLAUDE_CODE_SESSION_ID)");
  const want = opts.member ? foldName(opts.member) : "";
  const keep = (t: Transcript): boolean =>
    opts.self ? t.sid === selfSid : want ? foldName(members.get(t.sid) ?? "") === want : true;
  const files = listTranscripts(since).filter(keep);
  const names = corpsToolNames();
  const rows: AuditRow[] = files.flatMap((t) => {
    let raw: string;
    try { raw = readFileSync(t.path, "utf8"); } catch { return []; }
    return errorsOfTranscript(raw, t.sid, t.sub)
      .filter((r) => r.ts >= since)
      .map((r) => ({ ...r, member: members.get(t.sid) ?? `${t.project}/${t.sid.slice(0, 8)}`, verdict: classify(r, names) }));
  });
  const groups = groupErrors(rows);
  const scope = opts.self ? `本会话 ${selfSid.slice(0, 8)}` : opts.member ? `成员 ${opts.member}` : "全部成员";
  if (opts.json) console.log(JSON.stringify({ window: opts.window, scope, files: files.length, groups: opts.all ? groups : groups.filter((g) => g.corps) }, null, 2));
  else console.log(renderErrorReport(groups, { window: opts.window, scope, files: files.length, all: opts.all }));
};
