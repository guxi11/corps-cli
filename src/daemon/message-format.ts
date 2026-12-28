import { SIGIL_SRC, SYSTEM_HEAD, systemHeadRe } from "../shared/brand-ids.js";
import type { Config } from "../shared/config.js";
import { withMessageFooter } from "../shared/message-footer.js";
import { baseOfKey, displayName, headed, isWxChat, ownHead, shownName } from "../shared/session-label.js";
import type { ResponseFormatContext } from "./last-response.js";

/** Resolve SDK destinations using frame evidence first, preserving the bot suffix. */
export const responsePrincipal = (cfg: Config, context: ResponseFormatContext): string => {
  const { chatid } = context;
  if (!chatid) return "";
  const body = context.frame ? context.body as { chattype?: string; chatid?: string; from?: { userid?: string } } : undefined;
  if (body?.chattype === "group" && body.chatid) return `chat:${chatid}`;
  if (body?.from?.userid) return `user:${chatid}`;
  const known = [...Object.values(cfg.chats), ...Object.keys(cfg.chatPolicy), cfg.defaultChat]
    .map(baseOfKey).find((key) => key.replace(/^(?:user|chat|group|external_user):/, "") === chatid);
  return known || `${/^(?:wr|wx_)/.test(chatid) ? "chat" : "user"}:${chatid}`;
};

export const responseFormatPolicy = (cfg: Config, context: ResponseFormatContext, urlOf: (target: string) => string | undefined) => {
  const target = responsePrincipal(cfg, context);
  if (!target || isWxChat(target)) return undefined;
  return { url: urlOf(target), principal: target };
};

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 正文开头自署的名字 (`me-z: …` / `.me-z： …` / 带品牌 emoji 的写法): 气泡头已经写了是谁, 再来一遍只是重复。
 *  只剥该作者自己的名字 (注册名 / 显示名), 且剥完还有正文才剥; 别人的名字 (`corps-1: …`) 与句中名字不动。 */
export const stripSelfName = (names: readonly string[], body: string): string => {
  const alts = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length).map(escRe).join("|");
  const rest = alts ? body.replace(new RegExp(`^\\s*(?:\\.|(?:${SIGIL_SRC})[ \\t]?)?(?:${alts})[ \\t]*[:\uff1a][ \\t]*`, "iu"), "") : body;
  return rest.trim() ? rest : body;
};
const withoutSelfName = (author: string, body: string): string => stripSelfName([displayName(author), shownName(author)], body);

/** 一条绑定 room 的消息交给传输时的正文: 作者身份头在这里写, 尾部 rolepage 链接
 *  由 tracker 的 withMessageFooter 补 —— 它认作者只认这个头 (无头的正文不算任何人的,
 *  原样放过)。所以覆盖占位气泡跟发新气泡一样必须先带头, 否则那条气泡既没身份也没链接。
 *  daemon 行 (无作者) 补 "[corps] " 头 (旧账本行带的 `[wezard]` 也算已带头); 正文自己已带 (系统行 / 撤回 / 离开…) 就不再叠一层。 */
export const roomBubble = (author: string | undefined, body: string): string =>
  (author ? headed(ownHead(author), withoutSelfName(author, body), "\n\n") : systemHeadRe().test(body) ? body : SYSTEM_HEAD + body);

/** 频道 / 帖子的出站正文收尾: send_post / send_reply 是直连通道, 不经 SDK tracker 的
 *  withMessageFooter —— 在这里补同一道署名改写 (裸署名头 + 尾部 ✦ 链接), 频道与群气泡才是
 *  同一套 link 渲染 (否则频道是「头带链接、尾不带」, 群里是「头裸、尾带」)。 */
export const withBubbleFooter = (content: string, principal: string): string =>
  withMessageFooter(content, { principal });

/** 点名了谁就在正文头写 `→ .a, .b`: 群里的人光看气泡分不出这句是对哪个 wizard 说的。
 *  写在正文而不是作者头里 —— 尾部改写 (withMessageFooter) 会把作者头剥掉重写, 头里的收话人活不过那一层。 */
export const addressed = (names: readonly string[], body: string): string =>
  (names.length && body ? `→ ${names.join(", ")} ${body}` : body);

/** A footer is routing metadata only when it belongs to this daemon's rolepage. */
export const footerTarget = (raw: string, root: string | readonly string[], known: (target: string) => boolean): string | undefined => {
  try {
    const url = new URL(raw);
    // 多入口: 任一条自己的根都算 (局域网 / 公网指向同一个 daemon)。
    const own = (Array.isArray(root) ? root : [root]).some((r) => {
      const expected = new URL(r);
      return url.origin === expected.origin && url.pathname === `${expected.pathname.replace(/\/$/, "")}/role`;
    });
    if (!own) return;
    const id = url.searchParams.get("id");
    if (!id) return;
    const target = url.searchParams.get("role");
    return target && known(target) ? target : undefined;
  } catch { return; }
};
