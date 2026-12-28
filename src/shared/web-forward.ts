// svr → daemon 转发 web 写入口的纯规则 (契约 docs/design/web-transport.md §4.5 / §4.7): 哪些请求头原样带过去、真实客户端地址怎么传、daemon 何时信它。
// 无 IO。svr 一侧 (src/svr/web-forward.ts) 管连 socket, daemon 一侧 (daemon/web-chat.ts) 用 trustedPeerOf 取对端地址。
import { WEB_CLIENT_SUFFIX, WEB_CSRF_HEADER, header, headerFrom } from "./brand-ids.js";

/** 带过去的请求头 (小写): 鉴权 (cookie) / CSRF (x-corps-web, Origin, Host) / 正文类型 / 反代信息 (xff / proto 供 daemon 沿用 clientIpOf 与 Secure 判断)。其余一律不带。 */
const PASS: readonly string[] = ["cookie", "host", "origin", "content-type", "x-forwarded-for", "x-forwarded-proto"];

type Headers = Readonly<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v.join(", ") : v);

/** svr 转给 daemon 的请求头: 白名单 + CSRF 头 + 真实对端地址 (WEB_CLIENT 头; 浏览器自带的同名头先被丢掉, 防伪造)。peer 取不到 = "unknown" (daemon 当公网处理)。 */
export const forwardHeadersOf = (incoming: Headers, peer: string | undefined, bodyLength: number): Record<string, string> => ({
  ...Object.fromEntries([...PASS, WEB_CSRF_HEADER].flatMap((k) => { const v = one(incoming[k]); return v === undefined ? [] : [[k, v] as const]; })),
  "content-length": String(bodyLength),
  [header(WEB_CLIENT_SUFFIX)]: peer || "unknown",
});

/** 回给浏览器的响应头: daemon 回的原样 (含多条 Set-Cookie), 去掉逐跳头 / 长度 (由 svr 重算)。 */
export const responseHeadersOf = (upstream: Headers): Record<string, string | string[]> =>
  Object.fromEntries(Object.entries(upstream).flatMap(([k, v]) =>
    v === undefined || ["connection", "transfer-encoding", "content-length", "keep-alive"].includes(k.toLowerCase()) ? [] : [[k, v] as [string, string | string[]]]));

/** 控制 socket 上收到的请求 (按 listener 打标, 不看 socket 属性): 视图口 TCP 的请求永远不在这里面。 */
const fromControl = new WeakSet<object>();
export const markControlRequest = (req: object): void => { fromControl.add(req); };
export const isControlRequest = (req: object): boolean => fromControl.has(req);

/** daemon 一侧的「请求对端地址」: 只有控制 socket 来的 (listener 打过标) 才信 svr 转来的 WEB_CLIENT 头, 没带头 = undefined (本机进程, 视同 loopback);
 *  视图口来的一律用 socket 对端, **永远不读**那个头 (浏览器能随便发); 对端地址取不到 (连接已被销毁) = "unknown" (当公网, 不是本机)。
 *  不再靠 `remoteAddress === undefined` 判断是不是控制 socket —— TCP 连接在 handler 之前被 RST 时它也是 undefined。 */
export const trustedPeerOf = (control: boolean, socketRemote: string | undefined, get: (name: string) => string | undefined): string | undefined =>
  control ? headerFrom(get, WEB_CLIENT_SUFFIX)?.trim() || undefined : socketRemote ?? "unknown";
