// 节点链路 v2 的应用层加密 (docs/design/multi-deploy-cochannel.md §8.10-2): 中枢 X25519 静态钥与指纹、握手规范串 v2、
// HKDF 派生两方向会话钥、逐帧 AEAD (8 字节计数器 ‖ AES-256-GCM), 以及 sealed redeem 的封 / 拆。只用 node:crypto。
// 纯函数为主; 唯一的 IO 是中枢钥文件的建 / 读 (loadOrCreateHubKey, shared 边界), daemon (发码带指纹) 与 svr (握手 / 拆封) 读同一个文件。
//
// 为什么这样搭: 会话钥 = HKDF(ECDH(节点临时, 中枢静态) ‖ ECDH(节点临时, 中枢临时)) —— 前一半只有握着中枢静态私钥的一方算得出
// (节点据此认中枢, 假中枢发不出能解的帧), 后一半给前向保密; 节点临时公钥在 ed25519 签名里, 中间人换不了。
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
  type KeyObject,
} from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expandHome } from "./paths.js";

export const LINK_V2 = 2;
/** 指纹长度: base64url(sha256(raw 公钥)) 的前 22 字符 = 132 bit (≥ 128)。 */
export const FP_LEN = 22;
const RAW_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
export const FP_RE = /^[A-Za-z0-9_-]{22}$/;

// ── X25519 钥 ───────────────────────────────────────────────────────────

export interface HubKey { privateKey: KeyObject; pub: string; fp: string }
export interface EphKey { privateKey: KeyObject; pub: string }

/** raw 32 字节 base64url → 指纹 (22 字符)。 */
export const hubFpOf = (pub: string): string => createHash("sha256").update(Buffer.from(pub, "base64url")).digest("base64url").slice(0, FP_LEN);
export const isRawKey = (s: unknown): s is string => typeof s === "string" && RAW_KEY_RE.test(s);

/** raw base64url X25519 公钥 → KeyObject; 不合形 = undefined。 */
export const x25519Public = (pub: string): KeyObject | undefined => {
  if (!isRawKey(pub)) return undefined;
  try { return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: pub }, format: "jwk" }); } catch { return undefined; }
};
const rawOf = (k: KeyObject): string => createPublicKey(k).export({ format: "jwk" }).x as string;

export const ephemeral = (): EphKey => {
  const { privateKey } = generateKeyPairSync("x25519");
  return { privateKey, pub: rawOf(privateKey) };
};
/** PEM (pkcs8) → 中枢钥; 不是 X25519 私钥 = undefined。 */
export const hubKeyOfPem = (pem: string): HubKey | undefined => {
  try {
    const privateKey = createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== "x25519") return undefined;
    const pub = rawOf(privateKey);
    return { privateKey, pub, fp: hubFpOf(pub) };
  } catch { return undefined; }
};
export const generateHubKeyPem = (): string =>
  generateKeyPairSync("x25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** ECDH; 对端公钥不合形 / 低阶点 = undefined。 */
const ecdh = (mine: KeyObject, theirs: string): Buffer | undefined => {
  const pk = x25519Public(theirs);
  if (!pk) return undefined;
  try {
    const s = diffieHellman({ privateKey: mine, publicKey: pk });
    return s.every((b) => b === 0) ? undefined : s; // 全 0 = 对端给了低阶点
  } catch { return undefined; }
};

// ── 中枢钥文件 (IO 边界) ─────────────────────────────────────────────────

export const hubKeyFileOf = (stateDir: string): string => join(expandHome(stateDir), "hub-link-key");

/** 读或建中枢钥 `<stateDir>/hub-link-key` (PEM pkcs8, 0600)。谁先用谁建: 先写临时文件再 link 到位 (= wx 语义且原子 ——
 *  并发的另一方要么 EEXIST 后读到完整的文件, 要么自己赢; 不会读到写了一半的); 文件系统不支持硬链接 (EPERM / ENOTSUP …) 时退回直接 wx 写。
 *  读到的文件解不出 = 抛 (别悄悄换钥: 那等于所有节点都得重新 attach); 权限比 0600 宽 = warn 并收回 0600。 */
export const loadOrCreateHubKey = (stateDir: string, warn: (msg: string) => void = () => undefined): HubKey => {
  const file = hubKeyFileOf(stateDir);
  const read = (): HubKey => {
    const k = hubKeyOfPem(readFileSync(file, "utf8"));
    if (!k) throw new Error(`${file} 不是可用的 X25519 私钥; 删掉它会换一把中枢钥 (所有节点要重新 attach)`);
    const mode = statSync(file).mode & 0o777;
    if (mode & 0o077) { warn(`${file} 权限是 0${mode.toString(8)}, 比 0600 宽 (私钥别人读得到): 已收回 0600`); chmodSync(file, 0o600); }
    return k;
  };
  try { return read(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const pem = generateHubKeyPem();
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const direct = (): void => {
    try { writeFileSync(file, pem, { mode: 0o600, flag: "wx" }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  };
  try {
    writeFileSync(tmp, pem, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    linkSync(tmp, file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EXDEV") direct();
    else if (code !== "EEXIST") throw e;
  } finally { rmSync(tmp, { force: true }); }
  return read();
};

// ── 握手 v2 ─────────────────────────────────────────────────────────────

export interface HandshakeV2 { nodeId: string; hubId: string; ts: number; nonce: string; kx: string; hubFp: string }

/** v2 签名规范串: corps-link / 2 / nodeId / hubId / ts / nonce / kx / hubFp / GET /node/link。任一字段含换行 = undefined。
 *  "corps-link" 是协议常量 (域分隔标签, 附录 A 冻结), 不是品牌字面量。 */
export const canonicalV2 = (f: HandshakeV2): string | undefined => {
  const parts = ["corps-link", String(LINK_V2), f.nodeId, f.hubId, String(f.ts), f.nonce, f.kx, f.hubFp, "GET /node/link"];
  return parts.some((p) => /[\r\n]/.test(p)) ? undefined : parts.join("\n");
};

export interface SessionKeys { n2h: Buffer; h2n: Buffer }
const SESSION_INFO = { n2h: "corps-link v2 n2h", h2n: "corps-link v2 h2n" } as const;
const derive = (ss: Buffer, es: Buffer, canonical: string): SessionKeys => {
  const ikm = Buffer.concat([ss, es]);
  const salt = createHash("sha256").update(canonical, "utf8").digest();
  const key = (info: string): Buffer => Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));
  return { n2h: key(SESSION_INFO.n2h), h2n: key(SESSION_INFO.h2n) };
};
/** 节点侧: 节点临时私钥 × (钉住的中枢静态公钥, 101 回来的中枢临时公钥)。对端公钥坏 = undefined。 */
export const nodeSessionKeys = (nodeEph: KeyObject, hubStatic: string, hubEph: string, canonical: string): SessionKeys | undefined => {
  const ss = ecdh(nodeEph, hubStatic), es = ecdh(nodeEph, hubEph);
  return ss && es ? derive(ss, es, canonical) : undefined;
};
/** 中枢侧: (中枢静态私钥, 中枢临时私钥) × 节点临时公钥。 */
export const hubSessionKeys = (hubStatic: KeyObject, hubEph: KeyObject, nodeKx: string, canonical: string): SessionKeys | undefined => {
  const ss = ecdh(hubStatic, nodeKx), es = ecdh(hubEph, nodeKx);
  return ss && es ? derive(ss, es, canonical) : undefined;
};

// ── 帧: 8 字节大端计数器 ‖ AES-256-GCM 密文 ‖ 16 字节 tag ──────────────

export type Dir = "n2h" | "h2n";
const CTR_LEN = 8, TAG_LEN = 16;
const frameNonce = (counter: bigint): Buffer => {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(counter, 4);
  return n;
};

export const sealFrame = (key: Buffer, dir: Dir, counter: bigint, text: string): Buffer => {
  const c = createCipheriv("aes-256-gcm", key, frameNonce(counter));
  c.setAAD(Buffer.from(dir));
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  const head = Buffer.alloc(CTR_LEN);
  head.writeBigUInt64BE(counter);
  return Buffer.concat([head, ct, c.getAuthTag()]);
};

export type FrameOpen = { ok: true; text: string } | { ok: false; reason: string };
/** 拆一帧: 计数器必须恰好是 expected (重放 / 乱序 / 截断插入都在这里断), 再验 tag。 */
export const openFrame = (key: Buffer, dir: Dir, expected: bigint, buf: Buffer): FrameOpen => {
  if (buf.length < CTR_LEN + TAG_LEN) return { ok: false, reason: "密文帧过短" };
  const counter = buf.readBigUInt64BE(0);
  if (counter !== expected) return { ok: false, reason: `计数器 ${counter} 不对 (要 ${expected})` };
  try {
    const d = createDecipheriv("aes-256-gcm", key, frameNonce(counter));
    d.setAAD(Buffer.from(dir));
    d.setAuthTag(buf.subarray(buf.length - TAG_LEN));
    const pt = Buffer.concat([d.update(buf.subarray(CTR_LEN, buf.length - TAG_LEN)), d.final()]);
    return { ok: true, text: pt.toString("utf8") };
  } catch { return { ok: false, reason: "解不开 (tag 不对)" }; }
};

export interface FrameBox { seal: (text: string) => Buffer; open: (buf: Buffer) => FrameOpen }
/** 一条连接一个: 两个方向各自的计数器都从 1 起、恰好 +1。side = 本端是谁 (节点封 n2h、拆 h2n; 中枢反过来)。 */
export const frameBox = (keys: SessionKeys, side: "node" | "hub"): FrameBox => {
  const [out, inn]: [Dir, Dir] = side === "node" ? ["n2h", "h2n"] : ["h2n", "n2h"];
  let sent = 0n, got = 0n;
  return {
    seal: (text) => sealFrame(keys[out], out, ++sent, text),
    open: (buf) => {
      const r = openFrame(keys[inn], inn, got + 1n, buf);
      if (r.ok) got += 1n;
      return r;
    },
  };
};

// ── sealed redeem ───────────────────────────────────────────────────────

export interface RedeemPlain { code: string; pubkey: string; label: string }
export interface SealedRedeem { v: 2; kx: string; box: string }
type RedeemKeys = { req: Buffer; res: Buffer };

const redeemKeys = (ss: Buffer, kx: string, hubPub: string): RedeemKeys => {
  const salt = createHash("sha256").update(`corps-redeem\n${kx}\n${hubPub}`, "utf8").digest();
  const key = (info: string): Buffer => Buffer.from(hkdfSync("sha256", ss, salt, info, 32));
  return { req: key("corps-redeem v2 req"), res: key("corps-redeem v2 res") };
};
/** 一次性密钥各封一个方向, iv 随机; box = base64url(iv12 ‖ 密文 ‖ tag16)。 */
const sealJson = (key: Buffer, aad: string, v: unknown): string => {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(JSON.stringify(v), "utf8"), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64url");
};
const openJson = (key: Buffer, aad: string, box: unknown): Record<string, unknown> | undefined => {
  if (typeof box !== "string") return undefined;
  const b = Buffer.from(box, "base64url");
  if (b.length < 12 + TAG_LEN) return undefined;
  try {
    const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(b.subarray(b.length - TAG_LEN));
    const v = JSON.parse(Buffer.concat([d.update(b.subarray(12, b.length - TAG_LEN)), d.final()]).toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch { return undefined; }
};

/** 节点: 对中枢静态公钥封兑换请求; 返回请求体与拆回包的函数 (回包用另一把钥)。中枢公钥坏 = undefined。 */
export const sealRedeem = (hubPub: string, plain: RedeemPlain): { body: SealedRedeem; openReply: (box: unknown) => Record<string, unknown> | undefined } | undefined => {
  const eph = ephemeral();
  const ss = ecdh(eph.privateKey, hubPub);
  if (!ss) return undefined;
  const k = redeemKeys(ss, eph.pub, hubPub);
  return { body: { v: 2, kx: eph.pub, box: sealJson(k.req, "redeem-req", plain) }, openReply: (box) => openJson(k.res, "redeem-res", box) };
};

/** 中枢: 拆兑换请求; 返回明文与封回包的函数。拆不开 (换了公钥 / 篡改) = undefined。 */
export const openRedeem = (hub: HubKey, body: Record<string, unknown>): { plain: Record<string, unknown>; sealReply: (v: unknown) => string } | undefined => {
  if (body.v !== LINK_V2 || !isRawKey(body.kx)) return undefined;
  const ss = ecdh(hub.privateKey, body.kx);
  if (!ss) return undefined;
  const k = redeemKeys(ss, body.kx, hub.pub);
  const plain = openJson(k.req, "redeem-req", body.box);
  return plain ? { plain, sealReply: (v) => sealJson(k.res, "redeem-res", v) } : undefined;
};

// ── attach 码 ───────────────────────────────────────────────────────────

/** `<短码>.<hubFp>` → 两段; 没有 `.` = 只有码 (老回执)。指纹不合形 = fp 为 null (调用方拒)。 */
export const splitAttachToken = (token: string): { code: string; fp?: string | null } => {
  const i = token.lastIndexOf(".");
  if (i < 0) return { code: token };
  const fp = token.slice(i + 1);
  return { code: token.slice(0, i), fp: FP_RE.test(fp) ? fp : null };
};
