// 容器 (飞书话题群) 的项目名 = 群自己的标题。rolepage 的 facts 是同步拼的, 标题要问传输 (异步), 所以这里是一份
// 带 TTL 的同步缓存: `get` 只读, `warm` 把过期 / 没见过的 id 挂到后台去查 —— 查到的那一轮 facts 不赶趟,
// 下一轮 (前端 4s 轮询) 就带上了。查不到 (没能力 / 没权限 / 网络) 不写缓存, 过 retryMs 再试, 不拿 id 充数。
export interface ChannelTitles {
  /** 缓存里的标题; 没有 = ""。 */
  get(id: string): string;
  /** 把这些 id 里过期的 / 没有的挂到后台去查 (不等, 永不抛)。 */
  warm(ids: readonly string[]): void;
}

export const createChannelTitles = (
  fetchTitle: (id: string) => Promise<string | undefined>,
  opts: { now?: () => number; ttlMs?: number; retryMs?: number } = {},
): ChannelTitles => {
  const now = opts.now ?? Date.now, ttlMs = opts.ttlMs ?? 10 * 60_000, retryMs = opts.retryMs ?? 60_000;
  const titles = new Map<string, { name: string; at: number }>();
  const tried = new Map<string, number>();   // 上次发起查询的时刻 (成功后以 titles.at 为准)
  const stale = (id: string): boolean => {
    const t = titles.get(id), last = tried.get(id);
    return t ? now() - t.at >= ttlMs : last === undefined || now() - last >= retryMs;
  };
  return {
    get: (id) => titles.get(id)?.name ?? "",
    warm: (ids) => ids.filter(stale).forEach((id) => {
      tried.set(id, now());
      void fetchTitle(id).then((name) => { if (name) titles.set(id, { name, at: now() }); }, () => undefined);
    }),
  };
};
