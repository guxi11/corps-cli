// 在途异步活登记: shutdown 前要等「已经收下的人话」处理完 (图片下载 + 落账 + 唤醒入账),
// 否则 reload 正好撞上的图文消息会在落账前被硬退出吃掉 —— 飞书的重投又会因 age / 去重被丢。
export interface Inflight {
  /** 登记一个在途 promise (settle 后自动摘掉); 原样返回, 调用方链不变。 */
  track<T>(p: Promise<T>): Promise<T>;
  /** 当前在途数。 */
  size(): number;
  /** 等到在途清空或 timeoutMs 到; 等待期间新登记的也算。返回超时时仍在途的数量 (0 = 全部收口)。 */
  drain(timeoutMs: number): Promise<number>;
}

/** shutdown 等在途入站的上限: 须小于 systemd 的 TimeoutStopSec (默认 90s) / launchd 的 ExitTimeOut (默认 20s), 再叠硬退出看门狗也还有余量。 */
export const SHUTDOWN_INBOUND_DRAIN_MS = 5000;

export const createInflight = (): Inflight => {
  const live = new Set<Promise<unknown>>();
  return {
    track: (p) => {
      live.add(p);
      const off = (): void => { live.delete(p); };
      p.then(off, off);
      return p;
    },
    size: () => live.size,
    drain: async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), Math.max(0, timeoutMs)); });
      try {
        // 一轮等完再看有没有新来的: 等待期间到的人话 (sink 还开着) 也要等
        while (live.size > 0 && Date.now() < deadline) {
          const r = await Promise.race([Promise.allSettled([...live]).then(() => "idle" as const), timeout]);
          if (r === "timeout") break;
        }
      } finally { clearTimeout(timer); }
      return live.size;
    },
  };
};
