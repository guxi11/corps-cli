import type { MirrorStore } from "../mirror-store.js";
import type { AttachState } from "./types.js";

/** 会话绑定表: 两张内存 Map + 落盘的 store。S9–S20 的各个子模块 (status / rebind / clear / reap …) 共享同一份, 不再各自攥着闭包变量。
 *  Same sessionId reattaches → replace. Same target with different sessionId → replace too (one WeCom chat can only show one mirror at a time). */
export interface SessionTable {
  readonly bySessionId: Map<string, AttachState>;
  readonly byTarget: Map<string, AttachState>;
  readonly store: MirrorStore;
}

export const createSessionTable = (store: MirrorStore): SessionTable => ({ bySessionId: new Map(), byTarget: new Map(), store });
