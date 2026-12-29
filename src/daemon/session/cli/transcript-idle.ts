// claude / codebuddy 的 `idleFromTranscript`: 转录能「确定闲了」才答 true, 其余一律 undefined。
// 只给得出闲, 从不答忙 —— 悬空的 tool_use 可能是上一个进程被杀时留下的 (startedAt 口径只有注册表有),
// 答 false 会把一个闲着的 pane 焊死成忙; 说不准就交给注册表 / pane 裁决, 判忙的一侧永远没有新误判面。
import { statSync } from "node:fs";
import { openToolUses, turnClosed } from "../../peers.js";

/** 转录最后一次落盘至少静默这么久才信「轮已终」: 轮终记录与下一条 user 行之间 (排队的消息 / 后台通知续轮) 有空窗。 */
export const TRANSCRIPT_QUIET_MS = 5_000;

export interface IdleEvidence {
  /** 注册表明说这个 pane 在忙 (整轮 busy, 含工具间隙): 转录再像闲也不翻案。 */
  registryBusy: boolean;
  /** 紧跟 assistant 正文的轮终记录 (`turnClosed`)。 */
  closed: boolean;
  /** 悬着的 tool_use 条数 (停在审批 / 工具在跑)。 */
  openTools: number;
  /** 转录距上次落盘的毫秒数。 */
  quietMs: number;
}

/** 纯判定: 四条证据全齐才是 true, 缺哪条都是 undefined (交还 pane / spinner)。 */
export const idleEvidence = (e: IdleEvidence): true | undefined =>
  !e.registryBusy && e.closed && e.openTools === 0 && e.quietMs >= TRANSCRIPT_QUIET_MS ? true : undefined;

/** 读盘接线: 读不到转录 (statSync 抛) = 没有证据。 */
export const idleFromTranscriptFile = (jsonlPath: string, registryBusy: boolean, now = Date.now()): true | undefined => {
  if (registryBusy) return undefined;
  let quietMs: number;
  try { quietMs = now - statSync(jsonlPath).mtimeMs; } catch { return undefined; }
  return idleEvidence({ registryBusy, closed: turnClosed(jsonlPath), openTools: openToolUses(jsonlPath).length, quietMs });
};
