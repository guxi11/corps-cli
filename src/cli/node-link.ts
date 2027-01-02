#!/usr/bin/env node
// 节点侧接入 (阶段 2 远端入座):
//   corps attach <中枢 svr URL> <入网码>.<hubFp> [--label x] — 生成 / 复用 <stateDir>/node-key; GET /node/hubkey 核中枢钥指纹
//       (与码里的不符 = 停, 不发码), 再 sealed POST /node/redeem (码与节点公钥封给中枢钥, 回包也封); 把 {url,nodeId,hubId,owner,label,hubKey}
//       写进 <stateDir>/node-link.json, 再叫本机 daemon 立即外拨 (v2 加密链路)。码不带指纹: 本机中枢照常; 别处拒, 加 --tofu 才 TOFU (醒目 warn);
//       本机老中枢 (没有 /node/hubkey) 才走明文 redeem。
//   corps seat <成员> <中枢 room> — 经本机 daemon 与链路请中枢把这个本地自由成员请进 room; 中枢撞名定 -N, 本地照改。
//   corps detach — 经本机 daemon 先在链路上通知中枢 (中枢据此撤销本节点), 再删本地链接与钥匙; daemon 不在就只删本地。
import { loadConfig } from "../shared/config.js";
import { clientSocketPath } from "../shared/daemon-addr.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { DAEMON_TOKEN_HEADER, readDaemonToken } from "../shared/daemon-token.js";
import { forgetNodeLink, loadOrCreateNodeKey, readNodeLink, writeNodeLink, type HubKeyPin } from "../shared/node-local.js";
import { sealRedeem, splitAttachToken } from "../shared/link-crypto.js";
import { isLoopbackUrl } from "../shared/node-link.js";
import { fetchHubKey } from "../daemon/node-link-client.js";
import { pruneNodeSeats } from "../daemon/node-seat.js";
import { hostname } from "node:os";
import { SYSTEM_HEAD } from "../shared/brand-ids.js";

const argv = process.argv.slice(2);
const cmd = argv[0];
const { config: cfg } = loadConfig();
const stateDir = cfg.daemon.stateDir;
const sock = clientSocketPath(cfg);

const fail = (msg: string, code = 1): never => { console.error(`${SYSTEM_HEAD}${msg}`); process.exit(code); };
const local = (method: string, path: string, body?: unknown, timeoutMs = 8_000) =>
  daemonRequest(method, path, { socketPath: sock, timeoutMs, headers: { [DAEMON_TOKEN_HEADER]: readDaemonToken() }, ...(body !== undefined ? { body } : {}) });

/** 中枢地址 → origin (只认 http/https; 路径 / 查询丢掉)。 */
const baseOf = (raw: string): string => {
  let u: URL;
  try { u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`); } catch { return fail(`中枢 URL 读不懂: ${raw}`, 2); }
  if (u.protocol !== "http:" && u.protocol !== "https:") fail(`中枢 URL 要 http(s)://: ${raw}`, 2);
  return u.origin;
};

const attach = async (): Promise<void> => {
  const tofu = argv.includes("--tofu");
  const rest = argv.slice(1).filter((a) => a !== "--tofu");
  const li = rest.indexOf("--label");
  const label = li >= 0 ? rest[li + 1] ?? fail("--label 后面要跟名字", 2) : hostname();
  const pos = rest.filter((_, i) => li < 0 || (i !== li && i !== li + 1));
  if (pos.length !== 2) fail("usage: corps attach <中枢 URL> <入网码>.<中枢指纹> [--label x] [--tofu]", 2);
  const base = baseOf(pos[0]!);
  const { code, fp } = splitAttachToken(pos[1]!);
  if (fp === null) return fail("入网码 `.` 后面的中枢指纹不合形 (要 22 位 base64url): 照 /attach 回执原样复制", 2);
  const loop = isLoopbackUrl(base);
  // 码不带指纹 + 中枢不在本机: 第一次兑换时路上的中间人能拿到码、用自己的钥冒充中枢 —— 不放, 除非人明说 --tofu。
  if (!fp && !loop && !tofu) return fail(`入网码没带中枢指纹, 而 ${base} 不是本机: 照 /attach 回执复制带 .<指纹> 的整条命令; 确实只能信任首次见到的中枢钥时加 --tofu`, 2);
  // 先核中枢钥, 再发码: 指纹对不上 = 连到的不是发码那个中枢 (假中枢 / 中间人), 码一个字节也不发出去。
  const hk = await fetchHubKey(base, 15_000);
  let hubKey: string | undefined;
  let pin: HubKeyPin | undefined;
  if (hk.ok) {
    if (fp && hk.fp !== fp) return fail(`中枢钥指纹不符: 码里是 ${fp}, ${base} 给的是 ${hk.fp} —— 连到的不是发码的中枢 (地址错了 / 中间人), 没有发码`);
    if (!fp && !loop) {
      console.error(`${SYSTEM_HEAD}警告 (--tofu): 入网码没带中枢指纹, 只能信 ${base} 此刻给的中枢钥 (指纹 ${hk.fp}) —— 路上有中间人就会接到假中枢。`);
      console.error(`${SYSTEM_HEAD}警告 (--tofu): 请向中枢主人核对这个指纹, 或让他重发 /attach, 用回执里带 .<指纹> 的整条命令。`);
    }
    hubKey = hk.pub;
    pin = fp ? "code" : loop ? "loopback" : "tofu";
  } else if (hk.code === "no-endpoint" && !fp && loop) {
    console.error(`${SYSTEM_HEAD}本机中枢是老版本 (没有 /node/hubkey): 明文兑换, 链路走 v1`);
  } else if (hk.code === "no-endpoint") {
    return fail(`中枢 ${base} 没有 /node/hubkey (老版本): ${fp ? "码里的指纹核不了" : "非本机中枢只走加密兑换"}, 请中枢先升级 corps`);
  } else return fail(`取中枢钥失败 (${hk.code}): ${hk.reason}`);
  const prev = readNodeLink(stateDir)?.conf;
  const key = loadOrCreateNodeKey(stateDir);
  if (prev && prev.nodeId === key.nodeId && prev.url !== base) console.error(`${SYSTEM_HEAD}本机原先接在 ${prev.url} (hub ${prev.hubId}), 这次改接 ${base}`);
  const plain = { code, pubkey: key.pubkey, label };
  const sealed = hubKey ? sealRedeem(hubKey, plain) : undefined;
  if (hubKey && !sealed) return fail("中枢公钥不可用 (ECDH 失败), 没有发码");
  let res: Response;
  try {
    res = await fetch(`${base}/node/redeem`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(sealed ? sealed.body : plain), signal: AbortSignal.timeout(15_000),
    });
  } catch (e) { return fail(`连不上中枢 ${base}: ${(e as Error).message}`); }
  const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  // sealed 兑换的回包必须是封的 (拆得开 = 出自握着中枢私钥的一方); 明文只可能是拆封之前的拒绝 (bad-box / 来源闸 / 限流), 当成功就是被骗。
  const opened = sealed && raw.box !== undefined ? sealed.openReply(raw.box) : undefined;
  if (sealed && raw.box !== undefined && !opened) return fail("中枢回包拆不开 (不是握着该中枢钥的一方回的), 不写配置");
  const body = opened ?? raw;
  if (sealed && !opened && body.ok === true) return fail("中枢对加密兑换回了明文成功包, 不可信, 不写配置");
  if (!res.ok || body.ok !== true) return fail(`中枢拒绝 (http ${res.status}${body.code ? ` ${String(body.code)}` : ""}): ${String(body.reason ?? body.error ?? "")}`);
  if (body.nodeId !== key.nodeId) return fail(`中枢回的 nodeId ${String(body.nodeId)} 与本机钥匙 ${key.nodeId} 不符, 不写配置`);
  writeNodeLink(stateDir, {
    url: base, nodeId: key.nodeId, hubId: String(body.hubId), owner: String(body.owner ?? ""), label: String(body.label ?? label), attachedAt: Date.now(),
    ...(hubKey && pin ? { hubKey, hubKeyPin: pin } : {}),
  });
  // 座位表只留「同一把钥匙接同一中枢」的: 换了中枢或拿到新 nodeId, 中枢都不认旧座位。
  const sameNode = !key.created && (!prev || prev.nodeId === key.nodeId);
  const stale = pruneNodeSeats(stateDir, (h) => sameNode && h === String(body.hubId));
  if (stale) console.log(`${SYSTEM_HEAD}清掉了 ${stale} 个旧座位 (换了中枢或节点身份), 要的话重新 corps seat`);
  console.log(`${SYSTEM_HEAD}已接入 hub ${String(body.hubId)} (${base}) — node ${key.nodeId} · ${String(body.label ?? label)} · owner ${String(body.owner ?? "")}${body.fresh === false ? " (已登记过, 复用)" : ""}${key.created ? "" : " · 复用已有钥匙"}${hubKey ? ` · 中枢钥 ${hk.ok ? hk.fp : ""} (${pin})` : " · 明文 v1"}`);
  // 叫本机 daemon 立刻读配置外拨, 然后等它连通 (≤10s); daemon 不在也不算失败: 它起来时会读到。
  const poked = await local("POST", "/node/link/poll").catch(() => undefined);
  if (!poked || poked.status !== 200) { console.log(SYSTEM_HEAD + "本机 daemon 没在跑 (或口令不对); 它下次启动会按 node-link.json 外拨"); return; }
  for (let i = 0; i < 20; i++) {
    const st = await local("GET", "/status").catch(() => undefined);
    const link = (st?.json as { nodeLink?: { state?: string; lastError?: { code: string; reason: string; unauthenticated?: boolean } } } | undefined)?.nodeLink;
    if (link?.state === "up") { console.log(SYSTEM_HEAD + "链路已连通"); return; }
    if (link?.state === "stopped") return fail(`链路被拒: ${link.lastError?.code} — ${link.lastError?.reason}`);
    if (link?.state === "backoff" && link.lastError?.unauthenticated) return fail(`链路被拒 (长退避中): ${link.lastError.code} — ${link.lastError.reason}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log(SYSTEM_HEAD + "链路 10s 内还没连通, 看 corps status 的 nodeLink.lastError");
};

const detach = async (): Promise<void> => {
  const r = await local("POST", "/node/detach").catch(() => undefined);
  const b = r?.json as { ok?: boolean; notified?: boolean; removed?: string[]; reason?: string } | undefined;
  if (r?.status === 200 && b?.ok) {
    console.log(`${SYSTEM_HEAD}已撤本地链接 (${(b.removed ?? []).join(", ") || "本来就没有"})`);
    console.log(b.notified ? SYSTEM_HEAD + "中枢已收到, 本节点在中枢那边已撤销" : `${SYSTEM_HEAD}没能通知中枢 (${b.reason ?? "?"}); 让中枢运营者 corps node revoke 这个节点`);
    return;
  }
  const conf = readNodeLink(stateDir)?.conf;
  const removed = forgetNodeLink(stateDir);
  pruneNodeSeats(stateDir, (h) => conf !== undefined && h !== conf.hubId);
  console.log(`${SYSTEM_HEAD}本机 daemon 不可达, 只删了本地: ${removed.join(", ") || "本来就没有"}`);
  if (conf) console.log(`${SYSTEM_HEAD}中枢没收到通知: 让中枢运营者 corps node revoke ${conf.nodeId}`);
};

/** 本机成员入座中枢 room: 节点 daemon 校验自由成员 → 链路 seat.req → 中枢定名 → 本地就地改名。 */
const seat = async (): Promise<void> => {
  const [name, room] = argv.slice(1);
  if (!name || !room) fail("usage: corps seat <成员名> <中枢 room id>", 2);
  const r = await local("POST", "/node/seat", { name, room }, 25_000).catch((e: Error) => fail(`本机 daemon 不可达: ${e.message}`));
  const b = r.json as { ok?: boolean; name?: string; localName?: string; room?: string; renamed?: boolean; code?: string; reason?: string } | undefined;
  if (r.status !== 200 || !b?.ok) fail(`入座失败 (${b?.code ?? r.status}): ${b?.reason ?? "?"}`);
  console.log(`${SYSTEM_HEAD}.${b!.name} 已入座中枢 room ${b!.room}${b!.renamed ? ` (中枢撞名, 本地已改名为 .${b!.localName})` : ""}`);
};

if (cmd === "attach") await attach();
else if (cmd === "detach") await detach();
else if (cmd === "seat") await seat();
else fail("usage: corps attach <中枢 URL> <入网码>.<中枢指纹> [--label x] [--tofu] | corps detach | corps seat <成员名> <中枢 room id>", 2);
