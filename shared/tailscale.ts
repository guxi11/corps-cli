// tailscale 入口: 纯函数部分。探测 (`tailscale ip -4`) 在 daemon/tailscale.ts, 这里只做解析与换主机。

/** 100.64.0.0/10 (CGNAT, tailnet 地址段) 里的 IPv4。 */
export const isTailnetIp = (s: string): boolean => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) && o[0] === 100 && (o[1] ?? 0) >= 64 && (o[1] ?? 0) <= 127;
};

/** `tailscale ip -4` 的输出 → 本机 tailnet IPv4; 任何不合格 (空 / 报错文本 / 非 tailnet 段) = undefined。 */
export const parseTailnetIp = (stdout: string): string | undefined => {
  const first = stdout.trim().split(/\s+/)[0] ?? "";
  return isTailnetIp(first) ? first : undefined;
};

/** 把主入口 root 的主机换成 tailnet IP, 口 / 路径前缀不变。
 *  只对 http 根成立: https 根多半是反代域名 (换主机后证书对不上、口也未必同一个); 主机已是 tailnet 地址 = 已经是了, 不重复。 */
export const swapHostForTailnet = (root: string, ip: string): string | undefined => {
  try {
    const u = new URL(root);
    if (u.protocol !== "http:" || isTailnetIp(u.hostname)) return undefined;
    u.hostname = ip;
    return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  } catch { return undefined; }
};

/** 在 roots 末尾追加 tailscale 入口: `base` (显式配置, 原样) 优先, 否则由主入口换主机得到; 无 ip 又无 base = 原样返回。 */
export const withTailscale = (roots: readonly string[], opts: { ip?: string; base?: string }): string[] => {
  const base = opts.base?.trim().replace(/\/+$/, "") ?? "";
  const extra = base || (opts.ip && roots[0] ? swapHostForTailnet(roots[0], opts.ip) : undefined);
  return extra && !roots.includes(extra) ? [...roots, extra] : [...roots];
};
