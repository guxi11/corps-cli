// tailscale 入口的纯函数部分。运行: npx tsx tests/tailscale.test.ts
import assert from "node:assert/strict";
import { isTailnetIp, parseTailnetIp, swapHostForTailnet, withTailscale } from "../src/shared/tailscale.js";
import { detailRoots } from "../src/daemon/detail.js";

const IP = "100.88.1.120";

// ── 解析 `tailscale ip -4` ──
assert.equal(parseTailnetIp("100.88.1.120\n"), IP);
assert.equal(parseTailnetIp("100.88.1.120\n100.88.1.121\n"), IP, "多行取第一条");
assert.equal(parseTailnetIp(""), undefined);
assert.equal(parseTailnetIp("Tailscale is stopped.\n"), undefined, "报错文本不是 ip");
assert.equal(parseTailnetIp("192.168.1.5"), undefined, "非 tailnet 段不认");
assert.equal(parseTailnetIp("100.128.0.1"), undefined, "100.128+ 不在 CGNAT /10 内");
assert.ok(isTailnetIp("100.64.0.1") && isTailnetIp("100.127.255.254") && !isTailnetIp("100.63.0.1") && !isTailnetIp("100.88.1.999"));

// ── 换主机: 口 / 路径保留; 只对 http 根 ──
assert.equal(swapHostForTailnet("http://119.28.119.221:17891", IP), `http://${IP}:17891`);
assert.equal(swapHostForTailnet("http://119.28.119.221:17891/wz/", IP), `http://${IP}:17891/wz`);
assert.equal(swapHostForTailnet("http://host.example", IP), `http://${IP}`, "无口 = 默认 80");
assert.equal(swapHostForTailnet("https://pub.example/wz", IP), undefined, "https 反代根不换主机");
assert.equal(swapHostForTailnet(`http://${IP}:17891`, IP), undefined, "已经是 tailnet 地址");
assert.equal(swapHostForTailnet("not a url", IP), undefined);

// ── 追加 ──
const pub = ["http://119.28.119.221:17891"];
assert.deepEqual(withTailscale(pub, { ip: IP }), [...pub, `http://${IP}:17891`], "追加在末尾, 主入口不动");
assert.deepEqual(withTailscale(pub, {}), pub, "探测失败 (无 ip) = 不出第二个链接");
assert.deepEqual(withTailscale([], { ip: IP }), [], "没有主入口 = 无从推导");
assert.deepEqual(withTailscale(pub, { ip: IP, base: "http://100.9.9.9:1/" }), [...pub, "http://100.9.9.9:1"], "显式 base 优先, 去尾斜杠");
assert.deepEqual(withTailscale(pub, { base: "http://100.9.9.9:1" }), [...pub, "http://100.9.9.9:1"], "显式 base 不依赖探测");
assert.deepEqual(withTailscale([`http://${IP}:17891`], { ip: IP }), [`http://${IP}:17891`], "重复不追加");
assert.deepEqual(withTailscale(["https://pub.example"], { ip: IP }), ["https://pub.example"]);

// ── detailRoots 接线: 默认 (字段缺省) 不追加; 开了才追加, 且不改变主入口 ──
const conf = { detailPublicBase: "", detailLinks: ["http://119.28.119.221:17891"], host: "127.0.0.1", port: 17890 };
assert.deepEqual(detailRoots(conf), ["http://119.28.119.221:17891"]);
assert.deepEqual(detailRoots({ ...conf, tailscaleLink: true, tailscaleBase: "http://100.9.9.9:1" }), ["http://119.28.119.221:17891", "http://100.9.9.9:1"]);
assert.deepEqual(detailRoots({ ...conf, tailscaleLink: false, tailscaleBase: "http://100.9.9.9:1" }), ["http://119.28.119.221:17891"], "开关关 = 不追加");
console.log("tailscale.test ok");
