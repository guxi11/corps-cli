// 中枢的节点登记表 (纯函数, 无 IO): `<stateDir>/nodes.json` 的解析 / 校验 / 状态迁移 (登记 · 撤销 · 查钥)。
// 落盘与路由在 daemon/node-attach.ts。设计: docs/design/multi-deploy-cochannel.md §8.4 与附录 A.1。
//
// 不变量:
//   · nodeId 由公钥自证明 (`n` + sha256(raw 公钥) 前 16 位 hex): 同一把钥匙兑换几次都是同一个 id, 不会登出第二条 —— `corps attach` 幂等;
//   · owner 只在登记那一刻由「发码人」定 (principalOf 归一), 之后不改; 同一把钥匙拿别人的码再来 = 拒, 不悄悄换主人;
//   · 撤销只打 revokedAt, 记录不删 (`corps node ls` 要能看见它被撤过; 再兑换同一把钥匙也拒 —— 撤销凭据靠换钥匙, 不靠废码)。
import { createHash } from "node:crypto";

export interface NodeRecord {
  nodeId: string;
  /** ed25519 公钥, raw 32 字节的 base64url (= JWK `x`)。 */
  pubkey: string;
  /** 节点主人: 发码人的规范 principal (principalOf 形, 如 `wecom:zs` / `feishu:ou_x`)。 */
  owner: string;
  label: string;
  attachedAt: number;
  revokedAt?: number;
}

export interface NodeTable { version: 1; nodes: readonly NodeRecord[] }
export const EMPTY_NODES: NodeTable = { version: 1, nodes: [] };

const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const NODE_ID_RE = /^n[0-9a-f]{16}$/;
export const LABEL_MAX = 40;

/** 公钥合形: base64url 且解码后正好 32 字节 (ed25519 raw)。不合形 = undefined。 */
export const normalizePubkey = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  if (!B64URL_RE.test(t)) return undefined;
  const bytes = Buffer.from(t, "base64url");
  // 回编一次再比: 拒掉「解码得出 32 字节但不是规范编码」的写法 (多余的尾位), 一把钥匙只有一种写法。
  return bytes.length === 32 && bytes.toString("base64url") === t ? t : undefined;
};

/** 公钥 → nodeId (自证明)。 */
export const nodeIdOf = (pubkey: string): string =>
  "n" + createHash("sha256").update(Buffer.from(pubkey, "base64url")).digest("hex").slice(0, 16);

/** label: 去首尾空白, 1..40 字, 不含控制字符; 空 = 缺省 "node"; 不合法 = undefined。 */
export const normalizeLabel = (raw: unknown): string | undefined => {
  if (raw === undefined || raw === null) return "node";
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  if (!t) return "node";
  // eslint-disable-next-line no-control-regex
  return t.length <= LABEL_MAX && !/[\u0000-\u001f\u007f]/.test(t) ? t : undefined;
};

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** 一条盘上记录 → 规范记录; 字段缺 / 类型错 / nodeId 与公钥对不上 = undefined (这一条当没登记: 宁可拒连, 不放错的钥匙进来)。 */
const recordOf = (v: unknown): NodeRecord | undefined => {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  const pubkey = normalizePubkey(r.pubkey);
  const label = normalizeLabel(r.label);
  if (!pubkey || label === undefined || typeof r.nodeId !== "string" || !NODE_ID_RE.test(r.nodeId) || nodeIdOf(pubkey) !== r.nodeId) return undefined;
  if (typeof r.owner !== "string" || !r.owner.trim() || !isNum(r.attachedAt)) return undefined;
  if (r.revokedAt !== undefined && !isNum(r.revokedAt)) return undefined;
  return { nodeId: r.nodeId, pubkey, owner: r.owner, label, attachedAt: r.attachedAt, ...(r.revokedAt !== undefined ? { revokedAt: r.revokedAt } : {}) };
};

export type ParsedNodes = { ok: true; table: NodeTable; dropped: number } | { ok: false; reason: string };

/** 盘上 JSON (已 JSON.parse) → 表。整体形状不对 = ok:false (调用方停写, 免得把读不懂的文件覆盖掉);
 *  单条坏的丢掉并计数, 同一 nodeId 出现两次只留第一条。 */
export const parseNodes = (raw: unknown): ParsedNodes => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "nodes.json 不是对象" };
  const o = raw as Record<string, unknown>;
  if (o.version !== 1) return { ok: false, reason: `nodes.json version 不认识: ${String(o.version)}` };
  if (!Array.isArray(o.nodes)) return { ok: false, reason: "nodes.json 缺 nodes 数组" };
  const seen = new Set<string>();
  const nodes = o.nodes.flatMap((v) => {
    const r = recordOf(v);
    if (!r || seen.has(r.nodeId)) return [];
    seen.add(r.nodeId);
    return [r];
  });
  return { ok: true, table: { version: 1, nodes }, dropped: o.nodes.length - nodes.length };
};

export const nodeById = (t: NodeTable, nodeId: string): NodeRecord | undefined => t.nodes.find((n) => n.nodeId === nodeId);

export type RegisterResult =
  | { ok: true; table: NodeTable; record: NodeRecord; fresh: boolean }
  | { ok: false; code: "revoked" | "owner-mismatch"; reason: string };

/** 登记 (兑换成功之后): 新钥匙 → 新记录; 同一把钥匙、同一主人 → 原记录原样 (幂等, label 不改); 已撤销 / 换了主人 → 拒。 */
export const registerNode = (t: NodeTable, req: { pubkey: string; owner: string; label: string }, now: number): RegisterResult => {
  const nodeId = nodeIdOf(req.pubkey);
  const old = nodeById(t, nodeId);
  if (old?.revokedAt !== undefined)
    return { ok: false, code: "revoked", reason: `节点 ${nodeId} (${old.label}) 已被撤销; 撤销后不能用同一把钥匙重新接入 —— 在节点上换一对新钥匙再 attach` };
  if (old && old.owner !== req.owner)
    return { ok: false, code: "owner-mismatch", reason: `这把钥匙已登记为 ${old.owner} 的节点 ${nodeId}, 不能用 ${req.owner} 的入网码改主人` };
  if (old) return { ok: true, table: t, record: old, fresh: false };
  const record: NodeRecord = { nodeId, pubkey: req.pubkey, owner: req.owner, label: req.label, attachedAt: now };
  return { ok: true, table: { ...t, nodes: [...t.nodes, record] }, record, fresh: true };
};

export type NodeRef = { ok: true; record: NodeRecord } | { ok: false; code: "unknown-node" | "ambiguous"; reason: string };

/** `corps node revoke <nodeId|label>` 的寻址: nodeId 精确匹配优先; 否则按 label (只看未撤销的), 重名 = 歧义。 */
export const resolveNodeRef = (t: NodeTable, ref: string): NodeRef => {
  const r = ref.trim();
  const byId = nodeById(t, r);
  if (byId) return { ok: true, record: byId };
  const byLabel = t.nodes.filter((n) => n.label === r && n.revokedAt === undefined);
  if (byLabel.length === 1) return { ok: true, record: byLabel[0]! };
  return byLabel.length > 1
    ? { ok: false, code: "ambiguous", reason: `label ${r} 对应 ${byLabel.length} 个节点 (${byLabel.map((n) => n.nodeId).join(", ")}), 请用 nodeId` }
    : { ok: false, code: "unknown-node", reason: `没有这个节点: ${r}` };
};

/** 撤销: 打 revokedAt; 已撤销的保留第一次的时间 (幂等)。 */
export const revokeNode = (t: NodeTable, nodeId: string, now: number): { table: NodeTable; record: NodeRecord; already: boolean } | undefined => {
  const old = nodeById(t, nodeId);
  if (!old) return undefined;
  if (old.revokedAt !== undefined) return { table: t, record: old, already: true };
  const record = { ...old, revokedAt: now };
  return { table: { ...t, nodes: t.nodes.map((n) => (n.nodeId === nodeId ? record : n)) }, record, already: false };
};

export type KeyLookup =
  | { ok: true; nodeId: string; pubkey: string; owner: string; label: string }
  | { ok: false; code: "unknown-node" | "revoked"; reason: string };

/** svr 握手验签查钥 (`GET /node/key?id=`): 已撤销与未登记分开回码 (附录 A.1 拒连码 revoked / unknown-node)。 */
export const keyLookup = (t: NodeTable, nodeId: string): KeyLookup => {
  const r = nodeById(t, nodeId.trim());
  if (!r) return { ok: false, code: "unknown-node", reason: `未登记的节点: ${nodeId}` };
  if (r.revokedAt !== undefined) return { ok: false, code: "revoked", reason: `节点 ${r.nodeId} (${r.label}) 已于 ${new Date(r.revokedAt).toISOString()} 撤销` };
  return { ok: true, nodeId: r.nodeId, pubkey: r.pubkey, owner: r.owner, label: r.label };
};

/** 落盘形 (稳定键序, 便于人读 diff)。 */
export const serializeNodes = (t: NodeTable): string => `${JSON.stringify({ version: 1, nodes: t.nodes }, null, 2)}\n`;
