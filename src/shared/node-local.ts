// 节点本机的两份文件 (阶段 2 远端入座): `<stateDir>/node-key` (ed25519 私钥 PEM, 0600) 与 `<stateDir>/node-link.json`
// (接到哪个中枢: {url, nodeId, hubId, owner, label, attachedAt, hubKey?, hubKeyPin?}, 0600)。`corps attach` 写, 节点 daemon 的链路客户端读
// (没钉中枢钥的老配置第一次连时由它 TOFU 钉上 hubKey)。
// 钥匙已存在就复用 —— 同一把钥匙 = 同一个 nodeId, attach 因此幂等; `corps detach` 连钥匙一起删 (中枢撤销后旧钥匙不能再用)。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRawKey } from "./link-crypto.js";
import { generateNodeKey, pubkeyOfPrivate } from "./node-link.js";
import { nodeIdOf } from "./node-registry.js";
import { expandHome } from "./paths.js";

/** 中枢钥是怎么钉上的: code = attach 码里的指纹核过; loopback = 中枢在本机, 码里没指纹; tofu = 第一次连接时信了中枢给的。 */
export type HubKeyPin = "code" | "loopback" | "tofu";
export interface NodeLinkConf {
  url: string; nodeId: string; hubId: string; owner: string; label: string; attachedAt: number;
  /** 钉住的中枢 X25519 静态公钥 (raw base64url, §8.10-2); 有它就只走 v2、只认它。 */
  hubKey?: string; hubKeyPin?: HubKeyPin;
}

export const nodeKeyFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-key");
export const nodeLinkFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-link.json");

const writePrivate = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
};

/** 读或生成节点钥匙。读到的文件解不出公钥 = 抛 (别悄悄换钥匙: 那等于换了一个节点)。 */
export const loadOrCreateNodeKey = (stateDir: string): { privatePem: string; pubkey: string; nodeId: string; created: boolean } => {
  const file = nodeKeyFileOf(stateDir);
  if (existsSync(file)) {
    const privatePem = readFileSync(file, "utf8");
    const pubkey = pubkeyOfPrivate(privatePem);
    if (!pubkey) throw new Error(`${file} 不是可用的 ed25519 私钥; 删掉它会换成一个新节点 (要重新 attach)`);
    return { privatePem, pubkey, nodeId: nodeIdOf(pubkey), created: false };
  }
  const k = generateNodeKey();
  writePrivate(file, k.privatePem);
  return { ...k, nodeId: nodeIdOf(k.pubkey), created: true };
};

export const readNodeKey = (stateDir: string): string | undefined => {
  try { return readFileSync(nodeKeyFileOf(stateDir), "utf8"); } catch { return undefined; }
};

const confOf = (v: unknown): NodeLinkConf | undefined => {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  const str = (k: string): string | undefined => (typeof r[k] === "string" && (r[k] as string) ? (r[k] as string) : undefined);
  const url = str("url"), nodeId = str("nodeId"), hubId = str("hubId");
  if (!url || !nodeId || !hubId) return undefined;
  const hubKey = isRawKey(r.hubKey) ? r.hubKey : undefined;
  const pin = r.hubKeyPin === "code" || r.hubKeyPin === "loopback" || r.hubKeyPin === "tofu" ? r.hubKeyPin : undefined;
  return {
    url, nodeId, hubId, owner: str("owner") ?? "", label: str("label") ?? "", attachedAt: Number(r.attachedAt) || 0,
    ...(hubKey ? { hubKey, hubKeyPin: pin ?? "tofu" } : {}),
  };
};

/** 读链接配置; 没有 / 读不懂 = undefined。mtime 给调用方判「变过没有」。 */
export const readNodeLink = (stateDir: string): { conf: NodeLinkConf; mtimeMs: number } | undefined => {
  const file = nodeLinkFileOf(stateDir);
  try {
    const conf = confOf(JSON.parse(readFileSync(file, "utf8")));
    return conf ? { conf, mtimeMs: statSync(file).mtimeMs } : undefined;
  } catch { return undefined; }
};

export const writeNodeLink = (stateDir: string, conf: NodeLinkConf): void => writePrivate(nodeLinkFileOf(stateDir), `${JSON.stringify(conf, null, 2)}\n`);

/** detach: 删链接配置与钥匙 (下一次 attach 是一个新节点)。返回删掉了哪些。 */
export const forgetNodeLink = (stateDir: string): string[] =>
  [nodeLinkFileOf(stateDir), nodeKeyFileOf(stateDir)].filter((f) => { if (!existsSync(f)) return false; rmSync(f, { force: true }); return true; });
