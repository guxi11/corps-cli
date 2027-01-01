// 飞书入站事件 → HumanLine (纯函数)。
//   im.message.receive_v1: https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
//   消息内容结构:           https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
// 约定:
//  - 群里 @ 在文本里是占位 `@_user_N` (N = mentions[].key), 这里换回 `@名字`, @ 机器人自己的整段剔除;
//  - 话题: 事件带 thread_id (或来自话题群 chat_type=topic_group) 才算话题消息, 根 = root_id (话题里第一条没有 root_id, 根就是它自己);
//  - 单聊 (p2p) 地址用发言人的 open_id (发单聊直接按 open_id 投), 话题不适用于单聊;
//  - 引用: parent_id 就是真消息 id (caps.replyToId), 但引用文本拿不到。
import type { Addr, HumanLine, MediaKind, MediaRef } from "../../../shared/transport.js";
import { makeAddr } from "./addr.js";
import type { LarkMention, LarkMessageEvent } from "./types.js";
import { strOrEmpty } from "../../../shared/std.js";

export interface InboundCtx {
  /** 机器人自己的 open_id (启动时 GET /bot/v3/info 取); 取不到时退回按 botName 匹配。 */
  botOpenId?: string;
  botName?: string;
  /** 本实例的账号名; 缺 = 默认账号 (人 id 前缀 / 句柄 / 入站行据此盖章)。 */
  account?: string;
}

const parseJson = (s: string): Record<string, unknown> => {
  try {
    const o = JSON.parse(s) as unknown;
    return o && typeof o === "object" ? (o as Record<string, unknown>) : {};
  } catch { return {}; }
};

export const isBotMention = (m: LarkMention, ctx: InboundCtx): boolean =>
  ctx.botOpenId ? m.id?.open_id === ctx.botOpenId : !!ctx.botName && m.name === ctx.botName;

/** 资源定位符: 下载接口要 message_id + file_key + type, 三样都塞进 ref / data, 让 MediaRef 自包含 (可落盘过 reload)。 */
const mediaRef = (messageId: string, key: string, type: "image" | "file", kind: MediaKind, name?: string): MediaRef => ({
  kind, ref: `${messageId}/${key}`, data: { type }, ...(name ? { name } : {}),
});

/** 文本里的 @ 占位 → 人话。 */
const resolveMentions = (text: string, mentions: LarkMention[], ctx: InboundCtx): string =>
  mentions
    .reduce((t, m) => t.split(m.key).join(isBotMention(m, ctx) ? "" : `@${m.name ?? m.id?.open_id ?? ""}`), text)
    .split("@_all").join("@所有人");

interface Body { text: string; files: MediaRef[] }

const postBody = (messageId: string, content: Record<string, unknown>, mentions: LarkMention[], ctx: InboundCtx): Body => {
  // 收到的富文本可能是 {title, content} 或按语言包一层 {zh_cn: {title, content}}
  const inner = Array.isArray(content.content) ? content : (Object.values(content).find((v) => v && typeof v === "object" && Array.isArray((v as { content?: unknown }).content)) as Record<string, unknown> | undefined) ?? {};
  const files: MediaRef[] = [];
  const lines = (Array.isArray(inner.content) ? (inner.content as unknown[]) : []).map((para) =>
    (Array.isArray(para) ? (para as Array<Record<string, unknown>>) : []).map((el) => {
      switch (el.tag) {
        case "text": return strOrEmpty(el.text);
        case "md": return strOrEmpty(el.text);
        case "a": return strOrEmpty(el.href) ? `[${strOrEmpty(el.text) || strOrEmpty(el.href)}](${strOrEmpty(el.href)})` : strOrEmpty(el.text);
        case "at": return strOrEmpty(el.user_id); // `@_user_N`, 下面统一换
        case "img": files.push(mediaRef(messageId, strOrEmpty(el.image_key), "image", "image")); return "";
        case "media": files.push(mediaRef(messageId, strOrEmpty(el.file_key), "file", "video")); return "";
        case "code_block": return `\n\`\`\`${strOrEmpty(el.language).toLowerCase()}\n${strOrEmpty(el.text)}\n\`\`\`\n`;
        case "hr": return "\n---\n";
        case "emotion": return `[${strOrEmpty(el.emoji_type)}]`;
        default: return "";
      }
    }).join(""),
  );
  const title = strOrEmpty(inner.title);
  return { text: resolveMentions([title && `**${title}**`, ...lines].filter(Boolean).join("\n"), mentions, ctx), files: files.filter((f) => !f.ref.endsWith("/")) };
};

/** 各类型消息 → 文本 + 附件。不认识的类型给一行占位, 不让人话悄悄消失。 */
export const bodyOf = (messageId: string, type: string, rawContent: string, mentions: LarkMention[], ctx: InboundCtx): Body => {
  const c = parseJson(rawContent);
  switch (type) {
    case "text": return { text: resolveMentions(strOrEmpty(c.text), mentions, ctx), files: [] };
    case "post": return postBody(messageId, c, mentions, ctx);
    case "image": return { text: "", files: [mediaRef(messageId, strOrEmpty(c.image_key), "image", "image")] };
    case "file": return { text: "", files: [mediaRef(messageId, strOrEmpty(c.file_key), "file", "file", strOrEmpty(c.file_name) || undefined)] };
    case "audio": return { text: "", files: [mediaRef(messageId, strOrEmpty(c.file_key), "file", "voice")] };
    case "media": return { text: "", files: [mediaRef(messageId, strOrEmpty(c.file_key), "file", "video", strOrEmpty(c.file_name) || undefined)] };
    default: return { text: `[飞书 ${type} 消息, 暂不支持解析]`, files: [] };
  }
};

const addrOfEvent = (ev: LarkMessageEvent, openId: string): Addr => {
  const m = ev.message;
  if (m.chat_type === "p2p") return { kind: "direct", chat: openId };
  // 话题群 (chat_type=topic_group) 里每条消息都属于某个话题: 没有 root_id 的就是新话题的第一条, 根是它自己 (哪怕事件没带 thread_id)。
  // 普通群里只有「在话题里回复」的才带 thread_id, 其余仍是群消息。
  return m.thread_id || m.chat_type === "topic_group" ? { kind: "thread", container: m.chat_id, root: m.root_id || m.message_id } : { kind: "group", chat: m.chat_id };
};

/** 被 @ 的「其他人」(真人 / 别的 bot) 的 open_id: 不含本机器人与 `@_all`; 缺 open_id 的 @ 仍是 @ (退 user_id / union_id / 占位 key), 不能因为没 id 就当没艾特。
 *  本机器人身份没取到 (botOpenId 与 botName 都缺) = 认不出哪个是我, 一律不当「别人」(fail-open, 与 wrc.botNames 为空同理), 免得 @ 我的话被丢。 */
export const mentionedOthers = (mentions: readonly LarkMention[], ctx: InboundCtx): Array<{ id: string; label: string }> =>
  !ctx.botOpenId && !ctx.botName
    ? []
    : mentions.filter((x) => x.key !== "@_all" && !isBotMention(x, ctx)).map((x) => {
      const id = x.id?.open_id ?? x.id?.user_id ?? x.id?.union_id ?? x.key;
      return { id, label: x.name || id };
    });
export const othersMentioned = (mentions: readonly LarkMention[], ctx: InboundCtx): string[] => mentionedOthers(mentions, ctx).map((o) => o.id);

export type GroupGate = "open" | "mention";

/** 某个群适用的寻址门: 按群覆盖 > 账号级 > open (现状)。 */
export const groupGateOf = (cfg: { groupGate?: GroupGate; groupGates?: Readonly<Record<string, GroupGate>> }, chatId: string): GroupGate =>
  cfg.groupGates?.[chatId] ?? cfg.groupGate ?? "open";

/** 寻址门: open 全放; mention 下单聊照放, 群 / 话题里只放 @ 了本 bot 的话 (单聊的 mentionsBot 恒为 true, 所以一个条件就够)。
 *  本机器人身份没取到 (botOpenId 与 botName 都缺) 时认不出谁是「我」, mentionsBot 恒 false → mention 门会把群里的话全丢:
 *  这是显式开门的人要的「宁可不答也不双答」, 丢的时候调用方要打 warn, 别静默。 */
export const passesGroupGate = (l: Pick<HumanLine, "mentionsBot">, gate: GroupGate): boolean => gate === "open" || l.mentionsBot;

/** 入站事件超过这么久还没送到就当重投丢掉。飞书在没收到 ack 时按 15s / 5min / 1h / 6h 重推同一 message_id:
 *  阈值要盖住 5min 那一档 (reload 期间漏掉的话靠它补回), 所以取 6min; 1h / 6h 档仍丢。
 *  能放宽到这里是因为 message_id 去重集合落盘了 (transport.ts `seenFile`), 重启后重投不会重复处理。 */
export const INBOUND_MAX_AGE_MS = 6 * 60_000;

/** 事件年龄 (ms): create_time 缺 / 非数 = undefined (放行); 16 位微秒折成毫秒; 负值 (时钟偏差) 原样返回, 调用方只比「大于阈值」所以不会误伤。 */
export const inboundAgeMs = (createTime: string | undefined, now: number): number | undefined => {
  const n = Number(createTime);
  return !Number.isFinite(n) || n <= 0 ? undefined : now - (n > 1e14 ? Math.round(n / 1000) : n);
};

/** 入站事件 → HumanLine; 不是用户发的 / 缺发言人 = undefined (机器人互发不进 room)。 */
export const humanLineOf = (ev: LarkMessageEvent, ctx: InboundCtx = {}, now: number = Date.now()): HumanLine | undefined => {
  const m = ev.message;
  const openId = ev.sender?.sender_id?.open_id;
  if (!m || !openId || (ev.sender.sender_type && ev.sender.sender_type !== "user")) return undefined;
  const mentions = m.mentions ?? [];
  const body = bodyOf(m.message_id, m.message_type, m.content, mentions, ctx);
  const addr = addrOfEvent(ev, openId);
  const { humanId } = makeAddr(ctx.account);
  const acct = ctx.account ? { account: ctx.account } : {};
  const isDm = addr.kind === "direct";
  const bot = mentions.some((x) => isBotMention(x, ctx));
  const others = mentionedOthers(mentions, ctx);
  const at = Number(m.create_time);
  return {
    transport: "feishu",
    ...acct,
    addr,
    isDm,
    sender: { id: humanId(openId) },
    msgId: m.message_id,
    at: Number.isFinite(at) && at > 0 ? at : now,
    text: body.text.replace(/[ \t]+\n/g, "\n").trim(),
    files: body.files,
    ...(m.parent_id ? { replyTo: { id: m.parent_id } } : {}),
    // 单聊里每句话都是对机器人说的
    mentionsBot: isDm || bot,
    mentionsOthers: others.map((o) => humanId(o.id)),
    mentionLabels: others.map((o) => o.label),
    handle: {
      transport: "feishu",
      ...acct,
      data: { chatId: m.chat_id, messageId: m.message_id, ...(addr.kind === "thread" ? { root: addr.root } : {}), ...(isDm ? { openId } : {}) },
    },
    raw: ev,
  };
};
