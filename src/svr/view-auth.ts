// svr 的浏览器登录人: svr 没有会话表, 把浏览器的 Cookie 经控制 socket 转给 daemon 的 `GET /web/who` 问「这是谁」。
// 认证的唯一权威在 daemon (会话表 + 自动登录规则都在那一处): svr 不解释 Cookie, 也不假设「无 Cookie = 未登录」—— 每条请求都照问。
// 问不到 (daemon 不在 / socket 不通 / 非 200) = 没有登录人 (一律 401, 不放行); 回答按 Cookie 摘要短暂缓存 —— 前端每个路由都带 Cookie 轮询,
// 不该每次多一趟 socket。缓存只吃「有登录人」的回答 (否认不缓存), 过期短到登出 / 作废几乎立刻生效。
import { createHash } from "node:crypto";
import { request, type IncomingMessage } from "node:http";
import type { Authn, Viewer } from "../shared/chat-http.js";
import { forwardHeadersOf } from "../shared/web-forward.js";

const TIMEOUT_MS = 5_000;
export const WHO_TTL_MS = 5_000;
const CACHE_MAX = 256;

const askWho = (socketPath: string, req: IncomingMessage): Promise<Viewer | undefined> => new Promise((resolve) => {
  const up = request({ socketPath, method: "GET", path: "/web/who", timeout: TIMEOUT_MS, headers: forwardHeadersOf(req.headers, req.socket.remoteAddress, 0) }, (r) => {
    const chunks: Buffer[] = [];
    r.on("data", (c: Buffer) => chunks.push(c));
    r.on("end", () => {
      try {
        const j = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok?: boolean; who?: { human?: unknown } };
        resolve(r.statusCode === 200 && j.ok && typeof j.who?.human === "string" && j.who.human ? { who: { kind: "human", id: j.who.human } } : undefined);
      } catch { resolve(undefined); }
    });
    r.on("error", () => resolve(undefined));
  });
  up.on("timeout", () => up.destroy());
  up.on("error", () => resolve(undefined));
  up.end();
});

export const createSvrAuthn = (socketPath: string, now: () => number = Date.now): Authn => {
  const cache = new Map<string, { at: number; viewer: Viewer }>();
  return async (req) => {
    const cookie = String(req.headers.cookie ?? "");
    const k = createHash("sha256").update(cookie).digest("hex");
    const hit = cache.get(k);
    if (hit && now() - hit.at < WHO_TTL_MS) return hit.viewer;
    cache.delete(k);
    const viewer = await askWho(socketPath, req);
    if (viewer) {
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
      cache.set(k, { at: now(), viewer });
    }
    return viewer;
  };
};
