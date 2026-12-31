// 调用者身份不自报 (阶段 1 主人模型, 始终生效): 请求带了 relay / 进程内 MCP 的 pane 头 (x-corps-pane / x-corps-session) 就以头为准,
// 忽略请求体里自称的 `target` / `sessionId` / `tmuxPane` —— 否则任何人在 body 里写别的成员的 target 就能以它的身份发话 / 打断。
// 没带头的请求 (corps.sh / init / hook 这类本机 CLI 调用方, 它们本来就用 body.target 指路) 原样不动。
// 纯函数, 无 IO: 读头的取值函数由调用方给。
import { headerFrom } from "./brand-ids.js";

export interface RelayIdent { sessionId?: string; tmuxPane?: string }

/** 从头取 relay 身份; 都没有 (或是没展开的 `${…}` 模板) = undefined = 这不是 relay 来的请求。 */
export const relayIdentOf = (get: (name: string) => string | undefined): RelayIdent | undefined => {
  const clean = (v: string | undefined): string | undefined => { const t = v?.trim(); return !t || t.includes("${") ? undefined : t; };
  const tmuxPane = clean(headerFrom(get, "pane"));
  const sessionId = clean(headerFrom(get, "session"));
  return tmuxPane || sessionId ? { ...(sessionId ? { sessionId } : {}), ...(tmuxPane ? { tmuxPane } : {}) } : undefined;
};

/** 有 relay 身份: 体里的三个身份字段全部以头为准 (头里没有的那一项直接清掉, 不留体里的); 没有 = 原样返回。
 *  体里本来就不带任何身份字段的 (`/mcp` 的 JSON-RPC 报文: SDK 认严格 schema, 多一个键就是 -32700) 一个字也不加。 */
export const scrubIdentity = (body: unknown, relay: RelayIdent | undefined): unknown => {
  if (!relay || !body || typeof body !== "object" || Array.isArray(body)) return body;
  const b = body as Record<string, unknown>;
  if (!("target" in b || "sessionId" in b || "tmuxPane" in b)) return body;
  const { target: _t, sessionId: _s, tmuxPane: _p, ...rest } = b;
  return { ...rest, ...relay };
};

/** 调用方点名的 target (`claimedTarget`) 与 relay 认定的自己不一致 → 403 的原话; 一致 / 没点名 = ""。认全 target 或 `.name` / `name`。 */
export const claimedTargetRefusal = (claimed: string | undefined, self: string, selfName: string | undefined, tool: string): string => {
  const c = (claimed ?? "").trim();
  return !c || c === self || (selfName !== undefined && c.replace(/^\./, "") === selfName)
    ? ""
    : `${tool} 只能作用于自己: 你点名的 target「${c}」不是调用者自己 (${self}); 身份由 MCP 通路认定, 不接受请求体自报`;
};
