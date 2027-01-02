// svr 的请求处理逻辑 —— 由 index.ts 按热更新载入: 改代码 -> npm run build -> 下一次请求
// 自动用新实现, 不用重启进程 (见 hot.ts)。状态 (详情 store / 快照表 / 合并缓存) 由
// index.ts 持有并传进来, 换代码不丢数据、不断 SSE 订阅。
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "pino";
import { statSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "../shared/paths.js";
import type { DetailRecord } from "../shared/detail-store.js";
import { renderDetailPage, renderNotFound } from "../shared/detail-render.js";
import { createChatRoutes, chatRouteTable, HORIZON_MS } from "../shared/chat-http.js";
import { createLedgerReader } from "./room-reader.js";
import { openSeenLog } from "../shared/seen-log.js";
import { EMPTY_FACTS, type WorldFacts } from "../shared/world.js";
import { saveFacts } from "./facts-store.js";
import { stabilize } from "../shared/facts-stable.js";
import { createStatsReader } from "../shared/stats-store.js";
import { canonicalDir } from "../shared/instance-id.js";
import { forwardWeb, isMeRoute, isWebRoute } from "./web-forward.js";
import { createSvrAuthn } from "./view-auth.js";
import { createNodeLink } from "./node-link.js";
import { hubKeyFileOf, loadOrCreateHubKey, type HubKey } from "../shared/link-crypto.js";
import { compileAllowFrom, nodeLinkGate } from "../shared/node-link.js";
import { loadConfig } from "../shared/config.js";
import { createGitCommitReader } from "../shared/git-show.js";
import { FACTS_TTL_MS, type SvrArgs, type SvrHandler, type SvrState } from "./runtime.js";

export interface AppDeps {
  args: SvrArgs;
  log: Logger;
  token: string;
  state: SvrState;
}

export type { SvrHandler, SvrRequestHandler } from "./runtime.js";

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};

/** roomsDir: 推送方 daemon 的账本目录 (规范路径) —— 与本 svr 读的那份对上, 才把本地账本给它的票据用。 */
interface FactsPush { source: string; facts: WorldFacts; roomsDir?: string; statsDir?: string }

const isFactsPush = (v: unknown): v is FactsPush => {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  const f = r.facts as Record<string, unknown> | undefined;
  if (typeof r.source !== "string" || !r.source || !f) return false;
  return Array.isArray(f.wizards) && Array.isArray(f.plans) && Array.isArray(f.schedules) && !!f.chatNames;
};

/** 几台 daemon 的快照合成一份世界。同一个 key 只可能由它所属的那台机器推出来,
 *  所以合并就是拼接 + 去重 (后来的覆盖, 顺带把同一台机器的重推收敛掉)。 */
const mergeFacts = (fresh: readonly FactsPush[]): WorldFacts => {
  const uniq = <T>(xs: readonly T[], key: (x: T) => string): T[] =>
    [...xs.reduce((m, x) => m.set(key(x), x), new Map<string, T>()).values()];
  return {
    wizards: uniq(fresh.flatMap((p) => [...p.facts.wizards]), (w) => w.target),
    plans: [],
    schedules: uniq(fresh.flatMap((p) => [...p.facts.schedules]), (x) => x.id),
    chatNames: Object.assign({}, ...fresh.map((p) => p.facts.chatNames)) as Record<string, string>,
    // 人名 / 微信 / room 账本快照 / 名字表 / 类表 —— 合并时被整个丢掉就等于远端没有这些面。
    ...(fresh.some((p) => p.facts.humanNames) ? { humanNames: Object.assign({}, ...fresh.map((p) => p.facts.humanNames ?? {})) } : {}),
    ...(fresh.some((p) => p.facts.nameAliases) ? { nameAliases: Object.assign({}, ...fresh.map((p) => p.facts.nameAliases ?? {})) } : {}),
    ...(fresh.some((p) => p.facts.weixin?.length) ? { weixin: uniq(fresh.flatMap((p) => [...(p.facts.weixin ?? [])]), (x) => x.base) } : {}),
    // room 快照按 id 去重: 同一个 room 只可能由它所在的那台机器推出来。
    ...(fresh.some((p) => p.facts.rooms?.length) ? { rooms: uniq(fresh.flatMap((p) => [...(p.facts.rooms ?? [])]), (r) => r.id) } : {}),
    ...(fresh.some((p) => p.facts.names) ? { names: Object.assign({}, ...fresh.map((p) => p.facts.names ?? {})) } : {}),
    // 催办阈值: 看板的「已超时」口径; 多台 daemon 合并时取最后一台的 (票据带 src 时本来就只有一份)。
    ...(fresh.some((p) => p.facts.overdueMin) ? { overdueMin: fresh.flatMap((p) => (p.facts.overdueMin ? [p.facts.overdueMin] : [])).at(-1)! } : {}),
    ...(fresh.some((p) => p.facts.classes?.length) ? { classes: uniq(fresh.flatMap((p) => [...(p.facts.classes ?? [])]), (c) => c.id) } : {}),
  };
};

const isDetailRecord = (v: unknown): v is DetailRecord => {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return false;
  if (r.kind !== "tool" && r.kind !== "approval" && r.kind !== "turn" && r.kind !== "mark" && r.kind !== "post" && r.kind !== "chat" && r.kind !== "charter" && r.kind !== "perceive") return false;
  if (typeof r.createdAt !== "number") return false;
  return true;
};

/** svr.nodeLink 来源闸配置现读 (5s 缓存): 热配置, 改了不用重启 svr。读不到配置 = 缺省 (只收本机)。
 *  public 的旧名 allowRemote 读侧照认。allowFrom 的坏条目每个只 warn 一次 (每一代模块)。 */
const nodeGateReader = (log: Logger): { isPublic: () => boolean; allowFrom: () => readonly string[] } => {
  let at = 0;
  let v: { public: boolean; allowFrom: readonly string[] } = { public: false, allowFrom: [] };
  const warned = new Set<string>();
  const read = () => {
    if (Date.now() - at > 5_000) {
      at = Date.now();
      try { v = nodeLinkGate(loadConfig().config.svr.nodeLink); } catch { v = { public: false, allowFrom: [] }; }
      const bad = compileAllowFrom(v.allowFrom).bad.filter((x) => !warned.has(x));
      bad.forEach((x) => warned.add(x));
      if (bad.length) log.warn({ bad }, "svr.nodeLink.allowFrom: ignoring malformed CIDR entries");
    }
    return v;
  };
  return { isPublic: () => read().public, allowFrom: () => read().allowFrom };
};

/** 中枢静态钥 (<daemon stateDir>/hub-link-key, 与 daemon 同一个文件; 没有就建): 文件 mtime 变了就重读 (删钥轮换后 svr 跟上 daemon
 *  新发的指纹, 不用等热载); 读不到 = undefined, warn 每分钟至多一次 (public 下 v2 握手没认证就能触发它)。 */
const hubKeyReader = (log: Logger): (() => HubKey | undefined) => {
  let stateDir: string | undefined;
  let k: HubKey | undefined;
  let seen = -1;
  let warnedAt = -Infinity;
  const warn = (msg: string): void => {
    if (Date.now() - warnedAt < 60_000) return;
    warnedAt = Date.now();
    log.warn(msg);
  };
  const mtimeOf = (file: string): number => { try { return statSync(file).mtimeMs; } catch { return -2; } };
  return () => {
    try { stateDir ??= loadConfig().config.daemon.stateDir; } catch (e) { warn(`node link: 读不到配置, 找不到中枢钥: ${(e as Error).message}`); return undefined; }
    const file = hubKeyFileOf(stateDir);
    if (k && mtimeOf(file) === seen) return k;
    try { k = loadOrCreateHubKey(stateDir, warn); seen = mtimeOf(file); } catch (e) { k = undefined; warn(`node link: 中枢钥 hub-link-key 读不到: ${(e as Error).message}`); }
    return k;
  };
};

export const createApp = ({ args, log, token, state }: AppDeps): SvrHandler => {
  const { store, factsBySource, factsPath, mergeMemo } = state;
  const stateDir = expandHome(args.stateDir);
  // src = 票据的来源 daemon: 只给它自己那一份 (没推过 / 过期了 = 缺席, 不拿别的 daemon 的名册顶上 ——
  // 同机多 daemon 的 target / room id / 名字可能相同, 合并会互相覆盖)。没有 src 的票据 (旧 daemon 签的) 看合并视图。
  const currentFacts = (src?: string): WorldFacts => {
    const cut = Date.now() - FACTS_TTL_MS;
    for (const [k] of [...factsBySource].filter(([, v]) => v.at <= cut)) factsBySource.delete(k);
    const fresh = [...factsBySource].filter(([k]) => !src || k === src);
    if (!fresh.length) return EMPTY_FACTS;
    // 合并结果按各来源快照的对象身份缓存 (见下: 推送内容没变就沿用旧对象): 同一份输入不再每个请求拼一遍新对象,
    // /api/world 的整包缓存才认得出「没变」。
    const parts = fresh.map(([, v]) => v.facts);
    const memo = mergeMemo.get(src ?? "");
    if (memo && memo.parts.length === parts.length && parts.every((p, i) => p === memo.parts[i])) return memo.out;
    const out = mergeFacts(fresh.map(([source, v]) => ({ source, facts: v.facts })));
    mergeMemo.set(src ?? "", { parts, out });
    return out;
  };
  // Chat 视图 (SPA + JSON API + SSE) 与 daemon 完全同源 —— svr 侧的记录是 POST /d
  // 推过来的, store.subscribe 一样会触发, 所以远端浏览也是实时的。
  // 已读记录与消息同住 stateDir, 留到视界为止 (再早的话页面上已经看不到)。
  const roomsDir = expandHome(args.roomsDir);
  // 本地账本归谁: 报来的 roomsDir 与它相同的那个来源。还没有任何来源报过 (旧 daemon / 刚重启) 时谁都给 —— 单 daemon 的老行为。
  const ledgerHome = canonicalDir(roomsDir);
  const ledgerServes = (src: string | undefined): boolean => {
    const owners = [...factsBySource].filter(([, v]) => v.roomsDir).map(([k, v]) => [k, v.roomsDir === ledgerHome] as const);
    return !src || !owners.length || owners.some(([k, mine]) => k === src && mine);
  };
  // 统计目录的归属照账本那一套: 报来的 statsDir 与本地读的相同的来源才能读; 没有来源报过 = 谁都给 (单 daemon 的老行为)。
  const statsHome = canonicalDir(expandHome(args.statsDir));
  const statsServes = (src: string | undefined): boolean => {
    const owners = [...factsBySource].filter(([, v]) => v.statsDir).map(([k, v]) => [k, v.statsDir === statsHome] as const);
    return !src || !owners.length || owners.some(([k, mine]) => k === src && mine);
  };
  const statsReader = createStatsReader(expandHome(args.statsDir), { serves: statsServes });
  // 读路由的登录人问 daemon (会话表只在它那儿); 问不到 = 401。
  const chatRoutes = createChatRoutes(store, currentFacts, openSeenLog(join(stateDir, "seen.json"), HORIZON_MS), createLedgerReader(roomsDir, ledgerServes), undefined, statsReader, undefined, { authn: createSvrAuthn(expandHome(args.daemonSock)) }, undefined, createGitCommitReader());
  const chat = chatRouteTable(chatRoutes);
  // 节点链路 (WS 升级 + redeem 转发); 跨代状态在 state.bag。
  // 旧 supervisor (升级前那一版, 还没重启) 给的 state 没有 bag: 就地补一个 —— 否则 createApp 抛错, 热载会一直停在上一代。
  const bag = state.bag ?? ((state as { bag?: Map<string, unknown> }).bag = new Map());
  const nodeLog = log.child({ mod: "node-link" });
  const nodeLink = createNodeLink({ log: nodeLog, bag, daemonSock: expandHome(args.daemonSock), ...nodeGateReader(nodeLog), hubKey: hubKeyReader(nodeLog) });

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host || "localhost"}`);
    try {
      if (req.method === "GET" && url.pathname === "/healthz") {
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/node/redeem") { await nodeLink.redeem(req, res); return; }
      if (req.method === "GET" && url.pathname === "/node/hubkey") { nodeLink.hubkey(req, res); return; }
      // chat 的 web 写入口: 原样转给同机 daemon (鉴权全在 daemon), svr 不碰。
      if (isWebRoute(req.method, url.pathname) || isMeRoute(req.method, url.pathname)) { await forwardWeb(req, res, expandHome(args.daemonSock)); return; }
      const chatHandler = chat[`${req.method ?? "GET"} ${url.pathname}`];
      if (chatHandler) { chatHandler(req, res, url); return; }
      if (req.method === "GET" && url.pathname === "/detail") {
        const id = url.searchParams.get("id") ?? "";
        if (!id) {
          res.statusCode = 400;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end("missing ?id=");
          return;
        }
        const gate = await chatRoutes.canView(req, url);
        if (!gate.ok) {
          res.statusCode = gate.status;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end(gate.error);
          return;
        }
        const rec = store.get(id);
        if (!rec) {
          res.statusCode = 404;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(renderNotFound(id));
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.end(renderDetailPage(rec));
        return;
      }
      if (req.method === "POST" && url.pathname === "/w") {
        const auth = req.headers.authorization ?? "";
        if (!auth.startsWith("Bearer ") || auth.slice(7) !== token) {
          json(res, 401, { ok: false, error: "unauthorized" });
          return;
        }
        const body = await readBody(req);
        let parsed: unknown;
        try { parsed = JSON.parse(body.toString("utf8")); }
        catch { json(res, 400, { ok: false, error: "invalid json" }); return; }
        if (!isFactsPush(parsed)) { json(res, 400, { ok: false, error: "invalid world facts" }); return; }
        // 内容与上一份相同就沿用旧对象 (只刷新 at): 下游缓存按对象身份认「没变」。
        factsBySource.set(parsed.source, { at: Date.now(), facts: stabilize(factsBySource.get(parsed.source)?.facts, parsed.facts), ...(typeof parsed.roomsDir === "string" && parsed.roomsDir ? { roomsDir: parsed.roomsDir } : {}), ...(typeof parsed.statsDir === "string" && parsed.statsDir ? { statsDir: parsed.statsDir } : {}) });
        try { saveFacts(factsPath, factsBySource); }
        catch (e) { log.warn({ err: (e as Error).message }, "persist world facts failed"); }
        log.debug({ source: parsed.source, wizards: parsed.facts.wizards.length }, "world facts stored");
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/d") {
        const auth = req.headers.authorization ?? "";
        if (!auth.startsWith("Bearer ") || auth.slice(7) !== token) {
          json(res, 401, { ok: false, error: "unauthorized" });
          return;
        }
        const body = await readBody(req);
        let parsed: unknown;
        try { parsed = JSON.parse(body.toString("utf8")); }
        catch { json(res, 400, { ok: false, error: "invalid json" }); return; }
        if (!isDetailRecord(parsed)) {
          json(res, 400, { ok: false, error: "invalid detail record" });
          return;
        }
        store.put(parsed);
        log.debug({ id: parsed.id, kind: parsed.kind }, "record stored");
        json(res, 200, { ok: true, id: parsed.id });
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    } catch (e) {
      // 客户端读到一半断开 (push 超时 / 浏览器关页) 是常态不是故障: 降成 debug, 免得真错误被一天 8 万行淹掉。
      const aborted = (e as Error).message === "aborted";
      (aborted ? log.debug : log.error).call(log, { err: (e as Error).message, method: req.method, path: req.url?.split("?")[0] }, aborted ? "client aborted" : "handler failed");
      try { json(res, 500, { ok: false, error: (e as Error).message }); } catch { /* ignore */ }
    }
  };
  return Object.assign(handle, { upgrade: nodeLink.upgrade, shutdown: nodeLink.shutdown });
};
