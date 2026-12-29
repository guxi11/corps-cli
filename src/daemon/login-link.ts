// 出站中间件: 发给「某个人本人」单聊的文本, 其尾部 chatlink 带一张一次性登录码 (`#l=<长码>`), 浏览器点开自动登录 (契约 docs/design/web-transport.md §4.9)。
//  - 只认单聊 (ctx.addr.kind === "direct" 且 room id 能还原出对端那个人): 群 / 帖子 / dm / adhoc 里别人也能点, 带码 = 冒用身份, 一律不带。
//  - 码在 fragment 里, 不进服务端日志 / Referer; 排在 chat-gate 之后, 所以账本、last-response 去重、分页都只见无码的正文 (码只活在最后一跳)。
//  - 每页每条链接各签一张: 一张码用一次就废, 多条链接 (多入口 / 多页) 不能共用。
import type { Issuer } from "../shared/web-auth.js";
import { mapFooterLinks } from "../shared/message-footer.js";
import { humanOfDmRoom } from "../shared/user-id.js";
import type { OutboundMiddleware } from "./transports.js";

/** 带码的 fragment 键: `l` = 链接登录 (已登录时静默忽略); `c` 是 `/chat` 回执里的码 (已登录时弹框确认换身份)。 */
export const LINK_FRAG = "l";

/** 只有 /role 页、且还没有 fragment 的链接可以挂码。 */
const eligible = (url: string): URL | undefined => {
  try { const u = new URL(url); return !u.hash && u.pathname.endsWith("/role") ? u : undefined; } catch { return undefined; }
};

/** 一条 URL 上挂码; 不合格的原样返回。 */
export const withLoginCode = (url: string, code: string): string => {
  const u = eligible(url);
  return u ? `${u.origin}${u.pathname}${u.search}#${LINK_FRAG}=${code}` : url;
};

export const loginLinkMiddleware = (d: { mint: (who: Issuer) => string | undefined }): OutboundMiddleware => ({
  name: "login-link",
  before: (ctx, m) => {
    const human = ctx.addr.kind === "direct" ? humanOfDmRoom(ctx.room) : undefined;
    if (!human || !m.md) return m;
    const who: Issuer = { human, transport: ctx.transport, ...(ctx.account ? { account: ctx.account } : {}) };
    return { ...m, md: mapFooterLinks(m.md, (u) => { const c = eligible(u) ? d.mint(who) : undefined; return c ? withLoginCode(u, c) : u; }) };
  },
});
