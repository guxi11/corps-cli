import type { Logger } from "pino";
import type { RenderItem } from "./transcript.js";
import type { AttachState } from "./types.js";

/** 会话事件 (设计 §2.3, 步骤 4b)。今天 `onItem` / `onTurnEnd` / `onSpawn` / `onContextCut` 各写各的回调口, 这里收成一条类型化事件流:
 *  只有一个有序数组, 没有优先级 / 异步 / 否决权 / 动态装卸 —— 顺序就是契约 (`turns` 必须先于 `presenter`)。
 *
 *  - `item`: tail 归一化后的一个转录条目 (已过 touch 与新 pane 的静默门: 静默期的条目根本不发)。`a` 是发出它的绑定。
 *  - `turn-end`: 一轮真的结束了 (硬信号; soft 的由软收口确认后才算)。由 presenter 在收口那一刻发出 (它知道这条 turn_end 是否落在一个活跃 turn 上),
 *    所以 `turn-end` 是 `item` 派发的**嵌套**派发: 同步、原地、次序同旧的 `deps.onTurnEnd?.(target)`。
 *  - `context-cut`: /clear 或压缩把上下文截断了。
 *  - `spawned`: 一个新 pane 落了地 (newSession / 克隆)。 */
export type SessionEvent =
  | { kind: "item"; a: AttachState; item: RenderItem }
  | { kind: "turn-end"; target: string }
  | { kind: "context-cut"; target: string; cut: "clear" | "compact" }
  | { kind: "spawned" };

export interface SessionObserver {
  readonly name: string;
  /** 同步、不抛 (派发方包 try/catch: 一个订阅方坏了不影响别的)。 */
  on(e: SessionEvent): void;
}

export interface SessionEvents {
  /** 追加一个订阅方: 派发顺序 = 注册顺序。 */
  add(o: SessionObserver): void;
  emit(e: SessionEvent): void;
}

export const createSessionEvents = (log: Pick<Logger, "warn">): SessionEvents => {
  const observers: SessionObserver[] = [];
  return {
    add: (o) => { observers.push(o); },
    emit: (e) => {
      for (const o of observers) {
        try { o.on(e); } catch (err) { log.warn({ observer: o.name, kind: e.kind, err: (err as Error).message }, "session observer threw"); }
      }
    },
  };
};
