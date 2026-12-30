// svr 热更新: 常驻 supervisor (index.ts) 与可热换的请求处理模块 (app.ts) 共享的类型与状态。
// 这里的对象跨热重载存活 —— 已推送的详情/快照、SSE 订阅的 store 都不会因为换代码丢掉。
import type { DetailStore } from "../shared/detail-store.js";
import type { WorldFacts } from "../shared/world.js";

export interface SvrArgs {
  host: string;
  port: number;
  /** 首选口被占时往上再试几个 (见 shared/ports.ts)。 */
  portSpan: number;
  stateDir: string;
  /** daemon 的 room 账本目录 (只读)。同机部署时 svr 直接读它, 远端浏览器才点得开 room 历史。 */
  roomsDir: string;
  /** daemon 的统计目录 (只读); 缺省跟着 daemon.stateDir。 */
  statsDir: string;
  /** 同机 daemon 的控制 socket (chat 的 web 写入口原样转给它; 缺省按配置里 daemon 的 stateDir 推, 见 shared/daemon-addr.ts)。 */
  daemonSock: string;
  tokenFile: string;
  token?: string;
  logLevel: string;
}

/** 一份快照从推来到失效的窗口。daemon 每 30s 推一次, 给足三次重试的余量 —— 宁可
 *  多显示两分钟略陈的忙闲, 也好过一次网络抖动就把整张名册抹成「缺席」。 */
export const FACTS_TTL_MS = 150_000;

export interface FactsEntry {
  at: number;
  facts: WorldFacts;
  roomsDir?: string;
  statsDir?: string;
}

/** 跨热重载存活的状态: 详情 store (含 SSE 订阅) / 快照表 / 合并缓存。 */
export interface SvrState {
  store: DetailStore;
  factsBySource: Map<string, FactsEntry>;
  factsPath: string;
  mergeMemo: Map<string, { parts: readonly WorldFacts[]; out: WorldFacts }>;
}
