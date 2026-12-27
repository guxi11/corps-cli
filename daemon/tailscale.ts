// 本机 tailnet IPv4 的探测缓存。detailRoots 是同步热路径 (每条气泡尾部都要), 所以这里只读缓存,
// 过期时后台异步刷新; 探测失败 (没装 / 没登录 / tailscaled 停了 / 超时) = 没有 ip, 静默, 不报错、不出第二个链接。
import { execFile } from "node:child_process";
import { augmentedPath } from "../shared/exec-path.js";
import { parseTailnetIp } from "../shared/tailscale.js";

const TTL_MS = 60_000;
const TIMEOUT_MS = 3_000;
let cache: { ip: string | undefined; at: number } | undefined;
let inflight = false;

const probe = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile("tailscale", ["ip", "-4"], { timeout: TIMEOUT_MS, env: { ...process.env, PATH: augmentedPath(process.env.PATH) } },
      (err, stdout) => resolve(err ? undefined : parseTailnetIp(String(stdout))));
  });

const refresh = (): void => {
  if (inflight) return;
  inflight = true;
  void probe().then((ip) => { cache = { ip, at: Date.now() }; }).finally(() => { inflight = false; });
};

/** 缓存里的 tailnet IP; 过期 / 首次 = 顺手触发一次后台刷新 (本次仍返回旧值)。 */
export const tailnetIp = (): string | undefined => {
  if (!cache || Date.now() - cache.at >= TTL_MS) refresh();
  return cache?.ip;
};
