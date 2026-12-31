// 大正文脱敏 (shared/redact.ts): 每一遍正则前的字面量门只是「必要条件」, 跳过与否结果都一样;
// 出门 store 视图按项对象记忆 + 后台分片预热, 冷启动的第一条请求不再同步把全部轮次过一遍。
import assert from "node:assert/strict";
import type { DetailStore, TurnDetailRecord, TurnItem } from "../src/shared/detail-store.js";
import { redactedStore, redactRecord, redactText } from "../src/shared/redact.js";

// ── 每个门的边界: 文本里刚好只有那段字面量 (藏在 MB 级无关内容中间), 照样遮 ──
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_part-123";
const CASES: Array<[string, string, string]> = [   // [名字, 片段, 不得出现的值]
  ["PEM", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXk"],
  ["URL 凭据", "redis://:pw-in-url@cache:6379/0", "pw-in-url"],
  ["--旗标", "deploy --api-key flagval77 --dry", "flagval77"],
  ["curl -u", "curl -u admin:userpw88 https://x", "userpw88"],
  ["passwd 命令", "sudo passwd rootpw55", "rootpw55"],
  ["赋值 (换行跨行)", "MY_SECRET\n=\nassignval66", "assignval66"],
  ["赋值 (大写 PW)", "export DB_PW=pwval44", "pwval44"],
  ["Bearer", "Authorization Bearer abcdEFGH1234.xyz", "abcdEFGH1234.xyz"],
  ["Basic", "header: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
  ["裸 JWT", "token-less text " + JWT + " tail", JWT],
  ["裸 xoxb", "slack xoxb-1234567890-abcdef tail", "xoxb-1234567890-abcdef"],
  ["裸 AKIA", "aws AKIAABCDEFGHIJKLMNOP tail", "AKIAABCDEFGHIJKLMNOP"],
  ["github_pat", "github_pat_abcdefghijklmnopqrstuv0123", "github_pat_abcdefghijklmnopqrstuv0123"],
  ["mysql -p", "mysql -u root -pmysqlpw33 db", "mysqlpw33"],
  ["unzip -P", "unzip -P zippw22 a.zip", "zippw22"],
  ["pg_dump -p 非数字", "pg_dump -pPgpw11 db", "Pgpw11"],
  ["ssh-keygen -N", "ssh-keygen -t ed25519 -N newpass99 -f k", "newpass99"],
];
// 无关填充: 代码 / 日志 / 路径 / 长 base64, 不含任何门的字面量 (会让门全关的那种正文)
const filler = Array.from({ length: 2000 }, (_, i) => `line ${i}: const value_${i} = compute(${i}); // src/x/y${i}.ts ok QUJDRA${"x".repeat(i % 50)}\n`).join("");
assert.ok(filler.length > 150_000);
for (const [name, frag, secret] of CASES) {
  const body = filler + frag + "\n" + filler;
  const out = redactText(body);
  assert.ok(!out.includes(secret), `${name}: 大正文中间的凭据也遮`);
  assert.equal(out.slice(0, 1000), body.slice(0, 1000), `${name}: 无关内容原样`);
}
assert.equal(redactText(filler), filler, "门全关的大正文原样返回");
assert.equal(redactText("tokens: 1200\nmax_tokens=5"), "tokens: 1200\nmax_tokens=5", "门开了但不是凭据: 照旧不遮");

// ── 单次大正文耗时 (宽松上界, 只防退化回整段重复扫): 2MB, 口令 / token 字眼密布但大多不是凭据 ──
{
  const noisy = Array.from({ length: 20_000 }, (_, i) => `ok ${i} token_count: ${i} password reset link sent; see ${"ab".repeat(20)}\n`).join("");
  assert.ok(noisy.length > 1_500_000);
  const t0 = performance.now();
  const out = redactText(noisy + "API_TOKEN=leak77\n");
  const ms = performance.now() - t0;
  assert.ok(out.endsWith("API_TOKEN=***\n"), "末尾的凭据仍遮");
  assert.ok(ms < 3000, `2MB 正文单次 ${ms.toFixed(0)}ms`);
}

// ── 项记忆: 记录换新对象 (追加一项) 时旧项不重算, 新项照常脱敏 ──
const it1: TurnItem = { t: "tool_result", toolUseId: "a", body: "export API_TOKEN=leak1", ts: 1 } as TurnItem;
const it2: TurnItem = { t: "tool_result", toolUseId: "b", body: "export API_TOKEN=leak2", ts: 2 } as TurnItem;
const rec = { kind: "turn", id: "t", createdAt: 1, updatedAt: 1, items: [it1] } as unknown as TurnDetailRecord;
const r1 = redactRecord(rec) as TurnDetailRecord;
const r2 = redactRecord({ ...rec, items: [...rec.items, it2], updatedAt: 2 }) as TurnDetailRecord;
assert.equal(r2.items[0], r1.items[0], "同一项对象复用上次的脱敏结果");
assert.ok(!JSON.stringify(r2.items).includes("leak"), "新项照常脱敏");
assert.equal((rec.items[0] as { body: string }).body, "export API_TOKEN=leak1", "原记录不动");

// ── 后台预热: 建视图后不等请求就把轮次算好; 请求读到的结果与现算相同 ──
const run = async (): Promise<void> => {
  const turns = Array.from({ length: 50 }, (_, i) => ({ kind: "turn", id: "w" + i, createdAt: 1, updatedAt: 1, items: [{ t: "tool_result", toolUseId: "u" + i, body: `x\nSECRET_KEY=warm${i}\n` + filler.slice(0, 20_000), ts: 1 }] }) as unknown as TurnDetailRecord);
  let lists = 0;
  const raw = { get: (id: string) => turns.find((r) => r.id === id), list: () => (lists++, turns) } as unknown as DetailStore;
  const view = redactedStore(raw);
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(lists >= 1, "预热读过一次 list");
  const t0 = performance.now();
  const out = view.list() as TurnDetailRecord[];
  const ms = performance.now() - t0;
  assert.ok(ms < 20, `预热后第一条 list 命中记忆 (${ms.toFixed(1)}ms)`);
  assert.ok(out.every((r, i) => !JSON.stringify(r).includes("warm" + i + "\\n")), "预热出的结果已脱敏");
  assert.deepEqual(out, turns.map((r) => redactRecord(r)), "与现算一致");
  const cold = redactedStore(raw, false);
  assert.deepEqual(cold.list(), out, "关掉预热结果相同");
  console.log("redact-large: 门是必要条件 · 大正文照遮 · 项记忆 · 预热");
};
run().catch((e) => { console.error(e); process.exit(1); });
