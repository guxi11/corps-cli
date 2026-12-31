// svr 热更新: 常驻 supervisor (index.ts) 与可热换的请求处理模块 (app.ts) 共享的类型与状态。
// 这里的对象跨热重载存活 —— 已推送的详情/快照、SSE 订阅的 store 都不会因为换代码丢掉。
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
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
  /** 已升级 (WebSocket) 的连接: supervisor 收进来、关机时自己关 —— server.closeAllConnections 管不到升级后的 socket。 */
  upgraded: Set<Duplex>;
  /** 热载模块自己的跨代状态 (节点链路表 / nonce 表 / 定时器 …), 键与内容归模块所有, supervisor 不看。
   *  以后热载模块再加需要熬过重载的长连状态, 放这里就行, 不用再改 supervisor (改 supervisor = 重启 svr)。 */
  bag: Map<string, unknown>;
}

export type SvrRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
/** 热载模块 (app.ts 的 createApp) 交给 supervisor 的: **本身仍是请求函数** —— 还没重启的旧 supervisor 只会 `hot.value()(req, res)`,
 *  新 app 热载进旧 supervisor 也照常服务 (只是没有 upgrade); 新 supervisor 另读挂在函数上的 upgrade / shutdown (都可选, 回滚到老 app 也不崩)。 */
export type SvrHandler = SvrRequestHandler & {
  /** WebSocket 升级 (节点链路); 没有 = supervisor 回 404。 */
  upgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  /** 关机前收尾 (先给长连发关闭帧)。 */
  shutdown?: () => void;
};
