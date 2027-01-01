// 飞书 Transport 适配器 (corps 阶段 2 · P2-feishu)。设计见 docs/design/transport.md; 契约见 shared/transport.ts。
// 逻辑全是纯函数 + 可注入的 FeishuClient (client.ts), 真 SDK 只在 sdk.ts —— 所以测试不联网。
//
// caps 取值 (逐项对应官方文档的核实结论, 见 CHANGELOG / 交付说明):
//   markdown "lark"                post 富文本的 md 标签 (CommonMark + GFM)
//   maxTextBytes 12_000            post / 卡片内容上限 30KB (230025), 留足 JSON 转义的余量
//   placeholder null               没有占位气泡: 「先发 interactive 卡再 patch」会让聊天列表 / 引用里显示 `[卡片]`, 整条退役 ——
//                                  replyOnInbound / 斜杠命令 brief 拿不到占位就退成一条普通 post 文字消息 (registry.send)
//   ack windowMs 30min             人话的「处理中」= 给入站那条消息加一个 reaction (Get), 不发新消息、聊天列表 / 引用里也不会出现 `[卡片]`; 答复前摘掉, 没人摘就到点撤
//   cards "native"                 卡片 JSON 2.0, 回调 card.action.trigger 走长连接
//   cardUpdateWindowMs 14 天       PATCH 更新卡片「仅支持 14 天内发送的消息」(230031)
//   threads / createThread true    reply_in_thread; 群里发一条顶层消息, 之后对它 reply_in_thread 就是一个话题
//   replyToId true                 入站带 parent_id 真消息 id
//   media "upload-then-send"       先 /im/v1/images|files 换 key, 再发消息
//   history true                   GET /im/v1/messages (container_id_type=chat 拉整个群; =thread 拉一个话题 —— 话题 room 用它)
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Logger } from "pino";
import type { Config } from "../../../shared/config.js";
import type {
  Ack, Addr, Card, CardAction, CardRef, DownloadResult, HistoryQuery, HumanLine, InboundSink, MediaRef, OutFile, OutMsg,
  ReplyHandle, SendResult, Transport, TransportCaps, TransportStatus,
} from "../../../shared/transport.js";
import { actionOfCallback, larkCardJson, renderLarkCard } from "./card.js";
import { makeAddr } from "./addr.js";
import { DEFAULT_ACCOUNT, validAccountName } from "../../../shared/account-ns.js";
import { createLarkClient } from "./sdk.js";
import type { Api, FeishuClient, Receiver } from "./client.js";
import { INBOUND_MAX_AGE_MS, bodyOf, groupGateOf, humanLineOf, inboundAgeMs, passesGroupGate, type InboundCtx } from "./inbound.js";
import { loadJsonMap } from "../../../shared/json-map-store.js";
import { chunkMd, postContent, quoteBlock, toLarkMd } from "./md.js";
import { isTopicChatInfo, type LarkCardResponse, type LarkHistoryItem } from "./types.js";

export type FeishuCfg = NonNullable<Config["transports"]["feishu"]>;

export interface FeishuOpts {
  cfg: Config["transports"]["feishu"];
  log: Logger;
  /** 账号名 (shared/account-ns.ts); 缺 / `default` = 默认账号 (老前缀 `feishu:`), 命名账号前缀 `feishu@<name>:`。 */
  account?: string;
  /** 注入假 client (测试); 缺省 = 用 @larksuiteoapi/node-sdk 的真 client。 */
  client?: FeishuClient;
  /** 入站附件落盘目录; 缺省 = <tmpdir>/corps-feishu-inbox (integrate 接线时换成 daemon 的 inboxDir)。 */
  inboxDir?: string;
  now?: () => number;
  /** 入站事件年龄上限 (ms), 缺省 INBOUND_MAX_AGE_MS; 0 = 不过滤。 */
  maxInboundAgeMs?: number;
  /** 已处理 message_id 的落盘文件 (message_id → 处理完成时间); 缺省 = 只在内存去重 (重启后丢)。 */
  seenFile?: string;
}

/** 「处理中」reaction 的 emoji_type (飞书表情「Get」= 收到)。 */
export const ACK_EMOJI = "Get";

export const FEISHU_CAPS: TransportCaps = {
  markdown: "lark",
  maxTextBytes: 12_000,
  placeholder: null,
  ack: { windowMs: 30 * 60_000 },
  cards: "native",
  cardUpdateWindowMs: 14 * 24 * 3_600_000,
  threads: true,
  createThread: true,
  replyToId: true,
  media: "upload-then-send",
  history: true,
};

// ── 小工具 ──────────────────────────────────────────────────────────────────

/** 定长的先进先出集合: 事件去重 (飞书文档: 特殊情况会重复推送, 按 message_id 去重, 别靠 event_id)。 */
const seenSet = (cap: number): { has(k: string): boolean; add(k: string): void } => {
  const keys = new Set<string>();
  return {
    has: (k) => keys.has(k),
    add: (k) => { keys.add(k); if (keys.size > cap) keys.delete(keys.values().next().value as string); },
  };
};

/** 落盘去重表的上限与保质期: 飞书最迟 6h 重推, 24h 足够盖住; 超上限先丢最老的。 */
export const SEEN_TTL_MS = 24 * 3_600_000;
export const SEEN_CAP = 2000;

/** 去重表的 gc: 丢掉过期的, 再只留最新的 cap 条 (纯函数)。 */
export const gcSeen = (map: Record<string, number>, nowMs: number, ttlMs = SEEN_TTL_MS, cap = SEEN_CAP): Record<string, number> =>
  Object.fromEntries(
    Object.entries(map)
      .filter(([, t]) => typeof t === "number" && nowMs - t <= ttlMs)
      .sort((a, b) => b[1] - a[1])
      .slice(0, cap),
  );

const failed = (r: { reason: string; retryable: boolean }): SendResult => ({ ok: false, reason: r.reason, retryable: r.retryable });

/** 一批发出去的消息的汇总: 第一条 id 当 msgId, 全部进 msgIds; 中途失败 = ok:false 但已发出的 id 仍带上。 */
const summarize = (ids: string[], fail?: { reason: string; retryable: boolean }): SendResult => ({
  ok: !fail,
  ...(ids[0] ? { msgId: ids[0] } : {}),
  ...(ids.length ? { msgIds: ids } : {}),
  ...(fail ? { reason: fail.reason, retryable: fail.retryable } : {}),
});

const extOf = (name: string): string => /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";

/** 文件 → 上传类型 + 发送消息类型。飞书只认 opus 语音与 mp4 视频, 其它格式老实当文件发。 */
const fileKindOf = (f: OutFile): { fileType: string; msgType: "audio" | "media" | "file" } => {
  const ext = extOf(f.name || f.path);
  if (f.kind === "voice" && ext === "opus") return { fileType: "opus", msgType: "audio" };
  if (f.kind === "video" && ext === "mp4") return { fileType: "mp4", msgType: "media" };
  const byExt: Record<string, string> = { pdf: "pdf", doc: "doc", docx: "doc", xls: "xls", xlsx: "xls", ppt: "ppt", pptx: "ppt" };
  return { fileType: byExt[ext] ?? "stream", msgType: "file" };
};

/** 一个出站目的地: 新发一条 (create) 还是回复某条 (reply, 话题里 inThread)。 */
type Dest = { how: "create"; to: Receiver } | { how: "reply"; messageId: string; inThread: boolean };

const destOf = (addr: Addr, quoteId?: string): Dest =>
  addr.kind === "thread" ? { how: "reply", messageId: quoteId ?? addr.root, inThread: true }
  : quoteId ? { how: "reply", messageId: quoteId, inThread: false }
  : { how: "create", to: { type: addr.kind === "direct" ? "open_id" : "chat_id", id: addr.chat } };

/** 历史消息 → 给模型看的纯文本 (一行一条: `[时间] 谁: 内容`)。 */
export const renderHistory = (items: LarkHistoryItem[], q: HistoryQuery, ctx: InboundCtx = {}): string =>
  items
    .filter((m) => !m.deleted)
    .map((m) => {
      const body = bodyOf(m.message_id, m.msg_type, m.body?.content ?? "{}", m.mentions ?? [], ctx);
      const who = m.sender?.sender_type === "app" ? "bot" : m.sender?.id ?? "?";
      const t = Number(m.create_time);
      const at = Number.isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 16).replace("T", " ") : "";
      const files = body.files.map((f) => `[${f.kind}]`).join("");
      return { at: t, line: `[${at}] ${who}: ${[body.text, files].filter(Boolean).join(" ")}` };
    })
    .filter((m) => !q.query || m.line.toLowerCase().includes(q.query.toLowerCase()))
    .slice(-(q.limit ?? 20))
    .map((m) => m.line)
    .join("\n");

// ── 适配器 ──────────────────────────────────────────────────────────────────

export const createFeishuTransport = (opts: FeishuOpts): Transport => {
  const cfg = opts.cfg;
  if (!cfg) throw new Error("transports.feishu 未配置");
  if (opts.account && opts.account !== DEFAULT_ACCOUNT && !validAccountName(opts.account)) throw new Error(`feishu: 非法账号名 ${JSON.stringify(opts.account)}`);
  // 默认账号不盖 account (与老版本一字不变); 命名账号所有出入站对象都盖
  const account = opts.account && opts.account !== DEFAULT_ACCOUNT ? opts.account : undefined;
  const acct = account ? { account } : {};
  const { addrOf, openIdOf, owns, roomOf, bareOf } = makeAddr(account);
  const log = account ? opts.log.child({ account }) : opts.log;
  const now = opts.now ?? Date.now;
  const client = opts.client ?? createLarkClient(cfg, log);
  const api = client.api;
  const caps = FEISHU_CAPS;
  const inboxDir = opts.inboxDir ?? join(tmpdir(), "corps-feishu-inbox");

  let sink: InboundSink | undefined;
  let conn: { close(): void } | undefined;
  let up = false;
  let ctx: InboundCtx = { ...(cfg.botName ? { botName: cfg.botName } : {}), ...acct };
  const seenMsg = seenSet(2000);
  // 处理完才落盘 (见 onMessage): 内存集合防并发重复, 落盘表防重启后的重投; 进程在处理中被杀 = 没落盘 = 重投时会再处理一次 (至少一次)。
  const seenStore = opts.seenFile ? loadJsonMap<number>(opts.seenFile, (m) => gcSeen(m, now())) : undefined;
  const seenBefore = (id: string): boolean => seenMsg.has(id) || (() => { const t = seenStore?.get(id); return t !== undefined && now() - t <= SEEN_TTL_MS; })();
  const maxAge = opts.maxInboundAgeMs ?? INBOUND_MAX_AGE_MS;
  // 话题类群 (容器) 与话题的 thread_id: 事件里白送的先记下 (chat_type=topic_group / thread_id), 其余按需问一次 API 再缓存。
  // 容器没有 room, daemon 只拿它的 room id (`feishu:chat:<C>`) 来问「这是话题群吗」(isContainer)。
  const topicChats = new Map<string, boolean>();
  const threadIds = new Map<string, string>(); // `<chat>/<root>` → thread_id (omt_…)
  const remember1 = <V>(m: Map<string, V>, k: string, v: V): void => {
    m.delete(k);
    m.set(k, v);
    if (m.size > 2000) m.delete(m.keys().next().value as string);
  };
  const seenAction = seenSet(500);
  // 已发出的卡: id → 地址 + 消息 id。回调只带 open_message_id, 要靠它补回 CardAction.addr; 进程重启后丢失 (只影响 addr, 改卡仍靠消息 id)
  const cards = new Map<string, { addr: Addr; msgId: string }>();
  const remember = (id: string, v: { addr: Addr; msgId: string }): void => {
    cards.delete(id);
    cards.set(id, v);
    if (cards.size > 500) cards.delete(cards.keys().next().value as string);
  };

  const lifecycle = (state: "up" | "down" | "kicked" | "fatal", reason?: string): void => {
    up = state === "up";
    sink?.lifecycle({ transport: "feishu", ...acct, state, ...(reason ? { reason } : {}) });
  };

  const post = (d: Dest, msgType: string, content: string): Promise<Api<{ messageId: string }>> =>
    d.how === "create" ? api.create(d.to, msgType, content) : api.reply(d.messageId, msgType, content, d.inThread);

  // ── 出站 ──
  const sendFile = async (d: Dest, f: OutFile): Promise<Api<{ messageId: string }>> => {
    if (f.kind === "image") {
      const up1 = await api.uploadImage(f.path);
      if (up1.ok) return post(d, "image", JSON.stringify({ image_key: up1.key }));
      // 图片上传失败 (>10MB / 不认的格式): 退成文件再试一次
    }
    const k = fileKindOf(f);
    const upf = await api.uploadFile(f.path, k.fileType, f.name || f.path.split("/").pop() || "file");
    return upf.ok ? post(d, k.msgType, JSON.stringify({ file_key: upf.key })) : upf;
  };

  const send = async (addr: Addr, m: OutMsg): Promise<SendResult> => {
    const text = toLarkMd(`${m.quote && !m.quote.id && m.quote.text ? `${quoteBlock(m.quote.text)}\n\n` : ""}${m.md}`);
    const chunks = chunkMd(text, caps.maxTextBytes).filter((c) => c.trim() !== "");
    const files = m.files ?? [];
    if (!chunks.length && !files.length) return { ok: false, reason: "empty message", retryable: false };
    const ids: string[] = [];
    // 逐条顺序发 (顺序就是阅读顺序); 只有第一条挂引用 (真 id → 回复那条), 其余原地跟发
    for (const [i, c] of chunks.entries()) {
      const r = await post(destOf(addr, i === 0 ? m.quote?.id : undefined), "post", postContent(c));
      if (!r.ok) return summarize(ids, r);
      ids.push(r.messageId);
    }
    for (const f of files) {
      const r = await sendFile(destOf(addr), f);
      if (!r.ok) return summarize(ids, r);
      ids.push(r.messageId);
      if (f.caption?.trim()) {
        const cr = await post(destOf(addr), "post", postContent(toLarkMd(f.caption)));
        if (!cr.ok) return summarize(ids, cr);
        ids.push(cr.messageId);
      }
    }
    return summarize(ids);
  };

  const createThread = async (container: string, m: OutMsg): Promise<SendResult & { root?: string }> => {
    // 容器 (群 / 话题群) 里发一条顶层消息, 它的 message_id 就是话题的根; 之后对它 reply_in_thread 即成话题
    const r = await send({ kind: "group", chat: container }, m);
    return { ...r, ...(r.msgId ? { root: r.msgId } : {}) };
  };

  // ── 卡片 ──
  const sendCard = async (addr: Addr, c: Card): Promise<SendResult> => {
    const r = await post(destOf(addr), "interactive", larkCardJson(c));
    if (!r.ok) return failed(r);
    remember(c.id, { addr, msgId: r.messageId });
    return { ok: true, msgId: r.messageId };
  };

  // 点击的「回调响应」槽: 飞书要求在 card.action.trigger 的回调响应里直接带新卡 (3 秒内), 只靠事后 PATCH 客户端不会立刻刷新
  // (官方: card-callback-communication; 实测: 点了确认卡 UI 不变 → 人又点一次)。槽按事件 id 记, onCard 开、updateCard 里第一张新卡填进去。
  const CLICK_RESPONSE_MS = 2_000; // 飞书 3s 超时, 留 1s 给网络往返
  const clickSlots = new Map<string, { offer(c: Card): boolean }>();
  const clickIdOf = (on: CardAction | CardRef): string | undefined =>
    "handle" in on ? (on.handle.data as { clickId?: string } | undefined)?.clickId : undefined;

  const updateCard = async (on: CardAction | CardRef, c: Card): Promise<boolean> => {
    const h = "handle" in on ? (on.handle.data as { messageId?: string } | undefined) : undefined;
    const msgId = h?.messageId ?? ("msgId" in on ? on.msgId : undefined) ?? cards.get(on.card)?.msgId;
    // 第一张新卡 = 回调响应 (槽已过期 / 重复的 = false, 只走 PATCH)。PATCH 一律照发作兜底: 响应被飞书拒 (200672/200673) 或槽超时时它仍能把卡改过来。
    const clickId = clickIdOf(on);
    const offered = clickId ? clickSlots.get(clickId)?.offer(c) ?? false : false;
    if (!msgId) return offered;
    // 回调响应要先写回长连接, PATCH 再发 (官方: 并行 / 抢先的异步更新会被回调响应盖回去)
    if (offered) await new Promise<void>((r) => setImmediate(r));
    const t0 = now();
    const r = await api.patch(msgId, larkCardJson(c));
    if (clickId) log.info({ clickId, card: on.card, offeredToCallback: offered, patchMs: now() - t0, ok: r.ok }, "feishu card click: patch done");
    if (!r.ok) { log.warn({ reason: r.reason, code: "code" in r ? r.code : undefined, offeredToCallback: offered }, "feishu updateCard failed"); return false; }
    const prev = cards.get(on.card);
    if (prev) remember(c.id, { ...prev, msgId });
    return true;
  };

  // ── 句柄数据 (入站带来, ack 句柄在其上加 reaction id) ──
  const dataOf = (h: ReplyHandle): { chatId?: string; messageId?: string; root?: string; openId?: string; reaction?: string } =>
    (h.data ?? {}) as { chatId?: string; messageId?: string; root?: string; openId?: string; reaction?: string };

  // ── 「处理中」记号: 给入站那条消息加 reaction, 答复前 / 到点摘掉 (不发消息, 所以没有 cover) ──
  const ack: Ack = {
    open: async (h) => {
      const d = dataOf(h);
      if (!d.messageId) return undefined;
      const r = await api.react(d.messageId, ACK_EMOJI);
      if (!r.ok) {
        // 多半是应用没开 reaction 写权限 (开放平台 → 权限管理); 答复照常发, 只是少一个「处理中」记号
        log.warn({ messageId: d.messageId, reason: r.reason, code: "code" in r ? r.code : undefined }, "feishu ack (reaction) 添加被拒");
        return undefined;
      }
      return { transport: "feishu", ...acct, data: { ...d, reaction: r.reactionId } };
    },
    close: async (h) => {
      const d = dataOf(h);
      if (!d.messageId || !d.reaction) return;
      const r = await api.unreact(d.messageId, d.reaction);
      // 消息已撤回 / reaction 已被摘: 记一笔就行, 没有可补救的
      if (!r.ok) log.warn({ messageId: d.messageId, reason: r.reason }, "feishu ack (reaction) 摘除被拒");
    },
  };

  // ── 入站 ──
  const onMessage = (ev: Parameters<typeof humanLineOf>[0]): void => {
    const id = ev.message?.message_id;
    if (!id || seenBefore(id)) return;
    seenMsg.add(id);
    const m = ev.message;
    const age = inboundAgeMs(m.create_time, now());
    if (maxAge > 0 && age !== undefined && age > maxAge) {
      log.warn({ messageId: id, ageMs: age, maxAgeMs: maxAge }, "feishu inbound: 事件过期 (疑似重投), 丢弃");
      return;
    }
    if (m.chat_type === "topic_group") remember1(topicChats, m.chat_id, true);
    if (m.thread_id) remember1(threadIds, `${m.chat_id}/${m.root_id || m.message_id}`, m.thread_id);
    const l: HumanLine | undefined = humanLineOf(ev, ctx, now());
    if (!l) return;
    // 群 mention 门 (docs/design/multi-deploy-cochannel.md 阶段 1): 没 @ 本 bot 的群话直接丢, 不进账本、不唤醒、不开 duty。
    // 丢在这里 (记进 seen 表防重投重判) 而不是落账本当上下文: 同群另有 bot / 部署时, 别人之间的对话本机不该看见。
    const gate = groupGateOf(cfg, m.chat_id);
    if (!passesGroupGate(l, gate)) {
      seenStore?.set(id, now());
      log.info({ messageId: id, chat: m.chat_id, botIdentified: !!(ctx.botOpenId || ctx.botName) }, "feishu inbound: groupGate=mention, 群里没 @ 本 bot, 丢弃");
      if (!ctx.botOpenId && !ctx.botName) log.warn({ chat: m.chat_id }, "feishu groupGate=mention 但本机器人身份未知 (botInfo 失败且没配 botName), 群里的话会全部被丢");
      return;
    }
    // sink 返回 promise = 处理完 (含图片下载 + 落账); 完成后才把 id 记进落盘表。没返回 promise 的老接线 / 测试桩 = 立即记。
    const done = Promise.resolve(sink?.message(l));
    void done.then(() => { seenStore?.set(id, now()); }, () => undefined);
  };

  /** 点击 → 回调响应: sink 各处理器第一次 updateCard 的那张卡 (回调里直接换卡); 都收口了没人改卡 / 2s 到了 = undefined (卡不动)。
   *  与企微不同 (点击帧只回 ack, 改卡走独立 5s 窗口), 飞书的「立刻刷新」就是这个响应本身。 */
  const onCard = (ev: Parameters<typeof actionOfCallback>[0]): Promise<LarkCardResponse | undefined> => {
    if (ev.event_id) {
      if (seenAction.has(ev.event_id)) return Promise.resolve(undefined);
      seenAction.add(ev.event_id);
    }
    const a = actionOfCallback(ev, now(), account);
    if (!a) return Promise.resolve(undefined);
    const known = cards.get(a.card)?.addr;
    const clickId = ev.event_id;
    const t0 = now();
    let offer!: (c: Card) => boolean;
    const offered = new Promise<Card>((resolve) => { offer = (c) => { resolve(c); return true; }; });
    // 槽只收第一张: offer 后立刻摘掉, 之后的 updateCard 只 PATCH
    if (clickId) clickSlots.set(clickId, { offer: (c) => { clickSlots.delete(clickId); return offer(c); } });
    const settled = (() => {
      try {
        const r = sink?.action({ ...a, ...(known ? { addr: known } : {}) });
        return r && typeof (r as Promise<void>).then === "function" ? (r as Promise<void>).then(() => undefined, () => undefined) : undefined;
      } catch (e) { log.warn({ err: (e as Error).message }, "feishu card sink threw"); return Promise.resolve(undefined); }
    })();
    let timer: NodeJS.Timeout | undefined;
    type Outcome = { c: Card } | "idle" | "timeout";
    const timeout = new Promise<Outcome>((r) => { timer = setTimeout(() => r("timeout"), CLICK_RESPONSE_MS); });
    // sink 没给 promise (老接线 / 测试桩) 就只等「有人改卡」或超时, 不能当作已收口
    const racers: Promise<Outcome>[] = [offered.then((c) => ({ c })), timeout, ...(settled ? [settled.then((): Outcome => "idle")] : [])];
    return Promise.race(racers)
      .then((v): LarkCardResponse | undefined => {
        if (clickId) clickSlots.delete(clickId);
        log.info({ clickId, card: a.card, key: a.key, respondMs: now() - t0, response: typeof v === "string" ? v : "card" }, "feishu card click: callback response");
        return typeof v === "string" ? undefined : { card: { type: "raw", data: renderLarkCard(v.c) } };
      })
      .finally(() => clearTimeout(timer));
  };

  const download = async (ref: MediaRef): Promise<DownloadResult> => {
    const i = ref.ref.indexOf("/");
    const messageId = i < 0 ? "" : ref.ref.slice(0, i);
    const key = i < 0 ? "" : ref.ref.slice(i + 1);
    if (!messageId || !key) return { ok: false, reason: `bad feishu media ref: ${ref.ref}` };
    const type = (ref.data as { type?: string } | undefined)?.type === "image" || ref.kind === "image" ? "image" : "file";
    const safe = (ref.name ?? key).replace(/[^\w.\-一-龥]/g, "_").slice(-80);
    const r = await api.download({ messageId, key, type, dest: join(inboxDir, `${messageId}_${safe}`) });
    return r.ok ? { ok: true, path: r.path } : { ok: false, reason: r.reason };
  };

  /** 容器 / 话题 room 引用 → 拉哪段历史: `feishu:chat:<C>` / `<C>` = 整个群; `feishu:thread:<C>/<R>` / `<C>/<R>` = 一个话题 (用 thread_id)。 */
  const scopeOf = (ref: string): { chat: string; root?: string } => {
    const bare = bareOf(ref);
    const i = bare.indexOf("/");
    return i < 0 ? { chat: bare } : { chat: bare.slice(0, i), root: bare.slice(i + 1) };
  };

  const threadIdOf = async (chat: string, root: string): Promise<string | undefined> => {
    const key = `${chat}/${root}`;
    const hit = threadIds.get(key);
    if (hit) return hit;
    const r = await api.threadOf(root);
    if (!r.ok || !r.threadId) return undefined;
    remember1(threadIds, key, r.threadId);
    return r.threadId;
  };

  const history = async (container: string, q: HistoryQuery): Promise<string> => {
    const { chat, root } = scopeOf(container);
    // 话题 room 的历史走 container_id_type=thread (只含这个话题的消息); 拿不到 thread_id (根消息不属于任何话题) 才退成按群拉
    const tid = root ? await threadIdOf(chat, root) : undefined;
    const r = await api.list({
      container: tid ? { type: "thread", id: tid } : { type: "chat", id: chat }, limit: Math.min(50, q.limit ?? 20),
      ...(q.since ? { startSec: Math.floor(q.since / 1000) } : {}), ...(q.until ? { endSec: Math.floor(q.until / 1000) } : {}),
    });
    return r.ok ? renderHistory(r.items, q, ctx) : `(读取历史失败: ${r.reason})`;
  };

  /** 这个 room id 是不是话题类群 (容器): 它自己没有 room, 只是「开新话题」的虚地址。别的传输 / 不认识的群 = false; 查不到按否 (退回普通群发送)。 */
  const isContainer = async (room: string): Promise<boolean> => {
    const a = addrOf(room);
    if (!a || a.kind !== "group") return false;
    const hit = topicChats.get(a.chat);
    if (hit !== undefined) return hit;
    const r = await api.chatInfo(a.chat);
    if (!r.ok) return false;
    const v = isTopicChatInfo(r.info);
    remember1(topicChats, a.chat, v);
    return v;
  };

  const t: Transport = {
    id: "feishu",
    ...acct,
    caps,
    owns,
    addrOf,
    roomOf,

    start: async (s) => {
      sink = s;
      const info = await api.botInfo();
      // 凭据错 / 没开机器人能力是配置问题, 重试无用 → 让 registry 记成 fatal; 只是网络抖动就先带着 botName 兜底启动
      if (!info.ok && !info.retryable) throw new Error(`feishu bot info failed: ${info.reason}`);
      if (info.ok) ctx = { ...ctx, botOpenId: info.openId };
      else log.warn({ reason: info.reason }, "feishu botInfo failed, falling back to botName for @ detection");
      conn = await client.connect({ message: onMessage, card: onCard, lifecycle });
    },
    stop: async () => {
      conn?.close();
      conn = undefined;
      const was = up;
      up = false;
      if (was) sink?.lifecycle({ transport: "feishu", ...acct, state: "down" });
      sink = undefined;
    },
    status: (): TransportStatus => ({
      up,
      detail: { ...acct, domain: cfg.domain, ...(ctx.botOpenId ? { botOpenId: ctx.botOpenId } : {}), cards: cards.size },
    }),
    reachable: (room) => up && owns(room) && addrOf(room) !== undefined,

    send,
    createThread,
    ack,
    sendCard,
    updateCard,
    download,
    history,
    isContainer,
    resolveName: async (id) => {
      const r = await api.userName(openIdOf(id));
      return r.ok ? r.name : undefined;
    },
    roomTitle: async (room) => {
      const a = addrOf(room);
      if (!a || a.kind !== "group") return undefined;
      const r = await api.chatInfo(a.chat);
      return r.ok ? r.info.name?.trim() || undefined : undefined;
    },
  };
  return t;
};
