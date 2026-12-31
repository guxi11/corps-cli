// 主人模型 (阶段 1, docs/design/multi-deploy-cochannel.md §7.10) 的纯核: 谁是成员的主人、谁算运营者、开关何时生效、
// 以及每一处「谁能碰谁的东西」的判定。无 IO —— 配置、成员表、点击人都由调用方传进来, 所以每次都现读 (热)。
//
// 边界: 挡的是走 IM 与 MCP 工具面的越权 (同群别的人、模型误操作), 挡不住同 uid 下有 shell 的成员 (那要 OS 隔离)。
// 单人部署永远不生效 (owners.enforce=auto 要同一个传输命名空间里 ≥2 个不同的人), 带 ⚙ 的规则就都是现状。
import { instanceCfgOf, approversOf } from "./instance-policy.js";
import type { Config } from "./config.js";
import { approverAllowed, principalOf } from "./principal.js";
import { baseOfKey, isGroupBase } from "./session-label.js";
import { dmRoomOfUser, humanOfDmRoom } from "./user-id.js";

export type EnforceMode = "auto" | "on" | "off";

/** 局部配置 (测试 / 老调用方只带部分节) 也行。 */
export type OwnerCfg = Pick<Config, "approval" | "defaultChat" | "wrc"> & {
  transports?: Config["transports"];
  owners?: { enforce?: EnforceMode } | undefined;
};

export interface OwnerRec { owner?: string; parent?: string }

/** parent 链深度上限: wizards.json 手改出的环不能把推导拖死。 */
export const MAX_OWNER_DEPTH = 8;

const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

// ── 主人推导 ───────────────────────────────────────────────────────────

/** target 的 base 是某个人的单聊 (`user:<id>` 及命名账号 / 飞书同形, 含 `.me` 的 `user:<id>#me`; 微信一人一个 `chat:wx_…`) → 那个人的规范 principal。 */
export const dmOwnerOf = (target: string): string | undefined => {
  const base = baseOfKey(target);
  const human = humanOfDmRoom(base);
  if (human) return principalOf(human);
  return /^chat:wx_/.test(base) ? principalOf(base) : undefined;
};

/** 成员 target 的主人: 显式 `rec.owner` → 单聊推导 → 沿 parent 链往上 (有深度上限 / 见环即停) → 无主 (undefined)。
 *  旧记录没有 owner 字段, 不用迁移。 */
export const ownerOf = (target: string, recOf: (t: string) => OwnerRec | undefined, maxDepth: number = MAX_OWNER_DEPTH): string | undefined => {
  const walk = (t: string | undefined, seen: ReadonlySet<string>): string | undefined => {
    if (!t || seen.has(t) || seen.size >= maxDepth) return undefined;
    const rec = recOf(t);
    const explicit = rec?.owner?.trim();
    return (explicit ? principalOf(explicit) ?? explicit : undefined) ?? dmOwnerOf(t) ?? walk(rec?.parent, new Set([...seen, t]));
  };
  return walk(target, new Set());
};

/** caller 是不是 target 的 parent 链上游 (含直接 parent)。 */
export const isUpstreamOf = (caller: string, target: string, recOf: (t: string) => OwnerRec | undefined, maxDepth: number = MAX_OWNER_DEPTH): boolean => {
  const walk = (t: string | undefined, seen: ReadonlySet<string>): boolean => {
    if (!t || seen.has(t) || seen.size >= maxDepth) return false;
    return t === caller || walk(recOf(t)?.parent, new Set([...seen, t]));
  };
  return walk(recOf(target)?.parent, new Set([target]));
};

/** 出生口盖章: parent 有主 → 继承; parent 无主 → 它这一轮的人类提问者 (谁要的它), 没有 → 无主。 */
export const stampOwner = (parentOwner: string | undefined, askerPrincipal: string | undefined): string | undefined =>
  parentOwner ?? askerPrincipal;

// ── 运营者 / 开关 ──────────────────────────────────────────────────────

/** 运营者 = approvers (实例级, 归一); 为空时只取 defaultChat 指向的那个人 (群 id 不是人); 都没有 = 没有运营者。不取 allowFrom (那是准入, 不是权力)。 */
export const operatorsOf = (cfg: OwnerCfg, kind: string = "", account?: string): string[] => {
  const listed = uniq(approversOf(cfg, kind, account).flatMap((a) => principalOf(a) ?? []));
  if (listed.length) return listed;
  const dc = instanceCfgOf(cfg, kind, account)?.defaultChat || cfg.defaultChat;
  const p = dc ? principalOf(dc) : undefined;
  return p ? [p] : [];
};

export const isOperator = (cfg: OwnerCfg, who: string, kind: string = "", account?: string): boolean => {
  const p = principalOf(who);
  return p !== undefined && operatorsOf(cfg, kind, account).includes(p);
};

/** allowFrom (全局 ∪ 各实例) 里不同的**人**; 群 id (principalOf 给 undefined) 不算人。 */
export const allowedPeople = (cfg: Pick<OwnerCfg, "wrc" | "transports">): string[] => {
  const t = cfg.transports;
  const lists = [cfg.wrc.allowFrom, t?.feishu?.allowFrom, t?.slack?.allowFrom, ...Object.values(t?.accounts ?? {}).map((a) => a.allowFrom)];
  return uniq(lists.flatMap((l) => l ?? []).flatMap((x) => principalOf(x) ?? []));
};

/** 每个传输命名空间 (principal 第一个 `:` 前: `wecom` / `feishu` / `wecom@b2` / `slack` / `weixin`) 里不同的人数。 */
export const peopleByNamespace = (people: readonly string[]): Map<string, number> =>
  uniq(people).reduce((m, p) => {
    const ns = p.slice(0, Math.max(0, p.indexOf(":")));
    return m.set(ns, (m.get(ns) ?? 0) + 1);
  }, new Map<string, number>());

/** owners.enforce: on / off 照字面; auto (缺省) = **某一个**传输命名空间里不同的人 ≥ 2 才生效。
 *  按命名空间分开计, 不跨传输合并: 两个人要同在一个群, 必然在同一个传输实例上; 同一个人在企微 / 飞书 / 命名账号上
 *  各有一个 id, 这些 id 不可能同群, 不构成隔离需求 (单人多传输部署因此不会被误判成多人)。靠「群进 allowFrom」放人的部署要显式 on。 */
export const ownersEnforced = (cfg: OwnerCfg): boolean => {
  const mode = cfg.owners?.enforce ?? "auto";
  return mode === "on" ? true : mode === "off" ? false : [...peopleByNamespace(allowedPeople(cfg)).values()].some((n) => n >= 2);
};

/** 运行期的只读视图: approval / ask / IM / 路由都拿它问, 不各自读配置与成员表。 */
export interface OwnerView {
  enforced: () => boolean;
  /** 成员的主人, 不看开关 (盖章与展示用); 判定处自己先问 enforced。 */
  ownerOf: (target: string) => string | undefined;
  operators: (kind?: string, account?: string) => string[];
  /** 成员记录里的名字 (拒绝语用); 没有 = target。 */
  nameOf: (target: string) => string;
  isUpstreamOf: (caller: string, target: string) => boolean;
}

// ── 判定 ───────────────────────────────────────────────────────────────

export interface ClickCtx {
  enforced: boolean;
  /** 这张卡所属成员的主人; 无主 = undefined。 */
  owner?: string | undefined;
  actor: string;
  operators: readonly string[];
  approvers: readonly string[];
}

/** 点击闸: 未生效 = 现状 (approvers 规则); 有主 → 只认主人或运营者; 无主 → 只认运营者, 没有运营者 = 现状。 */
export const clickAllowed = (c: ClickCtx): boolean => {
  if (!c.enforced) return approverAllowed(c.approvers, c.actor);
  const who = principalOf(c.actor);
  if (c.owner) return who !== undefined && (who === c.owner || c.operators.includes(who));
  return c.operators.length === 0 ? approverAllowed(c.approvers, c.actor) : who !== undefined && c.operators.includes(who);
};

/** allow_window 的窗口键: 有主 → 按人 (跨群); 无主 / 未生效 → 按群 (现状, 调用方传卡片去处)。 */
export const OWNER_WINDOW_PREFIX = "owner:";
export const windowKeyOf = (enforced: boolean, owner: string | undefined, chatKey: string): string =>
  enforced && owner ? `${OWNER_WINDOW_PREFIX}${owner}` : chatKey;
export const ownerOfWindowKey = (key: string): string | undefined =>
  key.startsWith(OWNER_WINDOW_PREFIX) ? key.slice(OWNER_WINDOW_PREFIX.length) : undefined;

/** 「总是」写全局规则: 生效时只有运营者点才写, 别人点降为一次 allow。 */
export const mayWriteAlways = (enforced: boolean, actor: string | undefined, operators: readonly string[]): boolean => {
  if (!enforced) return true;
  const who = actor ? principalOf(actor) : undefined;
  return who !== undefined && operators.includes(who);
};

/** 主人 principal → 他的单聊 room (dmRoomOfUser 的逆向: 默认企微 `wecom:x` → `user:x`, 微信 `weixin:wx_x` → `chat:wx_x`, 命名账号 / 飞书照 dmRoomOfUser)。 */
export const dmOfPrincipal = (p: string): string =>
  p.startsWith("wecom:") ? `user:${p.slice(6)}` : p.startsWith("weixin:") ? `chat:${p.slice(7)}` : dmRoomOfUser(p);

/** 卡片去处: 生效且有主 → 主人单聊 (保留 `#slot`, 卡头照常认得是哪个成员); 否则原去处。dmOf 由调用方传 (它要认传输命名空间)。 */
export const cardDestOf = (enforced: boolean, owner: string | undefined, target: string, dmOf: (owner: string) => string | undefined): string => {
  const dm = enforced && owner ? dmOf(owner) : undefined;
  if (!dm) return target;
  const h = target.indexOf("#");
  return h >= 0 ? `${dm}${target.slice(h)}` : dm;
};

export interface DriveCtx {
  enforced: boolean;
  self: string;
  target: string;
  selfOwner?: string | undefined;
  targetOwner?: string | undefined;
  /** caller 在 target 的 parent 链上游。 */
  upstream: boolean;
  /** 拒绝语里的名字。 */
  targetName: string;
}

export const memberOfMsg = (name: string, owner: string): string => `这是 .${name} 的成员 (主人 ${owner}), 你不是它的主人 / 上游, 动不了它`;

/** 驱动他人成员 (打断 / fork / set_model / handoff / room host 打断): 放行 = ""。
 *  放行: 未生效、自己、对方的 parent 链上游、同主人 (两边有主且相等)、对方无主; 其余拒。无主调用者不继承运营者特权 (群管家谁都能驱动)。 */
export const driveRefusal = (c: DriveCtx): string => {
  if (!c.enforced || c.self === c.target || c.upstream || !c.targetOwner) return "";
  return c.selfOwner && c.selfOwner === c.targetOwner ? "" : memberOfMsg(c.targetName, c.targetOwner);
};

/** IM `/kill` `/new .x` `/stop .x`: 目标有主且发话人 ≠ 主人且非运营者 → 拒。 */
export const imTouchRefusal = (o: { enforced: boolean; owner?: string | undefined; speaker: string; operators: readonly string[]; targetName: string }): string => {
  if (!o.enforced || !o.owner) return "";
  const who = principalOf(o.speaker);
  return who !== undefined && (who === o.owner || o.operators.includes(who)) ? "" : memberOfMsg(o.targetName, o.owner);
};

/** IM `/use` (非 show)、`/sessions <名>`: 只运营者 (没有运营者 = 谁也不行; 未生效 = 现状)。 */
export const operatorOnlyRefusal = (o: { enforced: boolean; speaker: string; operators: readonly string[]; what: string }): string => {
  if (!o.enforced) return "";
  const who = principalOf(o.speaker);
  return who !== undefined && o.operators.includes(who) ? "" : `${o.what} 只有运营者 (approval.approvers) 能用`;
};

/** 准入闸: 「群里已有绑定会话」不再放人 —— 生效后群目标要么人要么群在 allowFrom; 单聊目标照旧 (绑定即授权信号)。 */
export const bindingAdmits = (enforced: boolean, target: string): boolean => {
  const base = baseOfKey(target);
  // 微信一人一个 `chat:wx_…` 是单聊 (只是长得像群 id), 不算群目标。
  // 群类 room 都按群处理: 企微 / 飞书 / Slack 群 (isGroupBase)、企微频道帖 `topic:`、飞书话题 `feishu:thread:`; 微信 `chat:wx_` 与单聊 / dm 不是。
  const groupLike = isGroupBase(base) || /^(?:[a-z]+(?:@[a-z0-9_-]+)?:)?(?:topic|thread):/.test(base);
  return !(enforced && groupLike && !/^chat:wx_/.test(base));
};

/** `.me-<id>` 只能是发话人自己的 (始终生效, 单人无副作用): 解析到 me 分身, 它的主人 ≠ 发话人 → 拒。 */
export const meNameRefusal = (o: { kind: string | undefined; meOwner: string | undefined; speaker: string | undefined }): string => {
  if (o.kind !== "me") return "";
  const who = o.speaker ? principalOf(o.speaker) : undefined;
  return who !== undefined && who === o.meOwner ? "" : ".me 分身只能由本人点名 (你只能用自己的 .me)";
};
