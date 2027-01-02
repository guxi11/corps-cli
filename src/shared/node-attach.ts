// `/attach` 入网码的 IM 侧判定 (纯函数): 命令解析、签发前的拒绝理由、单聊回执。
// 签发 / 兑换 / 登记的状态在 daemon/node-attach.ts; 码本身复用 shared/web-auth.ts (purpose = "attach", 另一张表)。
import { showShort } from "./web-auth.js";

/** `/attach` (不带参数) → "code"; 带任何参数 → "invalid"; 不是这条命令 → undefined。 */
export const parseAttachCommand = (text: string): "code" | "invalid" | undefined => {
  const m = /^\/attach(?:\s+(\S[\s\S]*))?$/iu.exec(text.trim());
  if (!m) return undefined;
  return m[1] ? "invalid" : "code";
};

/** 签发前的闸: 只在单聊 (码是凭据, 群里发等于公开); 发码人本人须在 allowFrom (节点的主人就是他)。放行 = undefined。 */
export const attachIssueRefusal = (a: { dm: boolean; allowed: boolean }): string | undefined =>
  !a.dm ? "请在**单聊**里发 `/attach` (入网码是凭据, 不在群里发)"
    : !a.allowed ? "你不在放行名单 (allowFrom) 里, 不能签发入网码"
    : undefined;

/** 单聊回执: 码 + 有效期 + 节点上要跑的命令。hub = 中枢对外地址 (svr), 不知道就留占位。fp = 中枢钥指纹 (§8.10-2):
 *  拼成 `<短码>.<fp>` 一个 token —— 单聊是可信通道, 指纹随码到节点, 节点兑换前先核它。读不到中枢钥 = 不带 (节点只许接本机中枢 / TOFU)。 */
export const attachReceipt = (r: { short: string; ttlMs: number; hub?: string; fp?: string }): string =>
  [
    `🔗 入网码 **${showShort(r.short)}** (${Math.round(r.ttlMs / 60_000)} 分钟内有效, 只能用一次)`,
    `在要接入的机器上运行: \`corps attach ${r.hub || "<中枢地址>"} ${showShort(r.short)}${r.fp ? `.${r.fp}` : ""}\``,
    "那台机器会成为你名下的节点; 不认识的人找你要这个码, 别给。",
  ].join("\n");

/** 本机 (`POST /node/code`, 不经 IM) 替某人签发了入网码时, 发给那个人单聊的知会: 同 uid 的进程 (含 pane 里的模型) 都能这样以他的名义发码。 */
export const LOCAL_CODE_NOTICE = "ℹ️ 本机为你签发了入网码 (来源: 本机 /node/code, 不是你在 IM 里要的)。不是你要的请 `corps node revoke <节点>` 撤掉用它接入的节点。";
