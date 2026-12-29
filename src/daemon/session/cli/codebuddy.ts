// codebuddy: 转录 schema 另一套 (归一化在 shared/cli-backends.ts), 每条记录都是独立的 completed message,
// 没有硬轮终信号; 本地对话框不过 hook; 注册表没有 tmux 字段, 会话身份只能问它自己的控制端点。
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliBackend } from "../../../shared/cli-backends.js";
import { sleep } from "../../../shared/std.js";
import { liveSessionPids, sessionOfPid } from "../../corps-session.js";
import { panePidOf, psSnap, registeredPidUnder } from "../pane-io.js";
import type { AgentCli, AgentCliCaps, NativeClear } from "./types.js";
import { flatFindSession, flatSessionsIn, printResumePlan } from "./claude.js";
import { idleFromTranscriptFile } from "./transcript-idle.js";

const CAPS: AgentCliCaps = {
  // 中途叙述与终句同形, 只能靠静默期确认。实测叙述→function_call 间隔 4-8ms, 1s 已含 fs.watch
  // 抖动 / 落盘延迟余量。
  turnEndQuietMs: 1_000,
  modelRecord: "inline",
  hookBlindDialogs: true,
  charter: "first-message",
  // TUI 在 tmux 里收到 C-v 会先把 tmux buffer 同步进系统剪贴板, 冲掉刚写入的 PNG —— 只能 @<path> 文本提及。
  imageInput: "path-ref",
  nativeConfirm: "pressable",
  liveModelSwitch: true,
  forkClaim: "await-transcript",
  resumeByTranscript: true,
  hookReview: false,
};

/** codebuddy 交互进程的 remote-control 端口 (注册表 `sessions/<pid>.json` 里的 url)。
 *  注册行没有 tmux/status, 但它带每个进程自己的 HTTP 服务地址 —— 端口按 pid 一份,
 *  所以从端口问出来的答案能落到具体 pane 上。 */
const codebuddyEndpointOf = (homeDir: string, pid: number): string | undefined => {
  const row = sessionOfPid(homeDir, pid);
  return row?.endpoint ? row.endpoint.replace(/\/+$/u, "") : undefined;
};

/** 这个 codebuddy 进程此刻在写哪份转录 —— 只有它自己说得准。
 *  注册表的 sessionId 是进程启动时那一个, /clear 之后**不更新** (2026-10-28 实测 2.172.1:
 *  连清两次仍报最初那个 id), 所以一切拿注册表比对会话的做法对 codebuddy 都是错的。
 *  `GET /api/v1/sessions/live` (头 x-codebuddy-request 必须存在, 值随意) 才是每进程的真话:
 *  /clear 提交后约 1.2s 翻成新 sid, 同时同目录多出一份 `<newSid>.jsonl`。
 *  端点不答 / 这个版本没有这条路由 → undefined; 调用方据此拒绝清空, 绝不猜。 */
const codebuddyLiveSid = async (endpoint: string): Promise<string | undefined> => {
  try {
    const res = await fetch(`${endpoint}/api/v1/sessions/live`, {
      headers: { "x-codebuddy-request": "corps" },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return undefined;
    const body = await res.json() as { data?: { sessionId?: unknown } };
    const sid = body.data?.sessionId;
    return typeof sid === "string" && sid ? sid : undefined;
  } catch { return undefined; }
};

/** codebuddy 的原生 `/clear`: 注册表的 sid 在 /clear 之后永远停在进程启动时那一个、也没有 tmux 字段,
 *  「这个进程此刻在写哪份转录」只有它自己的控制端点能作证 —— 端点不在就核验不了, 不能清。 */
const codebuddyClear = (backend: CliBackend): NativeClear => ({
  statusCommand: false,
  // pane 还没起来 (睡着 / 还没 spawn): 没有进程可问, 也就没有结论可下 —— 交接自己会先把它叫醒,
  // 真正的判据在 begin 里 (那时端点已在)。
  support: async (a, paneAlive) => {
    if (!a.tmuxPane || !(await paneAlive(a.tmuxPane))) return { ok: true };
    const panePid = await panePidOf(a.tmuxPane);
    const ps = await psSnap();
    const pid = panePid ? registeredPidUnder(panePid, liveSessionPids(backend.homeDir), ps.kids) : undefined;
    if (!pid) return { ok: false, reason: "认不出 pane 里的 codebuddy 进程" };
    const endpoint = codebuddyEndpointOf(backend.homeDir, pid);
    if (!endpoint) return { ok: false, reason: "这个 codebuddy 进程没有本地控制端点 — 无法核验 /clear 是否完成" };
    const live = await codebuddyLiveSid(endpoint);
    if (!live) return { ok: false, reason: "codebuddy 的本地端点没有报出当前会话 — 无法核验 /clear 是否完成" };
    if (live !== a.sessionId) return { ok: false, reason: `pane 里跑的是会话 ${live}, 绑定的是 ${a.sessionId} — 原生切过会话, 拒绝凭错的现场清空` };
    return { ok: true };
  },
  // 进程还是那个进程 + 它自己报的会话仍是清空后那个 —— 注册表的 sid 不能拿来比对。
  verify: async (clear, panePid) => {
    const ps = await psSnap();
    if (registeredPidUnder(panePid, liveSessionPids(backend.homeDir), ps.kids) !== clear.pid) return false;
    const endpoint = codebuddyEndpointOf(backend.homeDir, clear.pid);
    return !!endpoint && await codebuddyLiveSid(endpoint) === clear.nextSid;
  },
  pidOnPane: async (_pane, root) => {
    const ps = await psSnap();
    return registeredPidUnder(root, liveSessionPids(backend.homeDir), ps.kids);
  },
  // 注册行的 sid 不可信, 进程证据只认「pane 的进程树里有注册过且活着的 pid」。
  evidencePid: async (_pane, panePid) => {
    const ps = await psSnap();
    return registeredPidUnder(panePid, liveSessionPids(backend.homeDir), ps.kids);
  },
  begin: async (_pane, pid) => {
    // 没有端点就没有完成核验 —— 一个按下去却认不出结果的 /clear 是纯破坏。
    const endpoint = codebuddyEndpointOf(backend.homeDir, pid);
    if (!endpoint) return { ok: false, reason: "codebuddy process endpoint unavailable; native /clear not verifiable; pane unchanged" };
    const live = (): Promise<string | undefined> => codebuddyLiveSid(endpoint);
    return {
      ok: true,
      currentSid: live,
      sameSession: async (sid) => await live() === sid,
      // 完成只有这个进程自己说得准: /clear 之后端点上的会话换成新的, 同目录同时多出一份 <newSid>.jsonl
      // (首条是人类行被 /clear 顶掉的那几条兄弟记录)。注册表在这里一个字都不会变 —— 别拿它当判据。
      settle: async (c) => {
        for (const end = Date.now() + 20_000; Date.now() < end; await sleep(250)) {
          if (!(await c.sameProcess())) return { ok: false, reason: "codebuddy CLI process changed during /clear" };
          const nextSid = await live();
          if (!nextSid || nextSid === c.tx().sid) continue;
          const nextPath = join(dirname(c.a.jsonlPath), `${nextSid}.jsonl`);
          // 绑定要 tail 的文件必须已经落盘; 还没写出来就接着等, 不先绑一个空壳。
          if (!existsSync(nextPath)) continue;
          if (c.claimedByOthers().has(nextSid)) return { ok: false, reason: "codebuddy native session belongs to another member" };
          if (c.tx().nextSid && c.tx().nextSid !== nextSid) return { ok: false, reason: "codebuddy native session changed after clear confirmation" };
          c.confirm(nextSid);
          if (c.a.sessionId !== nextSid) c.migrate(nextSid, nextPath);
          c.log.info({ target: c.target, pane: c.pane, pid: c.pid, panePid: c.panePid, oldSessionId: c.tx().sid, sessionId: nextSid, jsonlPath: nextPath }, "handoff: codebuddy native /clear confirmed by process endpoint");
          return { ok: true };
        }
        return { ok: false, reason: "codebuddy native /clear completion unconfirmed; original pane preserved, brief retained, no retry" };
      },
    };
  },
});

export const codebuddyCli = (backend: CliBackend): AgentCli => ({
  name: backend.name,
  backend,
  caps: CAPS,
  sessionsIn: (dir) => flatSessionsIn(dir),
  findSession: flatFindSession,
  headless: (spec) => printResumePlan(backend, spec),
  // 注册表没有 status (说不出忙): 全凭转录, 且只答「确定闲」; 说不准回落 pane / spinner。
  idleFromTranscript: (jsonlPath) => idleFromTranscriptFile(jsonlPath, false),
  idleFromTranscriptSoft: true,
  nativeClear: codebuddyClear(backend),
  paneIdentityMissing: "CodeBuddy pane hosts no live registered CLI process; refusing event injection before input exposure",
});
