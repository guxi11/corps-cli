// 阶段 2 步骤 7: 审批中转 (契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `card.*` / A.8; 纯规则 shared/node-card.ts)。
//  - 中枢 (createHubCards): `card.send` 发到节点主人的单聊 (主人取 nodes.json 登记的, 不认帧里自报的); 转发卡的点击按卡 id 截走,
//    过点击闸 (只认该节点的主人), 排进该节点的点击队列, 叫醒挂着的 `card.pull`; 最多等 CLICK_WAIT_MS 节点回 `card.update`
//    (最终卡由节点渲染), 超时先改成中性「⏳ 已提交 · <按钮>」卡 —— 企微改卡只有点击后 5s 的窗口。
//  - 节点 (createNodeCards): CardPort 的链路版 (发卡 / 回话 / 改卡都变成帧), 外加常挂一个 `card.pull` 收点击、交给本地三路点击处理器;
//    处理器没改卡就回一个不带 card 的 `card.update` 收口 (免得中枢把纯展示点击盖成中性卡)。
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Logger } from "pino";
import type { Config } from "../shared/config.js";
import {
  CLICK_REDELIVER_MS, CLICK_TTL_MS, CLICK_WAIT_MS, NEUTRAL_KEY_PREFIX, actionOfClick, cardOfWire, clickWireOf, hubCardOf, msgOfWire, neutralCard, parseRelayCardId, relayClickOf,
  type ClickWire,
} from "../shared/node-card.js";
import { clampWait, PULL_WAIT_MAX_MS } from "../shared/node-replica.js";
import { dmOfPrincipal } from "../shared/owner-model.js";
import { principalOf } from "../shared/principal.js";
import { sleep } from "../shared/std.js";
import type { Card, CardAction, SendResult } from "../shared/transport.js";
import { makeClickGuard, type CardPort } from "./card-port.js";

type Frame = Record<string, unknown>;

// ── 中枢 ────────────────────────────────────────────────────────────────────

export interface HubCardsDeps {
  /** 中枢自己的卡片出入口 (registry)。 */
  cards: CardPort;
  /** 登记在册且未撤销的节点 (owner = 兑换 /attach 码时的发码人)。 */
  nodeOf: (nodeId: string) => { owner: string; label: string } | undefined;
  /** svr 报来的在线快照里有没有这个节点 (只决定中性卡的措辞)。 */
  linked: (nodeId: string) => boolean;
  cfg: Pick<Config, "approval"> & { transports?: Config["transports"] };
  log: Logger;
  now?: () => number;
  /** 等节点回最终卡的上限 / 送出后多久没收口再送 (测试注入短值)。 */
  waitMs?: number;
  redeliverMs?: number;
}

interface Click {
  nodeId: string;
  a: CardAction;
  wire: ClickWire;
  at: number;
  /** 最近一次随 card.clicks 送出的时刻 (没送过 = undefined)。 */
  sentAt?: number;
  /** 已过了等待窗口 (中性卡已改过 / 点击处理已返回)。 */
  late: boolean;
  timer?: NodeJS.Timeout;
  done?: () => void;
  /** 节点的 card.update 已到 (中性卡不再改写, 免得与最终卡并发抢改)。 */
  updating?: boolean;
  /** 正在改的中性卡 (晚到的最终卡等它改完再改, 顺序确定)。 */
  neutral?: Promise<unknown>;
}

const SENT_CAP = 500;

export const createHubCards = (deps: HubCardsDeps) => {
  const now = deps.now ?? Date.now;
  const log = deps.log;
  const waitMs = deps.waitMs ?? CLICK_WAIT_MS;
  const redeliverMs = deps.redeliverMs ?? CLICK_REDELIVER_MS;
  // 只认主人: 主人模型按「生效、有主、无运营者」判 —— 中枢运营者也点不了别人节点的卡 (§7.4)。
  const guard = makeClickGuard(deps.cfg, deps.cards, log, now, () => ({ enforced: () => true, operators: () => [] }));
  /** 发出去的转发卡 (id → 卡), 只为中性卡找按钮文案; 丢了 (reload) 中性卡就只写「已提交」。 */
  const sent = new Map<string, Card>();
  const clicks = new Map<string, Click>();
  /** 每个节点同时只挂一个 card.pull: 新的来了, 挂着的旧的当场回空。 */
  const parked = new Map<string, (list: ClickWire[]) => void>();

  const remember = (c: Card): void => {
    sent.delete(c.id);
    sent.set(c.id, c);
    if (sent.size > SENT_CAP) sent.delete(sent.keys().next().value!);
  };
  const prune = (): void => {
    const t = now();
    for (const [id, c] of clicks) if (t - c.at > CLICK_TTL_MS) {
      clicks.delete(id);
      log.warn({ nodeId: c.nodeId, clickId: id, card: c.wire.ref, key: c.wire.key }, "node cards: 点击过期仍没送到节点 / 节点没收口, 丢弃 (节点 hook 按现有规则继续等)");
    }
  };
  /** 这个节点此刻该送的点击: 没送过的, 和送出后 redeliverMs 还没收口的 (那次 card.clicks 可能丢在断链里)。 */
  const takeFor = (nodeId: string): ClickWire[] => {
    const t = now();
    return [...clicks.values()].filter((c) => c.nodeId === nodeId && (c.sentAt === undefined || t - c.sentAt >= redeliverMs))
      .map((c) => { c.sentAt = t; return c.wire; });
  };

  /** card.send: 卡或文本 → 节点主人的单聊 (文本带 clickId = 就地回在那次点击所在的地方)。 */
  const send = async (nodeId: string, f: Frame): Promise<Frame> => {
    const node = deps.nodeOf(nodeId);
    if (!node) return { type: "card.sent", ok: false, reason: "节点未登记或已撤销", retryable: false };
    const claimed = typeof f.owner === "string" ? principalOf(f.owner) : undefined;
    if (claimed && claimed !== node.owner) log.warn({ nodeId, claimed, owner: node.owner }, "node cards: card.send 自报的 owner 与登记的不一致, 按登记的发");
    const dest = dmOfPrincipal(node.owner);
    // 中枢自己到主人单聊不通 (bot / WS 挂了、没有这条传输): 当场回失败, 不去试 —— 节点据此把中转判为不可达 (hook 走 botDown → pass, 不 allow)。
    if (!deps.cards.reachable(dest)) return { type: "card.sent", ok: false, reason: `hub-unreachable: 中枢此刻发不到主人单聊 ${dest} (bot 未连上或没有这条传输)`, retryable: true };
    const answer = (r: SendResult, card?: string): Frame => ({ type: "card.sent", ok: r.ok, ...(card ? { card } : {}), ...(r.msgId ? { msgId: r.msgId } : {}), ...(r.ok ? {} : { reason: r.reason ?? "send_failed", retryable: r.retryable === true }) });
    if (f.card === undefined) {
      const m = msgOfWire(f.msg);
      if (!m) return { type: "error", code: "bad-request", reason: "card.send 要 card 或 msg.md", retry: false };
      const on = typeof f.clickId === "string" ? clicks.get(f.clickId) : undefined;
      const r = on && on.nodeId === nodeId ? await deps.cards.replyAt(on.a, m) : await deps.cards.send(dest, m);
      return answer(r);
    }
    const c = cardOfWire(f.card);
    if (!c) return { type: "error", code: "bad-request", reason: "card 形状不对 (要 id / title, 按钮要 key / label)", retry: false };
    const hc = hubCardOf(c, nodeId, node.label);
    remember(hc);
    const r = await deps.cards.sendCard(dest, hc).catch((e: unknown): SendResult => ({ ok: false, reason: (e as Error).message, retryable: true }));
    log.info({ nodeId, dest, card: hc.id, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) }, "node cards: 转发卡");
    return answer(r, hc.id);
  };

  /** 这次点击归节点吗 (转发卡 id)。是 = 由 click 处理, 中枢自己的审批 / ask / mirror 处理器别碰。 */
  const owns = (a: Pick<CardAction, "card">): boolean => !!parseRelayCardId(a.card);

  /** 转发卡的点击: 闸 → 排队叫醒 card.pull → 等节点回最终卡 (≤ waitMs) → 超时改中性卡。 */
  const click = async (a: CardAction): Promise<void> => {
    const ref = parseRelayCardId(a.card);
    if (!ref) return;
    // 中性卡自己的按钮: 纯展示, 不转节点、不过闸。
    if (a.key.startsWith(NEUTRAL_KEY_PREFIX)) return;
    const node = deps.nodeOf(ref.nodeId);
    if (!node) {
      log.warn({ nodeId: ref.nodeId, card: a.card, actor: a.actor }, "node cards: 点击的卡来自未登记 / 已撤销的节点");
      await deps.cards.replyAt(a, { md: "⛔ 这张卡来自的节点已撤销或未登记, 点击没有生效。" }).catch(() => undefined);
      return;
    }
    if (!(await guard(a, node.owner))) return;
    prune();
    const clickId = randomBytes(8).toString("hex");
    const c: Click = { nodeId: ref.nodeId, a, wire: clickWireOf(a, clickId, ref.card), at: now(), late: false };
    clicks.set(clickId, c);
    log.info({ nodeId: ref.nodeId, clickId, card: ref.card, key: a.key, actor: a.actor }, "node cards: 点击转给节点");
    const p = parked.get(ref.nodeId);
    if (p) { parked.delete(ref.nodeId); p(takeFor(ref.nodeId)); }
    const answered = await new Promise<boolean>((resolve) => {
      c.done = () => resolve(true);
      c.timer = setTimeout(() => resolve(false), waitMs);
    });
    c.late = true;
    if (answered) return;
    if (c.updating) return; // 最终卡已经在路上, 不再盖中性卡
    const n = neutralCard(sent.get(a.card), a.card, a.key, !deps.linked(ref.nodeId));
    log.info({ nodeId: ref.nodeId, clickId, neutral: !!n }, "node cards: 节点没在窗口内回最终卡, 先改中性卡");
    if (!n) return;
    c.neutral = deps.cards.updateCard(a, n).catch(() => false);
    if (!(await c.neutral)) log.warn({ nodeId: ref.nodeId, clickId }, "node cards: 中性卡改不上");
  };

  /** card.pull: 有待送的点击当场回, 没有就挂到有点击 / waitMs 到点 (空)。 */
  const pull = (nodeId: string, f: Frame): Promise<Frame> => {
    prune();
    const ready = takeFor(nodeId);
    if (ready.length) return Promise.resolve({ type: "card.clicks", clicks: ready });
    parked.get(nodeId)?.([]);
    return new Promise((resolve) => {
      const t = setTimeout(() => { if (parked.get(nodeId) === fin) parked.delete(nodeId); resolve({ type: "card.clicks", clicks: [] }); }, clampWait(f.waitMs));
      const fin = (list: ClickWire[]): void => { clearTimeout(t); resolve({ type: "card.clicks", clicks: list }); };
      parked.set(nodeId, fin);
    });
  };

  /** card.update: 节点回最终卡 (或不带 card = 处理完、不改卡)。窗口内 = 由这里改卡并放行等着的点击; 窗口外 = 照样试一次 (飞书 / Slack 改得上, 企微超窗改不上)。 */
  const update = async (nodeId: string, f: Frame): Promise<Frame> => {
    const id = typeof f.clickId === "string" ? f.clickId : "";
    const c = clicks.get(id);
    if (!c || c.nodeId !== nodeId) return { type: "ack", applied: false, unknown: true };
    const card = f.card === undefined ? undefined : cardOfWire(f.card);
    if (f.card !== undefined && !card) return { type: "error", code: "bad-request", reason: "card 形状不对", retry: false };
    clicks.delete(id);
    c.updating = true;
    if (c.timer) clearTimeout(c.timer);
    const late = c.late;
    await c.neutral; // 中性卡正在改 = 等它改完, 最终卡后到、一定盖在它上面
    // 身份位照发卡时补上节点名; id 用点击回调里的 (企微改卡要与 task_id 一致)。
    const label = deps.nodeOf(nodeId)?.label;
    const shown = card && label ? { ...hubCardOf(card, nodeId, label), id: c.a.card } : card && { ...card, id: c.a.card };
    // 记下最终卡: 它上面的 inert 按钮 (终态 / 取消窗口之外的纯展示) 再被点时, 超时也不会被盖成中性卡。
    if (shown) remember(shown);
    const applied = shown ? await deps.cards.updateCard(c.a, shown).catch(() => false) : false;
    c.done?.();
    if (card && !applied) log.warn({ nodeId, clickId: id, late }, "node cards: 节点的最终卡改不上");
    return { type: "ack", applied, ...(late ? { late: true } : {}) };
  };

  /** 节点已撤销: 它的待送点击丢掉 (之后的点击也会在闸前因未登记被拒), 挂着的 card.pull 回空。等着的 click() 照常到点收尾。 */
  const forget = (nodeId: string): void => {
    const dropped = [...clicks].filter(([, c]) => c.nodeId === nodeId).map(([id]) => id);
    dropped.forEach((id) => clicks.delete(id));
    const p = parked.get(nodeId);
    if (p) { parked.delete(nodeId); p([]); }
    if (dropped.length) log.info({ nodeId, dropped: dropped.length }, "node cards: 节点已撤销, 丢掉它的待送点击");
  };

  const status = () => ({ clicks: clicks.size, parked: parked.size, sent: sent.size });
  return { send, owns, click, pull, update, forget, status };
};
export type HubCards = ReturnType<typeof createHubCards>;

// ── 节点 ────────────────────────────────────────────────────────────────────

type Request = (f: Frame, timeoutMs: number) => Promise<{ ok: true; frame: Frame } | { ok: false; reason: string }>;
export interface NodeCardsDeps {
  link: { request: Request; status: () => { state: string; owner?: string; since?: number } };
  /** 本地三路点击处理器 (审批 / ask / mirror); index.ts 里比 CardPort 晚建, 所以是取值函数。 */
  act: () => ((a: CardAction) => Promise<void>) | undefined;
  log: Logger;
  now?: () => number;
  /** 测试注入短值。 */
  retryMs?: number;
}

const SEND_TIMEOUT_MS = 10_000;
/** 中转发卡失败后, 多久再给一次机会 (或链路重连后立刻)。期间 reachable = false: 审批走 botDown → pass, 不 allow。 */
const RELAY_RETRY_MS = 30_000;
const UPDATE_TIMEOUT_MS = 5_000;
const SEEN_CAP = 1_000;

export const createNodeCards = (deps: NodeCardsDeps) => {
  const log = deps.log;
  /** 已交给本地处理器的点击 (中枢可能重送); 正在处理的; 处理器改过卡的 (不用再补不带 card 的收口)。 */
  const seen = new Set<string>();
  const inflight = new Set<string>();
  const touched = new Set<string>();
  let stopped = false;
  let running = false;
  let stats = { pulls: 0, clicks: 0 };
  const now = deps.now ?? Date.now;
  const retryMs = deps.retryMs ?? RELAY_RETRY_MS;
  /** 粘性的「中转能发卡」: 最近一次 card.send 失败 (链路层失败 / 中枢回 ok:false / unknown-type 之类) 记下时刻与当时的连接;
   *  成功清掉。失败期间 reachable = false —— approval 发卡失败后复查 canReach 得 false, 走 botDown (pass), 不落到 card_send_fail 的自动放行。
   *  重连 (link since 变了) 或过了 retryMs 再给一次机会, 否则一次失败之后永远不再试。 */
  let relayFail: { at: number; since: number } | undefined;
  const relayOk = (): boolean => !relayFail || relayFail.since !== linkSince() || now() - relayFail.at >= retryMs;
  const linkSince = (): number => deps.link.status().since ?? 0;
  const track = (r: SendResult): SendResult => {
    if (r.ok) relayFail = undefined;
    else {
      if (!relayFail || relayOk()) log.warn({ reason: r.reason }, "node cards: 中转发不出, 暂判不可达 (审批按 bot 断开处理, 不自动放行)");
      relayFail = { at: now(), since: linkSince() };
    }
    return r;
  };
  const touch = (clickId: string): void => {
    touched.add(clickId);
    if (touched.size > SEEN_CAP) touched.delete(touched.values().next().value!);
  };

  const sentOf = (r: Awaited<ReturnType<Request>>): SendResult =>
    !r.ok ? { ok: false, reason: r.reason, retryable: true }
      : r.frame.type === "card.sent" ? { ok: r.frame.ok === true, ...(typeof r.frame.msgId === "string" ? { msgId: r.frame.msgId } : {}), ...(r.frame.ok === true ? {} : { reason: String(r.frame.reason ?? "send_failed"), retryable: r.frame.retryable === true }) }
      : { ok: false, reason: String(r.frame.reason ?? r.frame.code ?? "中枢没收下这张卡"), retryable: r.frame.retry === true };

  const port: CardPort = {
    sendCard: async (room, c) => track(sentOf(await deps.link.request({ type: "card.send", card: c, room, ...(deps.link.status().owner ? { owner: deps.link.status().owner } : {}) }, SEND_TIMEOUT_MS))),
    send: async (room, m) => track(sentOf(await deps.link.request({ type: "card.send", msg: { md: m.md }, room }, SEND_TIMEOUT_MS))),
    replyAt: async (on, m) => {
      const clickId = relayClickOf(on);
      return clickId ? sentOf(await deps.link.request({ type: "card.send", msg: { md: m.md }, clickId }, SEND_TIMEOUT_MS)) : { ok: false, reason: "no_addr", retryable: false };
    },
    updateCard: async (on, c) => {
      const clickId = relayClickOf(on);
      if (!clickId) return false;
      touch(clickId);
      const r = await deps.link.request({ type: "card.update", clickId, card: c }, UPDATE_TIMEOUT_MS);
      return r.ok && r.frame.type === "ack" && r.frame.applied === true;
    },
    reachable: () => deps.link.status().state === "up" && relayOk(),
  };

  const settle = (clickId: string): void => { void deps.link.request({ type: "card.update", clickId }, UPDATE_TIMEOUT_MS); };
  const handle = async (w: Frame): Promise<void> => {
    const a = actionOfClick(w);
    if (!a) { log.warn({ click: w }, "node cards: 中枢送来的点击读不懂"); return; }
    const clickId = relayClickOf(a)!;
    // 重送: 还在处理 = 不理 (先补收口会让中枢以为处理完了、丢掉随后的最终卡); 处理完了 = 上次的收口丢了, 只补一个收口。
    if (inflight.has(clickId)) return;
    if (seen.has(clickId)) { settle(clickId); return; }
    seen.add(clickId);
    if (seen.size > SEEN_CAP) seen.delete(seen.values().next().value!);
    inflight.add(clickId);
    stats = { ...stats, clicks: stats.clicks + 1 };
    log.info({ clickId, card: a.card, key: a.key, actor: a.actor }, "node cards: 中枢转来点击");
    const act = deps.act();
    try {
      if (act) await act(a).catch((e: unknown) => log.warn({ clickId, err: (e as Error).message }, "node cards: 点击处理失败"));
      else log.warn({ clickId }, "node cards: 点击处理器还没就绪");
    } finally { inflight.delete(clickId); }
    if (!touched.delete(clickId)) settle(clickId);
  };

  const loop = async (): Promise<void> => {
    running = true;
    try {
      while (!stopped) {
        if (deps.link.status().state !== "up") { await sleep(1_000); continue; }
        const r = await deps.link.request({ type: "card.pull", waitMs: PULL_WAIT_MAX_MS }, PULL_WAIT_MAX_MS + 8_000);
        stats = { ...stats, pulls: stats.pulls + 1 };
        if (!r.ok) { await sleep(2_000); continue; }
        if (r.frame.type !== "card.clicks") {
          const old = r.frame.code === "unknown-type";
          log.warn({ type: r.frame.type, code: r.frame.code }, old ? "node cards: 中枢不认 card.pull (不支持审批中转?), 30s 后再问" : "node cards: card.pull 没拿到 card.clicks, 稍后重拉");
          await sleep(old ? 30_000 : 2_000);
          continue;
        }
        for (const w of Array.isArray(r.frame.clicks) ? (r.frame.clicks as Frame[]) : []) void handle(w);
      }
    } finally { running = false; }
  };

  const start = (): void => { if (!running && !stopped) void loop(); };
  const stop = (): void => { stopped = true; };
  const status = () => ({ running, ...stats, ...(relayFail && !relayOk() ? { relayDownSince: relayFail.at } : {}) });
  return { port, start, stop, status, handle };
};

/** 节点的 CardPort: 没配 bot 且接着中枢 (useRelay) = 发卡 / 回话走链路; 点击是经中枢转来的 = 改卡 / 就地回话走链路; 其余原样走本机 registry。 */
export const cardPortWithRelay = (base: CardPort, relay: CardPort, useRelay: () => boolean): CardPort => {
  // 按 room 分流: 本机传输送得到的 (web room 之类) 照走本机, 送不到的才交中枢 —— 否则没配 bot 的节点上 web room 的卡也进了主人 IM 单聊。
  const via = (room: string): CardPort => (useRelay() && !base.reachable(room) ? relay : base);
  return {
    sendCard: (room, c, asker) => via(room).sendCard(room, c, asker),
    send: (room, m) => via(room).send(room, m),
    reachable: (room) => via(room).reachable(room),
    updateCard: (on, c) => (relayClickOf(on) ? relay : base).updateCard(on, c),
    replyAt: (on, m) => (relayClickOf(on) ? relay : base).replyAt(on, m),
  };
};

/** 同机实测用的中枢卡面 (临时中枢没有真 IM): 发卡 / 改卡 / 回话逐条追加进 file (JSON 行), 一律当发成功。
 *  只在设了 `<前缀>DEV_CARD_CAPTURE=<文件>` 时由 index.ts 换上, 点击配套由 `POST /node/dev/card-click` 注入 (过同一个点击闸)。 */
export const captureCardPort = (file: string, now: () => number = Date.now): CardPort => {
  const put = (op: string, x: Record<string, unknown>): void => { appendFileSync(file, `${JSON.stringify({ at: now(), op, ...x })}\n`); };
  return {
    sendCard: async (room, card) => { put("sendCard", { room, card }); return { ok: true, msgId: `cap-${now()}` }; },
    send: async (room, m) => { put("send", { room, md: m.md }); return { ok: true }; },
    updateCard: async (on, card) => { put("updateCard", { card, actor: on.actor, key: on.key }); return true; },
    replyAt: async (on, m) => { put("replyAt", { actor: on.actor, md: m.md }); return { ok: true }; },
    reachable: () => true,
  };
};
