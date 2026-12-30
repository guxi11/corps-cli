// web 传输适配器 (契约 docs/design/web-transport.md §3): web 1:1 room (`web:<人>|<wizardUid>`) 的「通道」就是账本本身 ——
// 出站 send 由 daemon 落成账本系统行; 卡片 (审批 / ask / 提示卡) 落成账本 card op (id 同 = 改卡原地覆盖), 网页靠轮询账本看到
// 并点按钮 (POST /api/web/card → CardAction transport:"web")。没有入站事件流: web 的写入是 HTTP 路由 (daemon/web-chat.ts)
// 直接落行, 不经 InboundSink。
// **总开关关了也注册**: 保证 `web:` room 永远不会兜底到企微 (registry.of 的兜底是默认企微); 关只是拒绝写路由。
import type { Addr, Card, CardAction, CardRef, DownloadResult, SendResult, Transport, TransportCaps } from "../../../shared/transport.js";
import { isWebRoom } from "../../../shared/web-room.js";

export const WEB_CAPS: TransportCaps = {
  markdown: "plain",
  maxTextBytes: 1_000_000,
  placeholder: null,
  cards: "native",
  cardUpdateWindowMs: null,
  threads: false,
  createThread: false,
  replyToId: false,
  media: "none",
  history: false,
};

const OK: SendResult = { ok: true };

export const createWebTransport = (opts: {
  /** 经 registry 发进 web room 的系统文本 (mirror slash 产物 / cleared / 提示): 由 daemon 落到账本里, 网页轮询才看得到。 */
  onSend?: (room: string, md: string) => void;
  /** 卡 (sendCard / updateCard): 由 daemon 写成账本 card op 并返回是否写成; 缺省 = 不支持卡 (旧 no-op 语义)。 */
  onCard?: (room: string, card: Card) => boolean;
} = {}): Transport => ({
  id: "web",
  caps: WEB_CAPS,
  owns: isWebRoom,
  // web 没有原生地址: 把 room id 当 chat 原样带着, 只为让 registry 的「有地址才发」判据成立; roomOf 与它互逆。
  addrOf: (room): Addr | undefined => (isWebRoom(room) ? { kind: "direct", chat: room } : undefined),
  roomOf: (addr) => (addr.kind === "thread" ? addr.container : addr.chat),
  start: async () => undefined,
  stop: async () => undefined,
  status: () => ({ up: true }),
  reachable: isWebRoom,
  send: async (addr, m) => {
    try { const room = addr.kind === "thread" ? addr.container : addr.chat; if (opts.onSend && m.md.trim()) opts.onSend(room, m.md); }
    catch { /* 落账本失败只影响回执可见性, 不让传输报错 */ }
    return OK;
  },
  sendCard: async (addr, c) => {
    const room = addr.kind === "thread" ? addr.container : addr.chat;
    if (!opts.onCard) return OK;
    try { return opts.onCard(room, c) ? { ok: true, msgId: c.id } : { ok: false, reason: "web_card_write_failed" }; }
    catch { return { ok: false, reason: "web_card_write_failed" }; }
  },
  updateCard: async (on: CardAction | CardRef, c) => {
    const a = "addr" in on ? on.addr : undefined;
    const hd = "handle" in on && on.handle?.transport === "web" ? (on.handle.data as { room?: unknown } | undefined) : undefined;
    const room = (a ? (a.kind === "thread" ? a.container : a.chat) : "") || (typeof hd?.room === "string" ? hd.room : "");
    if (!opts.onCard || !isWebRoom(room)) return false;
    try { return opts.onCard(room, c); } catch { return false; }
  },
  download: async (): Promise<DownloadResult> => ({ ok: false, reason: "web transport has no media" }),
});
