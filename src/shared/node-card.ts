// 阶段 2 步骤 7 (审批中转) 的纯规则, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `card.*` / A.7。
// 节点没配 bot 时, 节点的 CardPort 换成 cardPortOfRelay (daemon/node-card.ts): 卡经链路交给中枢, 中枢用自己的 bot 发到节点主人的单聊;
// 点击在中枢过点击闸 (只认 nodes.json 登记的主人), 再经节点挂着的 `card.pull` 长轮询交给节点, 节点的审批引擎照常 resolve 并渲染最终卡。
import type { Config } from "./config.js";
import type { Card, CardAction, CardButton, OutMsg, Selection, TransportId } from "./transport.js";

/** 中枢改卡要在点击后 5s 内 (企微): 最多等节点这么久回最终卡, 超时先改成中性卡。 */
export const CLICK_WAIT_MS = 3_500;
/** 没被节点 `card.update` 收口的点击在中枢留多久 (断链期间的点击恢复后照样送到; 过了就丢, 节点 hook 按现有规则继续等)。 */
export const CLICK_TTL_MS = 10 * 60_000;
/** 送出后这么久没收口 = 那次 `card.clicks` 可能丢在断链里, 下一次 `card.pull` 再带上 (节点按 clickId 去重)。 */
export const CLICK_REDELIVER_MS = 10_000;

/** 中枢发出的转发卡 id: `nr-<nodeId>-<节点原卡 id>`。无状态 —— 中枢 reload 后点击照样认得出归哪个节点。
 *  字符集落在企微 task_id 允许的 `[0-9A-Za-z_@-]` 里 (nodeId 是 `n` + hex; 原 id 由节点按同一规矩生成)。 */
const RELAY_PREFIX = "nr-";
const RELAY_RE = /^nr-(n[0-9a-f]{16})-(.+)$/;
export const relayCardId = (nodeId: string, card: string): string => `${RELAY_PREFIX}${nodeId}-${card}`;
export const parseRelayCardId = (id: string): { nodeId: string; card: string } | undefined => {
  const m = RELAY_RE.exec(id);
  return m ? { nodeId: m[1]!, card: m[2]! } : undefined;
};

/** 节点自己有 bot 吗 (有 = 卡走自己的传输, 不经中枢; §8.3 最后一条, MVP 不做「有 bot 也只走自己单聊」的开关)。 */
export const hasOwnBot = (cfg: Pick<Config, "bot" | "weixin" | "transports">): boolean =>
  (!!cfg.bot.botId && !!cfg.bot.secret) || cfg.weixin.enabled || !!cfg.transports.feishu || !!cfg.transports.slack
  || Object.keys(cfg.transports.accounts ?? {}).length > 0;

// ── 卡的净化 (中枢收 card.send / card.update 时) ───────────────────────────

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);
const CARD_ID_RE = /^[0-9A-Za-z_@-]{1,96}$/;

const buttonOf = (v: unknown): CardButton | undefined => {
  const b = v as Record<string, unknown> | undefined;
  const key = str(b?.key, 1024);
  const label = str(b?.label, 200);
  if (!key || label === undefined) return undefined;
  const tone = b!.tone === "primary" || b!.tone === "danger" || b!.tone === "default" ? { tone: b!.tone } : {};
  return { key, label, ...tone, ...(b!.inert === true ? { inert: true } : {}) } as CardButton;
};

/** 节点送来的卡 → 中立 Card (只收已知字段, 形状不对 = undefined)。净化只为挡坏帧, 不为防内容: 节点本来就能让卡上写任何字。 */
export const cardOfWire = (v: unknown): Card | undefined => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const c = v as Record<string, unknown>;
  const id = typeof c.id === "string" && CARD_ID_RE.test(c.id) ? c.id : undefined;
  const title = str(c.title, 2000);
  if (!id || title === undefined) return undefined;
  const from = c.from as Record<string, unknown> | undefined;
  const fromOk = from && typeof from.label === "string" ? { from: { label: from.label.slice(0, 200), ...(from.tone === "alert" || from.tone === "normal" ? { tone: from.tone as "alert" | "normal" } : {}) } } : {};
  const buttons = Array.isArray(c.buttons) ? c.buttons.map(buttonOf) : undefined;
  if (buttons?.some((b) => !b)) return undefined;
  const ch = c.choice as Record<string, unknown> | undefined;
  const choice = ch && typeof ch.name === "string" && Array.isArray(ch.options) && ch.submit && typeof (ch.submit as { key?: unknown }).key === "string"
    ? { choice: {
        name: ch.name, multi: ch.multi === true,
        options: (ch.options as Array<Record<string, unknown>>).filter((o) => typeof o?.id === "string" && typeof o.label === "string")
          .map((o) => ({ id: o.id as string, label: o.label as string, ...(typeof o.short === "string" ? { short: o.short } : {}), ...(typeof o.hint === "string" ? { hint: o.hint } : {}) })),
        submit: { key: (ch.submit as { key: string }).key, label: String((ch.submit as { label?: unknown }).label ?? "") },
      } } : {};
  const menu = c.menu as { label?: unknown; items?: unknown } | undefined;
  const menuOk = menu && Array.isArray(menu.items)
    ? { menu: { ...(typeof menu.label === "string" ? { label: menu.label } : {}), items: (menu.items as Array<Record<string, unknown>>).filter((i) => typeof i?.key === "string" && typeof i.label === "string").map((i) => ({ key: i.key as string, label: i.label as string })) } } : {};
  const pairs = (v: unknown, a: string, b: string) => Array.isArray(v)
    ? (v as Array<Record<string, unknown>>).filter((x) => typeof x?.[a] === "string" && typeof x[b] === "string").map((x) => ({ [a]: x[a] as string, [b]: x[b] as string })) : undefined;
  const facts = pairs(c.facts, "label", "value") as Card["facts"];
  const links = pairs(c.links, "label", "url") as Card["links"];
  const q = c.quote as { text?: unknown; url?: unknown } | undefined;
  return {
    id, title, ...fromOk,
    ...(typeof c.subtitle === "string" ? { subtitle: c.subtitle } : {}),
    ...(typeof c.body === "string" ? { body: c.body } : {}),
    ...(q && typeof q.text === "string" ? { quote: { text: q.text, ...(typeof q.url === "string" ? { url: q.url } : {}) } } : {}),
    ...(facts?.length ? { facts } : {}), ...(links?.length ? { links } : {}),
    ...(buttons ? { buttons: buttons as CardButton[] } : {}), ...choice, ...menuOk,
  };
};

/** 节点送来的文本 (前置说明 / 回执 / 拒绝提示): 只转 md, 附件不转 (节点本地路径在中枢打不开)。 */
export const msgOfWire = (v: unknown): OutMsg | undefined => {
  const md = str((v as { md?: unknown } | undefined)?.md, 64 * 1024);
  return md?.trim() ? { md } : undefined;
};

/** 中枢发出去的那张卡: id 换成转发 id, 身份位补上节点名 (主人接了几个节点时认得出是哪台)。 */
export const hubCardOf = (c: Card, nodeId: string, label: string): Card => ({
  ...c, id: relayCardId(nodeId, c.id),
  ...(c.from ? { from: { ...c.from, label: `${c.from.label} @${label}` } } : {}),
});

/** 点中的是「纯展示」入口 (菜单项 / 终态按钮) 吗 —— 这类点击节点不改卡, 超时也不该把卡盖成中性卡。 */
const isInert = (c: Card | undefined, key: string): boolean =>
  !!c && (!!c.menu?.items.some((i) => i.key === key) || !!c.buttons?.some((b) => b.key === key && b.inert));

/** 点中的按钮文案 (中性卡用): 按钮 → 选择卡的提交键 → 认不出。 */
const labelOf = (c: Card | undefined, key: string): string | undefined =>
  c?.buttons?.find((b) => b.key === key)?.label ?? (c?.choice?.submit.key === key ? c.choice.submit.label || "提交" : undefined);

/** 中性卡按钮的 key 前缀: 中枢见到直接忽略 (不转节点)。 */
export const NEUTRAL_KEY_PREFIX = "nr-noop:";

/** 超时 / 断链时先改成的中性卡「⏳ 已提交 · <按钮>」(§8.3): 结果以节点为准, 节点照常 resolve。纯展示点击 = undefined (不改卡)。
 *  down = 此刻中枢这边没看到节点连着, 说明一句「恢复后生效」。 */
export const neutralCard = (c: Card | undefined, id: string, key: string, down: boolean): Card | undefined => {
  if (isInert(c, key)) return undefined;
  const label = labelOf(c, key);
  return {
    id, title: `⏳ 已提交${label ? ` · ${label}` : ""}`,
    ...(c?.from ? { from: c.from } : {}),
    subtitle: down ? "节点暂时连不上, 恢复后按这次点击生效" : "节点还没回最终结果, 以节点为准",
    ...(c?.quote ? { quote: c.quote } : {}),
    buttons: [{ key: `${NEUTRAL_KEY_PREFIX}${id}`.slice(0, 1024), label: label ? `已提交 · ${label}` : "已提交", inert: true }],
  };
};

// ── 点击的两端 ──────────────────────────────────────────────────────────────

/** `card.clicks` 里的一条 (= 设计里的 card.click): 中枢 → 节点。ref = 节点的原卡 id。 */
export interface ClickWire { clickId: string; ref: string; key: string; selections: Selection[]; actor: string; at: number; transport: TransportId; account?: string }

export const clickWireOf = (a: CardAction, clickId: string, ref: string): ClickWire => ({
  clickId, ref, key: a.key, selections: a.selections, actor: a.actor, at: a.at, transport: a.transport, ...(a.account ? { account: a.account } : {}),
});

/** 节点: 线上的一条点击 → 本地 CardAction (card = 原卡 id, 审批引擎按它找 pending)。句柄里只放 clickId —— 改卡 / 就地回话都经链路回中枢。 */
export const RELAY_HANDLE_KEY = "relayClick";
export const actionOfClick = (w: Record<string, unknown>): CardAction | undefined => {
  const clickId = str(w.clickId, 64);
  const ref = str(w.ref, 256);
  const key = str(w.key, 1024);
  const actor = str(w.actor, 256);
  const transport = str(w.transport, 32) as TransportId | undefined;
  if (!clickId || !ref || key === undefined || actor === undefined || !transport) return undefined;
  const selections = Array.isArray(w.selections)
    ? (w.selections as Array<Record<string, unknown>>).filter((s) => typeof s?.question === "string" && Array.isArray(s.ids))
        .map((s) => ({ question: s.question as string, ids: (s.ids as unknown[]).filter((x): x is string => typeof x === "string") })) : [];
  const account = str(w.account, 64);
  return {
    transport, ...(account ? { account } : {}), card: ref, key, selections, actor, at: typeof w.at === "number" ? w.at : 0,
    handle: { transport, ...(account ? { account } : {}), data: { [RELAY_HANDLE_KEY]: clickId } },
  };
};
/** 这个点击是经中枢转来的吗 (是 = clickId)。 */
export const relayClickOf = (a: Pick<CardAction, "handle">): string | undefined => {
  const v = (a.handle?.data as Record<string, unknown> | undefined)?.[RELAY_HANDLE_KEY];
  return typeof v === "string" ? v : undefined;
};
