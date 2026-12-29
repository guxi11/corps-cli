// 人在不在终端前: 审批卡出卡前的「在场」判定 (approval.presenceHoldSec)。
// 纯解析 + 纯判定; tmux 调用在 daemon/mirror-bridge.ts (humanAtTerminal)。

/** `tmux display-message -p -t <pane>` 的格式串, 与 parsePaneView 配对 (空格分隔, session 名放最后)。 */
export const PANE_VIEW_FORMAT = "#{session_attached} #{window_active} #{pane_active} #{session_name}";
/** `tmux list-clients -t <session>` 的格式串: 每个 client 最后一次有键盘 / 鼠标活动的 epoch 秒。 */
export const CLIENT_ACTIVITY_FORMAT = "#{client_activity}";

export interface PaneView {
  /** attach 到该 pane 所在 session 的 client 数。 */
  attached: number;
  /** pane 所在 window 是它 session 的当前 window。 */
  windowActive: boolean;
  /** pane 是该 window 的当前 pane。 */
  paneActive: boolean;
  session: string;
}

export const parsePaneView = (out: string): PaneView | undefined => {
  const [a, w, p, ...rest] = out.trim().split(/\s+/);
  const attached = Number(a);
  if (!Number.isFinite(attached) || (w !== "0" && w !== "1") || (p !== "0" && p !== "1")) return undefined;
  return { attached, windowActive: w === "1", paneActive: p === "1", session: rest.join(" ") };
};

/** list-clients 输出里最近的一次活动 (epoch 秒); 没有 client / 读不出 = undefined。 */
export const latestClientActivity = (out: string): number | undefined => {
  const acts = out.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isFinite(n) && n > 0);
  return acts.length ? Math.max(...acts) : undefined;
};

/** 人在终端前 = 有 client attach、这个 pane 就是它屏幕上的当前 pane、且 withinSec 秒内有过操作。
 *  attach 着但人走开 → 活动时间戳过老 → 不算在场 (只会少延迟, 不会多挡卡); 读不出任何一项 = 不在场。 */
export const humanPresent = (view: PaneView | undefined, activitySec: number | undefined, nowSec: number, withinSec: number): boolean =>
  !!view && view.attached > 0 && view.windowActive && view.paneActive
  && activitySec !== undefined && nowSec - activitySec <= withinSec;

export type HoldEnd = "off" | "settled" | "away" | "elapsed";

/** 人在终端前就先别推手机: 最多等 holdSec 秒, 每 tickMs 复查一次 ——
 *  请求都已了结 (settled) / 人走开了 (present 变假或读不出) 就立刻返回, 其余等满。起手就不在场 = 一秒都不等。
 *  只决定「现在推不推」, 不碰请求本身: hook 的长轮询一直挂着, 等完照常发卡。 */
export const holdWhilePresent = async (o: {
  holdSec: number;
  present: () => Promise<boolean>;
  settled: () => boolean;
  sleep: (ms: number) => Promise<void>;
  tickMs?: number;
}): Promise<HoldEnd> => {
  if (!(o.holdSec > 0)) return "off";
  const tickMs = o.tickMs ?? 1000;
  const here = (): Promise<boolean> => o.present().catch(() => false);
  if (o.settled()) return "settled";
  if (!(await here())) return "away";
  for (let left = Math.ceil((o.holdSec * 1000) / tickMs); left > 0; left--) {
    await o.sleep(tickMs);
    if (o.settled()) return "settled";
    if (!(await here())) return "away";
  }
  return "elapsed";
};
