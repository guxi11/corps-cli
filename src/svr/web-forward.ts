// svr 把 chat 的 web 写入口 (WEB_WRITE_ROUTES) 原样转发给同机 daemon 的控制 socket (契约 docs/design/web-transport.md §4.7):
// svr 不做任何鉴权 / 校验 / 状态, 全在 daemon。方法 / 路径 / body / Cookie / Host / Origin / x-corps-web 原样带过去,
// 状态码 / 响应头 (含 Set-Cookie) / body 原样带回来; 真实客户端地址放进 WEB_CLIENT 头 (daemon 只在控制 socket 上才信它)。
// daemon 不在 / socket 不通: `GET /api/web/me` → 404 (前端据此退回只读), 写路由 → 502。
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { WEB_WRITE_ROUTES } from "../shared/web-auth.js";
import { forwardHeadersOf, responseHeadersOf } from "../shared/web-forward.js";

const MAX_BODY = 64 * 1024;
// 图片上传 (POST /api/web/upload): body 是 base64 图片 (10MB 二进制 ≈ 13.4MB 文本), 单独放宽; 其余写路由仍 64KB。
const MAX_UPLOAD_BODY = 14 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 60_000;

export const isWebRoute = (method: string | undefined, pathname: string): boolean =>
  (WEB_WRITE_ROUTES as readonly string[]).includes(`${method ?? "GET"} ${pathname}`);

/** 「我」面板的画像读口: 画像是私有数据 (不进 svr 的盘、不读它的目录), 所以 svr 一律转给同机 daemon 答 (登录人 / 会话都在 daemon)。 */
export const isMeRoute = (method: string | undefined, pathname: string): boolean => (method ?? "GET") === "GET" && pathname === "/api/me";

const readLimited = async (req: IncomingMessage, max = MAX_BODY): Promise<Buffer | undefined> => {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) return undefined;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
};

const fail = (res: ServerResponse, status: number, reason: string): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify({ ok: false, reason }));
};

/** 转发一条请求; 永不抛 (连不上 = 404 / 502)。 */
export const forwardWeb = async (req: IncomingMessage, res: ServerResponse, socketPath: string): Promise<void> => {
  const upload = req.method === "POST" && (req.url ?? "").split("?")[0] === "/api/web/upload";
  const body = await readLimited(req, upload ? MAX_UPLOAD_BODY : MAX_BODY);
  if (!body) { fail(res, 413, "请求体过大"); return; }
  const isMe = req.method === "GET" && (req.url ?? "").split("?")[0] === "/api/web/me";
  // /api/me 连不上 daemon: 回 available:false (前端写「暂时读不到」), 不是 502 —— 面板只是读不到画像, 不是写失败。
  const meDown = isMeRoute(req.method, (req.url ?? "").split("?")[0] ?? "");
  const down = (): void => {
    if (!meDown) { fail(res, isMe ? 404 : 502, "chat 写入口不可用 (svr 连不上本机 daemon): 页面只读"); return; }
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify({ ok: true, available: false }));
  };
  await new Promise<void>((resolve) => {
    const up = request({
      socketPath, method: req.method, path: req.url ?? "/", timeout: upload ? UPLOAD_TIMEOUT_MS : TIMEOUT_MS,
      headers: forwardHeadersOf(req.headers, req.socket.remoteAddress, body.length),
    }, (r) => {
      res.writeHead(r.statusCode ?? 502, responseHeadersOf(r.headers));
      r.pipe(res);
      r.on("end", resolve);
      r.on("error", () => { res.destroy(); resolve(); });
    });
    up.on("timeout", () => up.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    up.on("error", () => { if (!res.headersSent) down(); else res.destroy(); resolve(); });
    up.end(body);
  });
};
