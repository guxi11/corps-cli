#!/usr/bin/env node
// 节点侧接入 (阶段 2 远端入座):
//   corps attach <中枢 svr URL> <入网码> [--label x] — 生成 / 复用 <stateDir>/node-key, 调中枢 svr 的 POST /node/redeem,
//                                                       把 {url,nodeId,hubId,owner,label} 写进 <stateDir>/node-link.json, 再叫本机 daemon 立即外拨。
//   corps seat <成员> <中枢 room> — 经本机 daemon 与链路请中枢把这个本地自由成员请进 room; 中枢撞名定 -N, 本地照改。
//   corps detach — 经本机 daemon 先在链路上通知中枢 (中枢据此撤销本节点), 再删本地链接与钥匙; daemon 不在就只删本地。
// ⚠ 明文: v1 链路是 http / ws 明文, 只适合同机 / 受信网络验证; 跨机前必须加 TLS。
import { loadConfig } from "../shared/config.js";
import { clientSocketPath } from "../shared/daemon-addr.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { DAEMON_TOKEN_HEADER, readDaemonToken } from "../shared/daemon-token.js";
import { forgetNodeLink, loadOrCreateNodeKey, readNodeLink, writeNodeLink } from "../shared/node-local.js";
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
  const rest = argv.slice(1);
  const li = rest.indexOf("--label");
  const label = li >= 0 ? rest[li + 1] ?? fail("--label 后面要跟名字", 2) : hostname();
  const pos = rest.filter((_, i) => li < 0 || (i !== li && i !== li + 1));
  if (pos.length !== 2) fail("usage: corps attach <中枢 URL> <入网码> [--label x]", 2);
  const base = baseOf(pos[0]!);
  const code = pos[1]!;
  const prev = readNodeLink(stateDir)?.conf;
  const key = loadOrCreateNodeKey(stateDir);
  if (prev && prev.nodeId === key.nodeId && prev.url !== base) console.error(`${SYSTEM_HEAD}本机原先接在 ${prev.url} (hub ${prev.hubId}), 这次改接 ${base}`);
  let res: Response;
  try {
    res = await fetch(`${base}/node/redeem`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, pubkey: key.pubkey, label }), signal: AbortSignal.timeout(15_000),
    });
  } catch (e) { return fail(`连不上中枢 ${base}: ${(e as Error).message}`); }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body.ok !== true) return fail(`中枢拒绝 (http ${res.status}${body.code ? ` ${String(body.code)}` : ""}): ${String(body.reason ?? body.error ?? "")}`);
  if (body.nodeId !== key.nodeId) return fail(`中枢回的 nodeId ${String(body.nodeId)} 与本机钥匙 ${key.nodeId} 不符, 不写配置`);
  writeNodeLink(stateDir, {
    url: base, nodeId: key.nodeId, hubId: String(body.hubId), owner: String(body.owner ?? ""), label: String(body.label ?? label), attachedAt: Date.now(),
  });
  // 座位表只留「同一把钥匙接同一中枢」的: 换了中枢或拿到新 nodeId, 中枢都不认旧座位。
  const sameNode = !key.created && (!prev || prev.nodeId === key.nodeId);
  const stale = pruneNodeSeats(stateDir, (h) => sameNode && h === String(body.hubId));
  if (stale) console.log(`${SYSTEM_HEAD}清掉了 ${stale} 个旧座位 (换了中枢或节点身份), 要的话重新 corps seat`);
  console.log(`${SYSTEM_HEAD}已接入 hub ${String(body.hubId)} (${base}) — node ${key.nodeId} · ${String(body.label ?? label)} · owner ${String(body.owner ?? "")}${body.fresh === false ? " (已登记过, 复用)" : ""}${key.created ? "" : " · 复用已有钥匙"}`);
  // 叫本机 daemon 立刻读配置外拨, 然后等它连通 (≤10s); daemon 不在也不算失败: 它起来时会读到。
  const poked = await local("POST", "/node/link/poll").catch(() => undefined);
  if (!poked || poked.status !== 200) { console.log(SYSTEM_HEAD + "本机 daemon 没在跑 (或口令不对); 它下次启动会按 node-link.json 外拨"); return; }
  for (let i = 0; i < 20; i++) {
    const st = await local("GET", "/status").catch(() => undefined);
    const link = (st?.json as { nodeLink?: { state?: string; lastError?: { code: string; reason: string } } } | undefined)?.nodeLink;
    if (link?.state === "up") { console.log(SYSTEM_HEAD + "链路已连通"); return; }
    if (link?.state === "stopped") return fail(`链路被拒: ${link.lastError?.code} — ${link.lastError?.reason}`);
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
else fail("usage: corps attach <中枢 URL> <入网码> [--label x] | corps detach | corps seat <成员名> <中枢 room id>", 2);
