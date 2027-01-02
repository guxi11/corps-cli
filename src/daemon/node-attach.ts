// 中枢侧的节点接入 (阶段 2 步骤 1, docs/design/multi-deploy-cochannel.md §8.4): `/attach` 入网码的签发 / 兑换,
// `<stateDir>/nodes.json` 节点登记, 以及给 svr / CLI 用的 `/node/*` 路由。纯判定在 shared/node-registry.ts 与 shared/web-auth.ts。
//
// 入网码与网页登录码是**两张表** (这里的 `codes` 与 daemon/web-chat.ts 的不是同一个变量), 码批上还带 purpose = "attach"
// —— 网页码兑不成入网, 入网码也登不了网页。码只在内存: daemon 重启即作废, 重发一次就行。
// 路由只挂在控制面 unix socket (视图口只挂 chatRouteTable, 其余 410), 由 index.ts 用 guarded (daemon token) 包住。
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type { Logger } from "pino";
import type { Config } from "../shared/config.js";
import { daemonSourceOf } from "../shared/instance-id.js";
import { allowFromOf } from "../shared/instance-policy.js";
import { LOCAL_CODE_NOTICE, attachReceipt } from "../shared/node-attach.js";
import { loadOrCreateHubKey } from "../shared/link-crypto.js";
import { MAX_FRAME } from "../shared/node-link.js";
import {
  EMPTY_NODES, keyLookup, normalizeLabel, normalizePubkey, parseNodes, registerNode, resolveNodeRef, revokeNode, serializeNodes,
  type NodeRecord, type NodeTable,
} from "../shared/node-registry.js";
import { expandHome } from "../shared/paths.js";
import { parseHelloSeatable, parseSeatDecline, parseSeatReq, type SeatDecline, type SeatReq, type SeatableEntry } from "../shared/node-seat.js";
import type { DeclineAnswer } from "./node-seat.js";
import { principalOf } from "../shared/principal.js";
import { principalOfHuman } from "../shared/user-id.js";
import {
  CODE_TTL_MS, EMPTY_LIMITS, clientIpOf, issueBatch, issuerKey, issuerOfPrincipal, judgeIssue, judgeRedeem, recordFailure, recordIssue,
  redeemCode, selfAllowed, shortCodeOf, showShort, voidAll, type AuthLimits, type CodeTable, type Issuer,
} from "../shared/web-auth.js";
import { isControlRequest, trustedPeerOf } from "../shared/web-forward.js";
import type { Handler } from "./http.js";

export interface NodeAttachDeps {
  cfg: () => Config;
  log: Logger;
  now?: () => number;
  rand?: (n: number) => Uint8Array;
  /** 给签发人的单聊发一句 (兑换失败熔断时告警 / 本机 /node/code 签发时知会); 缺省 = 不发。发不出由实现记日志。 */
  notify?: (to: Issuer, text: string) => void;
  /** 中枢处理一次 `seat.req` (步骤 3; 名册 / room / 准入都在 index.ts 接线)。缺省 = 不认 seat.req (回 unknown-type)。
   *  node = 登记表里的这个节点 (owner 以它为准, 不收节点自报)。 */
  seat?: (req: SeatReq, node: { nodeId: string; label: string; owner: string }) => SeatAnswer;
  /** seat.decline (§8.9-3 / s4; daemon/node-seat.ts createHubSeat.decline): 节点拒掉 / 交回座位。缺省 = 不认 (unknown-type)。
   *  回 undefined = 名册 / room 还没就绪 (回 not-ready retry, 节点留在队头重发)。 */
  decline?: (d: SeatDecline, node: { nodeId: string; label: string }) => DeclineAnswer | undefined;
  /** hello 的 ack 里带的「中枢视角的已入座」。缺省 = []。 */
  seatsOf?: (nodeId: string) => Array<{ uid: string; name: string; rooms: string[] }>;
  /** hello.seatable 预登记 (§8.9-1; daemon/node-seat.ts preregister)。缺省 = 不认 (ack 不带 seatable, 节点照旧)。 */
  preregister?: (entries: readonly SeatableEntry[], avoid: readonly string[], node: { nodeId: string; label: string; owner: string }) => Array<{ uid: string; name: string; renamed: boolean }>;
  /** 下行 (步骤 4; daemon/node-feed.ts): pull 挂起到有写入 / waitMs, seen 由中枢写 op。回的是不带 re 的回答帧。缺省 = 不认 (unknown-type)。 */
  feed?: () => { pull: (nodeId: string, f: Record<string, unknown>) => Promise<Record<string, unknown>>; seen: (nodeId: string, f: Record<string, unknown>) => Record<string, unknown> } | undefined;
  /** 上行 (步骤 5; daemon/node-write.ts): write 帧 → write.res / error (不带 re)。缺省 = 不认 (unknown-type)。 */
  write?: () => ((nodeId: string, f: Record<string, unknown>) => Record<string, unknown>) | undefined;
  /** 审批中转 (步骤 7; daemon/node-card.ts): card.send / card.pull / card.update → 回答帧 (不带 re)。缺省 = 不认 (unknown-type)。 */
  cards?: () => { send: NodeCardOp; pull: NodeCardOp; update: NodeCardOp } | undefined;
  /** 忙闲上报 (步骤 6 续; 附录 A.7): busy 帧 → ack (不带 re)。缺省 = 不认 (unknown-type)。 */
  busy?: (nodeId: string, f: Record<string, unknown>) => Record<string, unknown>;
  /** 节点已撤销 (步骤 8; revoke 路由与 detach 帧同一处调): 中枢清它的远端成员 (离座 / 收 duty / 删记录) 与忙闲快照。
   *  每次都调 (含 already) —— 实现须按数据幂等; 上一次半途失败时重复 revoke 能补完。 */
  revoked?: (nodeId: string) => void;
}
type NodeCardOp = (nodeId: string, f: Record<string, unknown>) => Promise<Record<string, unknown>>;
/** seat.res 的载荷 (不含 type / re / idem, frameRoute 补)。 */
export type SeatAnswer = { ok: true; uid: string; room: string; name: string; renamed: boolean } | { ok: false; uid: string; room: string; code: string; reason: string };

export type AttachIssue = { ok: true; short: string; expiresAt: number; text: string } | { ok: false; status: number; reason: string };

export interface NodeAttach {
  /** 签发入网码 (IM `/attach` 与 `POST /node/code` 共用; 单聊 / 群的判断在 IM 侧)。 */
  issue: (issuer: Issuer) => AttachIssue;
  /** 发码人是不是在 allowFrom (IM 侧先问它, 给出拒绝理由)。 */
  allowed: (issuer: Issuer) => boolean;
  hubId: string;
  /** 路由键 → handler (index.ts 逐个 guarded 后注册)。 */
  routes: Record<string, Handler>;
  /** 当前登记表 (测试 / status 用)。 */
  nodes: () => readonly NodeRecord[];
  /** `/status` 的 `nodes` 段: 登记数 + svr 报来的在线链路 (过了 LINKS_TTL_MS 没再报 = 不算在线)。 */
  statusView: () => { registered: number; revoked: number; links: LinkView[]; reportedAt: number | null };
}

/** svr 报来的一条在线链路 (`POST /node/links`)。 */
export interface LinkReport { nodeId: string; connId: string; remote: string; since: number; lastSeen: number }
export interface LinkView extends LinkReport { label: string; owner: string }
/** svr 每 15s 报一次快照; 三倍余量内没再报 = svr 走了, 链路一律当不在线。 */
const LINKS_TTL_MS = 45_000;

const MAX_BODY = 16 * 1024;
/** /node/frame 的体: 一帧 (≤ MAX_FRAME, write 的正文可能很长) + 外层 {nodeId, connId} 的余量。 */
const MAX_FRAME_BODY = MAX_FRAME + 4 * 1024;
const TRIP_ALERT_GAP_MS = 10 * 60_000;

const reply = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
};

const readJson = async (req: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown> | undefined> => {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) return undefined;
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch { return undefined; }
};

type Loaded = { table: NodeTable; broken?: string };

/** 读盘: 没有文件 = 空表; 读不懂 = broken (之后一律不写, 免得覆盖掉人能修的文件)。 */
const loadNodes = (file: string, log: Logger): Loaded => {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { table: EMPTY_NODES };
    return { table: EMPTY_NODES, broken: `读不了 ${file}: ${(e as Error).message}` };
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return { table: EMPTY_NODES, broken: `${file} 不是合法 JSON: ${(e as Error).message}` }; }
  const p = parseNodes(raw);
  if (!p.ok) return { table: EMPTY_NODES, broken: `${file}: ${p.reason}` };
  if (p.dropped) log.warn({ file, dropped: p.dropped }, "nodes: 有登记记录读不懂, 已忽略 (这些节点会被拒连)");
  return { table: p.table };
};

/** 原子写 0600: 同目录临时文件 → rename。 */
const writeNodes = (file: string, t: NodeTable): void => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, serializeNodes(t), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
};

export const nodesFileOf = (cfg: Pick<Config, "daemon">): string => join(expandHome(cfg.daemon.stateDir), "nodes.json");

const view = (n: NodeRecord) => ({
  nodeId: n.nodeId, label: n.label, owner: n.owner, pubkey: n.pubkey, attachedAt: n.attachedAt,
  ...(n.revokedAt !== undefined ? { revokedAt: n.revokedAt } : {}),
});

export const createNodeAttach = (deps: NodeAttachDeps): NodeAttach => {
  const now = deps.now ?? Date.now;
  const rand = deps.rand ?? ((n: number) => randomBytes(n));
  const file = nodesFileOf(deps.cfg());
  const hubId = daemonSourceOf(deps.cfg().daemon.stateDir);
  const loaded = loadNodes(file, deps.log);
  if (loaded.broken) deps.log.error({ file, reason: loaded.broken }, "nodes: 登记表读不懂 —— /node/* 停用 (不覆盖原文件); 修好文件后重启 daemon");
  let table = loaded.table;
  let codes: CodeTable = [];
  let limits: AuthLimits = EMPTY_LIMITS;
  const alertedAt = new Map<string, number>();
  let linkReport: { at: number; links: LinkReport[] } | undefined;

  const allowed = (i: Issuer): boolean => selfAllowed(i, allowFromOf(deps.cfg(), i.transport, i.account));
  /** 节点主人 = 发码人的规范 principal (principalOf 归一; owner-model 的比较两边都归一)。 */
  const ownerOf = (i: Issuer): string | undefined => principalOf(principalOfHuman(i.human));
  const hubBase = (): string => (deps.cfg().daemon.detailPublicBase || deps.cfg().daemon.detailRemoteBase || "").trim();
  /** 中枢钥指纹 (与 svr 同一个 <stateDir>/hub-link-key, 没有就建): 随码进回执。读不到 = 拒发 (带原因) —— 不带指纹的码会把人推去 TOFU。 */
  const hubFp = (): { ok: true; fp: string } | { ok: false; reason: string } => {
    try { return { ok: true, fp: loadOrCreateHubKey(deps.cfg().daemon.stateDir, (msg) => deps.log.warn(msg)).fp }; }
    catch (e) { deps.log.error({ err: (e as Error).message }, "nodes: 中枢钥 hub-link-key 读不出, 拒发入网码"); return { ok: false, reason: `中枢钥 (hub-link-key) 读不出, 暂不签发入网码: ${(e as Error).message}` }; }
  };

  const commit = (next: NodeTable): void => { writeNodes(file, next); table = next; };

  const issue = (issuer: Issuer): AttachIssue => {
    if (loaded.broken) return { ok: false, status: 503, reason: "节点登记表读不懂, 入网暂停 (见 daemon 日志)" };
    if (!allowed(issuer)) return { ok: false, status: 403, reason: "你不在放行名单 (allowFrom) 里, 不能签发入网码" };
    if (!ownerOf(issuer)) return { ok: false, status: 400, reason: `认不出签发人是谁: ${issuer.human}` };
    const fp = hubFp();
    if (!fp.ok) return { ok: false, status: 503, reason: fp.reason };
    const t = now();
    const g = judgeIssue(limits, issuer, t);
    if (!g.ok) return { ok: false, status: g.status, reason: g.reason };
    const short = shortCodeOf(rand(10));
    codes = issueBatch(codes, issuer, { short, long: "" }, t, CODE_TTL_MS, "attach");
    limits = recordIssue(limits, issuer, t);
    deps.log.info({ issuer: issuerKey(issuer) }, "nodes: 签发入网码");
    return { ok: true, short, expiresAt: t + CODE_TTL_MS, text: attachReceipt({ short, ttlMs: CODE_TTL_MS, hub: hubBase(), fp: fp.fp }) };
  };

  const header = (req: IncomingMessage, k: string): string | undefined => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : v; };
  const ipOf = (req: IncomingMessage): string =>
    clientIpOf(trustedPeerOf(isControlRequest(req), req.socket?.remoteAddress, (n) => header(req, n)), header(req, "x-forwarded-for"));
  const brokenReply = (res: ServerResponse): boolean => {
    if (!loaded.broken) return false;
    reply(res, 503, { ok: false, code: "registry-broken", reason: loaded.broken });
    return true;
  };

  // POST /node/code {as} — 本机签发 (corps CLI / 测试; IM 走 /attach)。as = 人的 principal, 必填 (没有缺省签发人: 主人要明说)。
  const codeRoute: Handler = async (req, res) => {
    const b = await readJson(req);
    const as = typeof b?.as === "string" ? b.as.trim() : "";
    const issuer = as ? issuerOfPrincipal(as) : undefined;
    if (!issuer) { reply(res, 400, { ok: false, reason: `as 要人的 principal (user:<id> / feishu:ou_… / wecom@<名>:<id>), 收到 ${as || "(空)"}` }); return; }
    const r = issue(issuer);
    if (!r.ok) { reply(res, r.status, { ok: false, reason: r.reason }); return; }
    // 本机签发不经 IM, 被署名的人并不知情: 给他单聊知会一句 (发不出由 notify 自己记日志, 不挡签发)。
    deps.notify?.(issuer, LOCAL_CODE_NOTICE);
    reply(res, 200, { ok: true, short: showShort(r.short), expiresAt: r.expiresAt, owner: ownerOf(issuer), text: r.text });
  };

  // POST /node/redeem {code, pubkey, label} → 登记并回 {nodeId, hubId, owner}。同一把钥匙再兑换 = 同一 nodeId, 码照样作废。
  const redeemRoute: Handler = async (req, res) => {
    if (brokenReply(res)) return;
    const t = now();
    const ip = ipOf(req);
    const gate = judgeRedeem(limits, ip, t);
    if (!gate.ok) { reply(res, 429, { ok: false, code: "rate-limited", reason: gate.reason, retryAfterMs: gate.retryAfterMs }); return; }
    const b = await readJson(req);
    // 请求本身不合形 (钥匙 / label) 先拒, 不碰码: 这不是猜码, 不计失败、不作废。
    const pubkey = normalizePubkey(b?.pubkey);
    const label = normalizeLabel(b?.label);
    if (!b || !pubkey) { reply(res, 400, { ok: false, code: "bad-request", reason: "pubkey 要 ed25519 raw 32 字节的 base64url" }); return; }
    if (label === undefined) { reply(res, 400, { ok: false, code: "bad-request", reason: "label 要 1..40 字、不含控制字符" }); return; }
    const red = redeemCode(codes, b.code, t, "attach");
    codes = red.table;
    const owner = red.ok && allowed(red.issuer) ? ownerOf(red.issuer) : undefined;
    if (!red.ok || !owner) {
      const f = recordFailure(limits, ip, t);
      limits = f.limits;
      if (f.tripped) {
        const v = voidAll(codes, t);
        codes = v.table;
        v.issuers.filter((i) => t - (alertedAt.get(issuerKey(i)) ?? -Infinity) >= TRIP_ALERT_GAP_MS).forEach((i) => {
          alertedAt.set(issuerKey(i), t);
          deps.notify?.(i, "⚠️ 入网码兑换失败过多, 已作废全部未使用的入网码。需要接入请重新发 /attach。");
        });
        deps.log.warn({ ip, voided: v.issuers.length }, "nodes: 入网码兑换失败超全局上限, 暂停兑换并作废全部未兑换的码");
      }
      reply(res, 401, { ok: false, code: "bad-code", reason: "入网码无效或已过期" }); // 错码 / 过期 / 已用 / 发码人已不在放行名单 不区分
      return;
    }
    const r = registerNode(table, { pubkey, owner, label }, t);
    if (!r.ok) { deps.log.warn({ code: r.code, owner }, `nodes: 兑换被拒 — ${r.reason}`); reply(res, 409, { ok: false, code: r.code, reason: r.reason }); return; }
    if (r.fresh) {
      try { commit(r.table); } catch (e) {
        deps.log.error({ file, err: (e as Error).message }, "nodes: 登记表写不进去");
        reply(res, 500, { ok: false, code: "write-failed", reason: `登记表写不进去: ${(e as Error).message}` });
        return;
      }
    }
    deps.log.info({ nodeId: r.record.nodeId, owner, label: r.record.label, fresh: r.fresh }, r.fresh ? "nodes: 新节点登记" : "nodes: 已登记的节点重新兑换 (幂等)");
    reply(res, 200, { ok: true, nodeId: r.record.nodeId, hubId, owner: r.record.owner, label: r.record.label, fresh: r.fresh });
  };

  // GET /node/key?id= — svr 握手验签查钥。未登记 404 / 已撤销 403, 各带 code (附录 A.1 拒连码)。
  const keyRoute: Handler = (_req, res, url) => {
    if (brokenReply(res)) return;
    const k = keyLookup(table, url.searchParams.get("id") ?? "");
    if (k.ok) { reply(res, 200, { ...k, hubId }); return; }
    reply(res, k.code === "revoked" ? 403 : 404, k);
  };

  const listRoute: Handler = (_req, res) => {
    if (brokenReply(res)) return;
    reply(res, 200, { ok: true, hubId, file, nodes: table.nodes.map(view) });
  };

  /** 撤销后的中枢清理 (两条路径同一个): 清理失败只记日志 —— 登记表已撤销, 链路照样拒, 再 revoke 一次可补。 */
  const onRevoked = (nodeId: string): void => {
    try { deps.revoked?.(nodeId); } catch (e) { deps.log.warn({ nodeId, err: (e as Error).message }, "nodes: 撤销后清理远端成员失败"); }
  };

  // POST /node/revoke {node} — nodeId 或 label。幂等: 已撤销的回 already。
  const revokeRoute: Handler = async (req, res) => {
    if (brokenReply(res)) return;
    const b = await readJson(req);
    const ref = typeof b?.node === "string" ? b.node.trim() : "";
    if (!ref) { reply(res, 400, { ok: false, reason: "node 要 nodeId 或 label" }); return; }
    const hit = resolveNodeRef(table, ref);
    if (!hit.ok) { reply(res, hit.code === "ambiguous" ? 409 : 404, hit); return; }
    const r = revokeNode(table, hit.record.nodeId, now())!;
    if (!r.already) {
      try { commit(r.table); } catch (e) {
        reply(res, 500, { ok: false, code: "write-failed", reason: `登记表写不进去: ${(e as Error).message}` });
        return;
      }
      deps.log.info({ nodeId: r.record.nodeId, label: r.record.label, owner: r.record.owner }, "nodes: 节点已撤销");
    }
    onRevoked(r.record.nodeId);
    reply(res, 200, { ok: true, node: view(r.record), already: r.already });
  };

  // POST /node/frame {nodeId, connId, frame} — svr 转来的业务帧 (握手已在 svr 验过; 这里只再认一遍节点仍有效)。
  // 回 {frames: [...]} (不带 seq, svr 编) 与可选 {close: {code, reason}}。认 hello / detach / seat.req / seat.decline / pull / seen / write / busy / card.send / card.pull / card.update, 其余回 unknown-type (连接不断)。
  const frameRoute: Handler = async (req, res) => {
    if (brokenReply(res)) return;
    const b = await readJson(req, MAX_FRAME_BODY);
    const nodeId = typeof b?.nodeId === "string" ? b.nodeId : "";
    const f = b?.frame as { type?: unknown; seq?: unknown } | undefined;
    const k = keyLookup(table, nodeId);
    if (!k.ok) { reply(res, k.code === "revoked" ? 403 : 404, k); return; }
    const re = typeof f?.seq === "number" ? f.seq : undefined;
    const type = typeof f?.type === "string" ? f.type : "";
    if (type === "hello") {
      deps.log.info({ nodeId, label: k.label, conn: b?.connId }, "nodes: 节点 hello");
      // seats: 中枢视角的已入座 (步骤 3 起有内容)。owner 只供显示, 节点不得据此授权。
      // seatable (§8.9-1): 节点带了才处理 (老节点不带 = 照旧); 先预登记再算 seats, ack 里的名字是同一拍的。
      const pre = deps.preregister ? parseHelloSeatable(f as Record<string, unknown>) : undefined;
      let seatable: ReturnType<NonNullable<NodeAttachDeps["preregister"]>> | undefined;
      try { seatable = pre ? deps.preregister!(pre.entries, pre.avoid, { nodeId, label: k.label, owner: k.owner }) : undefined; }
      catch (e) { deps.log.warn({ nodeId, err: (e as Error).message }, "nodes: 预登记失败, hello 照常 ack (不带 seatable)"); }
      reply(res, 200, { frames: [{ type: "ack", re, hubId, owner: k.owner, label: k.label, seats: deps.seatsOf?.(nodeId) ?? [], ...(seatable ? { seatable } : {}), hubTime: now() }] });
      return;
    }
    if (type === "detach") {
      // 节点主动退出 (`corps detach`): 经已验签的链路来的, 等同运营者 revoke 这个节点。
      const r = revokeNode(table, nodeId, now())!;
      if (!r.already) {
        try { commit(r.table); } catch (e) { reply(res, 500, { frames: [{ type: "error", re, code: "write-failed", reason: (e as Error).message, retry: true }] }); return; }
      }
      deps.log.info({ nodeId, label: k.label, owner: k.owner }, "nodes: 节点自行 detach, 已撤销");
      onRevoked(nodeId);
      reply(res, 200, { frames: [{ type: "ack", re }], close: { code: 1000, reason: "detached" } });
      return;
    }
    if (type === "seat.req" && deps.seat) {
      const fr = f as Record<string, unknown>;
      const idem = typeof fr.idem === "string" ? { idem: fr.idem } : {};
      const p = parseSeatReq(fr);
      const ans: SeatAnswer = p.ok
        ? deps.seat(p.req, { nodeId, label: k.label, owner: k.owner })
        : { ok: false, uid: String(fr.uid ?? ""), room: String(fr.room ?? ""), code: p.code, reason: p.reason };
      deps.log.info({ nodeId, label: k.label, uid: ans.uid, room: ans.room, ok: ans.ok, ...(ans.ok ? { name: ans.name, renamed: ans.renamed } : { code: ans.code, reason: ans.reason }) }, "nodes: seat.req");
      reply(res, 200, { frames: [{ type: "seat.res", re, ...idem, ...ans }] });
      return;
    }
    if (type === "seat.decline" && deps.decline) {
      // 上行队列来的 (带 idem, 重发同键): 幂等靠数据 —— 已不在座 / 记录已删回 already, 不再落行。失败码: not-yours / bad-request (不重试), write-failed / not-ready (重试)。
      const fr = f as Record<string, unknown>;
      const idem = typeof fr.idem === "string" ? { idem: fr.idem } : {};
      const p = parseSeatDecline(fr);
      const ans = p.ok ? deps.decline(p.d, { nodeId, label: k.label }) : undefined;
      const frame = !p.ok ? { type: "error", ...idem, code: p.code, reason: p.reason, retry: false }
        : !ans ? { type: "error", ...idem, code: "not-ready", reason: "中枢的名册 / room 还没就绪, 稍后重发", retry: true }
        : ans.ok ? { type: "ack", ...idem, ...ans } : { type: "error", ...idem, ...ans };
      deps.log.info({ nodeId, label: k.label, uid: fr.uid, room: fr.room, why: fr.why, type: frame.type, code: (frame as { code?: unknown }).code }, "nodes: seat.decline");
      reply(res, 200, { frames: [{ ...frame, re }] });
      return;
    }
    const feed = type === "pull" || type === "seen" ? deps.feed?.() : undefined;
    if (feed && type === "pull") {
      // 长轮询: 最多挂 waitMs (≤20s); svr 对 pull 放宽了 socket 超时 (frameTimeoutMs)。
      const ans = await feed.pull(nodeId, f as Record<string, unknown>);
      reply(res, 200, { frames: [{ ...ans, re }] });
      return;
    }
    if (feed && type === "seen") { reply(res, 200, { frames: [{ ...feed.seen(nodeId, f as Record<string, unknown>), re }] }); return; }
    if (type === "busy" && deps.busy) { reply(res, 200, { frames: [{ ...deps.busy(nodeId, f as Record<string, unknown>), re }] }); return; }
    // 审批中转: card.pull 是长轮询 (同 pull, svr 放宽了 socket 超时); card.send 等中枢发完卡才回 (回包带发没发出去)。
    const cards = type === "card.send" || type === "card.pull" || type === "card.update" ? deps.cards?.() : undefined;
    if (cards) {
      const op = type === "card.send" ? cards.send : type === "card.pull" ? cards.pull : cards.update;
      // 抛错不变成 HTTP 500: card.send 回 ok:false (节点据此把中转判为不可达, 审批不自动放行), 其余回可重试的 error。
      const ans = await op(nodeId, f as Record<string, unknown>).catch((e: unknown): Record<string, unknown> => {
        const reason = (e as Error)?.message ?? String(e);
        deps.log.warn({ nodeId, type, err: reason }, "nodes: card 帧处理失败");
        return type === "card.send" ? { type: "card.sent", ok: false, reason: `hub-error: ${reason}`, retryable: true } : { type: "error", code: "hub-error", reason, retry: true };
      });
      reply(res, 200, { frames: [{ ...ans, re }] });
      return;
    }
    const write = type === "write" ? deps.write?.() : undefined;
    if (write) { reply(res, 200, { frames: [{ ...write(nodeId, f as Record<string, unknown>), re }] }); return; }
    // 中枢认 write 但 room 块还没装好 (启动竞态): retry —— 节点留在队头稍后重发, 不当失败交给成员。
    if (type === "write" && deps.write) { reply(res, 200, { frames: [{ type: "error", re, idem: (f as Record<string, unknown>).idem, code: "not-ready", reason: "中枢的 room 还没就绪, 稍后重发", retry: true }] }); return; }
    reply(res, 200, { frames: [{ type: "error", re, code: "unknown-type", reason: `中枢不认识帧类型 ${type || "(空)"}`, retry: false }] });
  };

  // POST /node/links {links} — svr 报来的在线链路快照 (整表替换)。回包点名其中已撤销 / 未登记的, svr 就地断开。
  const linksRoute: Handler = async (req, res) => {
    const b = await readJson(req);
    const raw = Array.isArray(b?.links) ? (b!.links as unknown[]) : [];
    const links = raw.flatMap((x): LinkReport[] => {
      const r = x as Record<string, unknown>;
      return typeof r?.nodeId === "string" && typeof r.connId === "string"
        ? [{ nodeId: r.nodeId, connId: r.connId, remote: String(r.remote ?? ""), since: Number(r.since) || 0, lastSeen: Number(r.lastSeen) || 0 }] : [];
    });
    linkReport = { at: now(), links };
    reply(res, 200, { ok: true, revoked: links.filter((l) => !keyLookup(table, l.nodeId).ok).map((l) => l.nodeId) });
  };

  const statusView: NodeAttach["statusView"] = () => {
    const fresh = linkReport && now() - linkReport.at <= LINKS_TTL_MS ? linkReport.links : [];
    return {
      registered: table.nodes.filter((n) => n.revokedAt === undefined).length,
      revoked: table.nodes.filter((n) => n.revokedAt !== undefined).length,
      links: fresh.flatMap((l) => { const k = keyLookup(table, l.nodeId); return k.ok ? [{ ...l, label: k.label, owner: k.owner }] : []; }),
      reportedAt: linkReport?.at ?? null,
    };
  };

  return {
    issue, allowed, hubId, nodes: () => table.nodes, statusView,
    routes: {
      "POST /node/frame": frameRoute,
      "POST /node/links": linksRoute,
      "POST /node/code": codeRoute,
      "POST /node/redeem": redeemRoute,
      "GET /node/key": keyRoute,
      "GET /node/list": listRoute,
      "POST /node/revoke": revokeRoute,
    },
  };
};
