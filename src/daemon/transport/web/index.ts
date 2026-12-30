// web 传输适配器 (契约 docs/design/web-transport.md §3): web 1:1 room (`web:<人>|<wizardUid>`) 的「通道」就是账本本身 ——
// 出站 send / sendCard 什么都不推, 返回 ok; 网页靠轮询账本看到答复。没有入站事件流: web 的写入是 HTTP 路由 (daemon/web-chat.ts)
// 直接落行, 不经 InboundSink。
// **总开关关了也注册**: 保证 `web:` room 永远不会兜底到企微 (registry.of 的兜底是默认企微); 关只是拒绝写路由。
import type { Addr, DownloadResult, SendResult, Transport, TransportCaps } from "../../../shared/transport.js";
import { isWebRoom } from "../../../shared/web-room.js";

export const WEB_CAPS: TransportCaps = {
  markdown: "plain",
  maxTextBytes: 1_000_000,
  placeholder: null,
  cards: "none",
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
  sendCard: async () => OK,
  updateCard: async () => false,
  download: async (): Promise<DownloadResult> => ({ ok: false, reason: "web transport has no media" }),
});
