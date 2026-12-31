// /api/tool 脱敏: input / result 原文出门前过 shared/redact.ts, data 与 html 两路都不得带出凭据。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes } from "../src/shared/chat-http.js";
import type { DetailStore, TurnDetailRecord } from "../src/shared/detail-store.js";
import { redact, redactText, redactView } from "../src/shared/redact.js";

const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.abcDEF123_-xyz";
const SK = "sk-abcdefghijklmnopqrstuvwx";
const GH = "ghp_abcdefghijklmnopqrstuvwxyz0123";
const SECRETS = [JWT, SK, GH, "hunter2-pass", "s3cr3t-value", "abc123tok", "cookie-val-9"];

// ── 纯函数 ──
assert.equal(redactText("export API_TOKEN=abc123tok && ls"), "export API_TOKEN=*** && ls", "env 赋值式");
assert.equal(redactText('curl -H "Authorization: Bearer ' + JWT + '" x'), 'curl -H "Authorization: ***" x', "Authorization 头整段");
assert.ok(!redactText("see " + SK + " here").includes(SK) && redactText("see " + SK + " here").startsWith("see "), "夹在文本里的裸 sk- token");
assert.ok(!redactText(`DB_PASSWORD="hunter2-pass"`).includes("hunter2-pass"), "带引号的赋值");
assert.equal(redactText("commit 0123456789abcdef0123456789abcdef01234567"), "commit 0123456789abcdef0123456789abcdef01234567", "文本里的 40 位 hex (git sha) 不遮; 整串是 hex 才按 redact 规则遮")
assert.equal(redactText("git status && ls -la"), "git status && ls -la", "普通命令原样");
assert.equal(redactText("tokenizer: fast"), "tokenizer: ***", "键名含 token 的赋值一律遮 (宁可多遮)");
assert.deepEqual(redact({ password: "x", n: 1, cmd: "TOKEN=abc123tok" }), { password: "***", n: 1, cmd: "TOKEN=abc123tok" }, "redact (审批卡) 行为不变: 不动自由文本");
assert.deepEqual(redactView({ command: "TOKEN=abc123tok ls", env: { SECRET: "s3cr3t-value" }, list: [SK] }), { command: "TOKEN=*** ls", env: { SECRET: "***" }, list: ["***"] }, "redactView: 键级 + 自由文本 + 嵌套数组");

// ── 补样式: 命令行旗标 / URL 内凭据 / 厂商前缀 token / PEM 私钥块; 每类配「无关内容不误遮」 ──
const SHA = "0123456789abcdef0123456789abcdef01234567";
const same = (s: string, why: string): void => assert.equal(redactText(s), s, why);
assert.equal(redactText("tool --password hunter2 run"), "tool --password *** run", "--password x (空格分隔)");
assert.equal(redactText("tool --password=hunter2"), "tool --password=***", "--password=x");
assert.equal(redactText("mysql -u root -pS3cret db"), "mysql -u root -p*** db", "-pX 紧贴");
same("ssh -p22 h", "-p22 是端口");
same("docker run -p 80:80 -p80:80/tcp x", "docker -p 端口映射");
same("mkdir -p a/b && git log --pretty=oneline -p", "mkdir -p / --pretty / 单独 -p");
assert.equal(redactText("curl -u alice:pw1 https://x"), "curl -u alice:*** https://x", "curl -u user:pw 留用户名");
assert.equal(redactText("curl --user alice:pw1 x"), "curl --user alice:*** x", "--user user:pw");
same("git push -u origin main && sort -u f", "-u 后不是 user:pw 不动");
assert.equal(redactText("passwd bob"), "passwd ***", "passwd x");
same("git show " + SHA, "git sha 不遮");
assert.equal(redactText("git clone https://u:p@ss@host.com/x.git"), "git clone https://u:***@host.com/x.git", "URL 内凭据 (密码含 @)");
assert.equal(redactText("postgres://app:pw@db:5432/x"), "postgres://app:***@db:5432/x", "其它 scheme");
same("curl http://localhost:3000/a@b ssh://git@host/x", "无口令的 URL / 路径里的 @ 不遮");
for (const t of ["xo" + "xb-1234567890-abcdefghij", "github_" + "pat_11ABCDEFG0123456789_abcdefghijk", "ghs_" + "abcdefghijklmnopqrstuvwxyz0123", "AK" + "IAIOSFODNN7EXAMPLE"]) {
  assert.equal(redactText("k " + t + " end"), "k *** end", "裸 token: " + t);
  assert.equal(redactText(t), "***", "整串 token: " + t);
  assert.deepEqual(redact({ v: t }), { v: "***" }, "redact (审批卡) 整串也遮: " + t);
}
const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabcdef\n-----END RSA PRIVATE KEY-----";
assert.equal(redactText("echo '" + PEM + "' > k; ls"), "echo '***' > k; ls", "PEM 整块 (含 JSON 转义换行)");
assert.equal(redactText("-----BEGIN PRIVATE KEY-----\nMII trunc"), "***", "被截断没有 END 的 PEM 遮到结尾");
same("-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----", "证书不是私钥, 不遮");

// ── 返工 2: 空格式 -p (按命令名上下文) / 空用户名 URL / pass · pw 键名 ──
const eq = (s: string, want: string, why: string): void => assert.equal(redactText(s), want, why);
eq("sshpass -p hunter2 ssh me@h", "sshpass -p *** ssh me@h", "sshpass -p x");
eq("docker login -p hunter2 -u me reg.io", "docker login -p *** -u me reg.io", "docker login -p x -u me");
eq("mysql -uroot -p hunter2 db", "mysql -uroot -p *** db", "mysql -uroot -p x db");
eq("mysqldump -pS3 db > a.sql", "mysqldump -p*** db > a.sql", "mysqldump 紧贴");
eq("sshpass -pS3cret ssh h", "sshpass -p*** ssh h", "sshpass 紧贴");
eq("mysql -p1234 db", "mysql -p*** db", "mysql 里 -p 后数字也是口令 (有命令上下文, 不再按「数字 = 端口」放过)");
eq("7z a -pHUNTER x.7z f", "7z a -p*** x.7z f", "压缩包工具紧贴口令");
eq("redis://:pw@h:6379/0", "redis://:***@h:6379/0", "redis:// 空用户名");
eq("DB_PASS=abc ls", "DB_PASS=*** ls", "DB_PASS=");
eq("pw=abc", "pw=***", "pw=");
eq("MYSQL_PW: abc", "MYSQL_PW: ***", "MYSQL_PW:");
eq("tool --pass x run", "tool --pass *** run", "--pass x");
assert.deepEqual(redact({ db_pass: "x", pw: "y", bypass: "z" }), { db_pass: "***", pw: "***", bypass: "z" }, "结构化键: pass / pw 独立成段才算");
// 反例 (返工 3): 这些以前被误遮或会被误遮
for (const x of [
  "ssh -p 22 h", "ssh -p22 h", "docker run -p 80:80 x", "docker run -p80:80/tcp x", "mkdir -p a/b", "pytest -p no:cacheprovider",
  "find . -print0", "gcc -pthread a.c", "ls -ptr", "git log -p", "psql -p 5432 db", "docker login -u me", "mysql -p", "tar -xzf a -p",
  "find / -perm -u+s -path x", "the passwd file is here", "cat /etc/passwd", "bypass=1 compass: north passenger=3 passthrough: x",
]) same(x, "不误遮: " + x);
for (const x of ["tokens: 1200", "max_tokens=4096", '{"max_tokens": 4096}', "input_tokens: 12", "token_count=7", "--max-tokens 4096", "completion_tokens=88"]) same(x, "用量类 token 键不遮: " + x);
eq("access_tokens=abc", "access_tokens=***", "复数但不是用量的 token 键仍遮");
eq("tokens: abc123", "tokens: ***", "tokens 后不是纯数字仍遮");
eq("echo ok; passwd bob", "echo ok; passwd ***", "passwd 作命令 (分号后)");
eq("sudo passwd bob", "sudo passwd ***", "sudo passwd");
assert.deepEqual(redactView({ max_tokens: "4096" }), { max_tokens: "4096" }, "结构化: 计数键不遮");

// ── 返工 7-2: 更多「吃口令」命令 (按命令名上下文; 每项正例 + 反例) ──
const PW = "hunter2";
for (const [cmd, want, why] of [
  [`redis-cli -h h -a ${PW} ping`, "redis-cli -h h -a *** ping", "redis-cli -a"],
  [`ldapsearch -x -D cn=admin -w ${PW} -b dc=x`, "ldapsearch -x -D cn=admin -w *** -b dc=x", "ldapsearch -w 空格"],
  [`ldapmodify -wS3cret -f x.ldif`, "ldapmodify -w*** -f x.ldif", "ldapmodify -w 紧贴"],
  [`zip -P ${PW} out.zip f`, "zip -P *** out.zip f", "zip -P"],
  [`unzip -P${PW} a.zip`, "unzip -P*** a.zip", "unzip -P 紧贴"],
  [`openssl enc -aes-256-cbc -k ${PW} -in a`, "openssl enc -aes-256-cbc -k *** -in a", "openssl enc -k"],
  [`mosquitto_pub -h h -P ${PW} -t t -m hi`, "mosquitto_pub -h h -P *** -t t -m hi", "mosquitto_pub -P"],
  [`ssh-keygen -t rsa -N ${PW} -f k`, "ssh-keygen -t rsa -N *** -f k", "ssh-keygen -N"],
  [`ssh-keygen -p -P ${PW} -N new2 -f k`, "ssh-keygen -p -P *** -N *** -f k", "ssh-keygen -P / -N"],
  [`psql -h h -pSECRET db`, "psql -h h -p*** db", "psql 紧贴 -pSECRET"],
  [`pg_dump -p1abc db`, "pg_dump -p*** db", "pg_dump 紧贴, 数字开头但不是纯数字 = 口令"],
] as const) eq(cmd, want, why);
for (const x of [
  "psql -p 5432 db", "psql -p5432 db", "pg_dump -p 5433 db", "pg_dump -h h -p5433 db", "psql -h h -U me -d db",
  "redis-cli -h h -p 6379 ping", "redis-cli -a", "ldapsearch -x -b dc=x -W", "ldapsearch -x -w", "zip -r a.zip d", "unzip -o a.zip", "unzip -d out a.zip",
  "openssl req -new -key k.pem -out c.csr", "openssl x509 -noout -in c.pem", "mosquitto_pub -h h -t t -m hi", "mosquitto_sub -h h -p 1883 -t t",
  "ssh-keygen -t ed25519 -f k", 'ssh-keygen -t rsa -N "" -f k', "ssh-keygen -l -f k.pub", "tar -P -xf a.tar", "curl -k https://x", "git -P log", "grep -w word f", "pip install -w x",
  // 旧反例仍不误遮
  "find . -print0", "gcc -pthread a.c", "ls -ptr", "the passwd file is here", "max_tokens=4096", "ssh -p 22 h", "docker run -p 80:80 x", "mkdir -p a/b",
]) same(x, "不误遮: " + x);
// 上下文只管同一条命令: 分号后的 -P / -w 属于别的命令
same("zip a.zip f; tar -P -xf x", "zip 之后 `;` 另起的命令不受影响");

// ── 返工 10: 续行 (反斜杠 + 换行 = 空白) / 命令名到旗标的距离上限 2000 ──
eq("redis-cli -h h \\\n  -a SECRET ping", "redis-cli -h h \\\n  -a *** ping", "续行后的 -a 仍遮");
eq("redis-cli -h h \\\r\n  -a SECRET ping", "redis-cli -h h \\\r\n  -a *** ping", "CRLF 续行");
eq("redis-cli -h h \\\n-a SECRET", "redis-cli -h h \\\n-a ***", "续行后旗标顶格");
eq("redis-cli -a \\\n  SECRET ping", "redis-cli -a \\\n  ***\n".replace("***\n", "*** ping"), "旗标与口令之间续行");
eq("mysql -uroot \\\n -h h \\\n -p S3cret db", "mysql -uroot \\\n -h h \\\n -p *** db", "多处续行");
same("redis-cli -h h\n-a SECRET", "无反斜杠的真换行结束命令: 后一行的 -a 不遮");
same("redis-cli -h h \\\n\n-a SECRET", "续行之后再空一行 = 命令已结束, 不遮");
same("redis-cli -h h; -a SECRET", "分号仍结束命令");
{
  const gap = (n: number) => "x".repeat(n);
  eq(`redis-cli ${gap(500)} -a SECRET`, `redis-cli ${gap(500)} -a ***`, "间隔 500 (> 旧上限 400) 命中");
  eq(`redis-cli ${gap(1980)} -a SECRET`, `redis-cli ${gap(1980)} -a ***`, "间隔 1980 (旗标 + 口令整体落在 2000 内) 命中");
  eq(`redis-cli ${gap(1990)} -a SECRETSECRET`, `redis-cli ${gap(1990)} -a ***`, "口令被上限切在中间时补齐整词, 不只遮前半");
  same(`redis-cli ${gap(2500)} -a SECRET`, "超过 2000 的间隔不遮 (已知上限)");
  eq(`mysql ${gap(1500)} -pS3`, `mysql ${gap(1500)} -p***`, "紧贴写法同样放宽");
  eq(`redis-cli ${"a\\\n".repeat(300)} -a SECRET`, `redis-cli ${"a\\\n".repeat(300)} -a ***`, "大量续行也不断");
}

// ── 大输入耗时 (同步跑会堵 svr 事件循环): 旗标规则不得让大输出慢一个数量级 ──
{
  const best = (text: string): number => Math.min(...[0, 1, 2].map(() => { const t0 = performance.now(); redactText(text); return performance.now() - t0; }));
  const base = best("lorem ipsum dolor sit amet consectetur\n".repeat(42000));   // ≈1.6MB 无旗标基线
  const limit = base * 10 + 300;   // 宽松: 一个数量级 + 300ms 余量, 防机器抖动
  for (const [label, text] of [
    ["1.6MB 密集 -a -w -P -N (无命令名)", "foo -a x -w y -P z -N q bar\n".repeat(60000)],
    ["30 万个 ` -a` 单行", " -a".repeat(300000)],
    ["1.6MB 带命令名的密集旗标行", "mysql -a x -w y -P z -N q bar\n".repeat(55000)],
    ["命令名后 1.5MB 单行密集旗标", "mysql" + " -a x -w y -P z".repeat(100000)],
  ] as const) {
    const t = best(text);
    assert.ok(t < limit, `${label}: ${t.toFixed(0)}ms (基线 ${base.toFixed(0)}ms, 上限 ${limit.toFixed(0)}ms)`);
  }
  // 慢路径不影响结果: 大输出里夹一条真命令仍被遮
  assert.ok(redactText("x\n".repeat(100000) + "sshpass -p hunter2 ssh h").endsWith("sshpass -p *** ssh h"), "大输出末尾的口令旗标仍遮");
}

// ── 路由: data 与 html 两路 ──
const rec = {
  kind: "turn", id: "t", createdAt: 1, updatedAt: 2, closed: true, target: "u", items: [
    { t: "tool_use", toolUseId: "b1", toolName: "Bash", toolInput: { command: "export API_TOKEN=abc123tok; curl -H 'Cookie: sid=cookie-val-9' " + SK, password: "hunter2-pass" }, ts: 1 },
    { t: "tool_result", toolUseId: "b1", body: `PATH=/usr/bin\nDB_PASSWORD=s3cr3t-value\nGH=${GH}\nauth ${JWT}\nok`, ts: 2 },
    { t: "tool_use", toolUseId: "e1", toolName: "Edit", toolInput: { file_path: "/w/.env", old_string: "SECRET=s3cr3t-value", new_string: "SECRET=hunter2-pass" }, ts: 3 },
    { t: "tool_result", toolUseId: "e1", body: "updated", ts: 4 },
  ],
} as unknown as TurnDetailRecord;
const store = { get: (id: string) => (id === "t" ? rec : undefined), list: () => [rec] } as unknown as DetailStore;
const routes = createChatRoutes(store, undefined, undefined, undefined, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
const call = (q: string): Promise<any> => new Promise((resolve) => {
  routes.tool({ headers: {} } as IncomingMessage, { setHeader() {}, end: (body: string) => resolve(JSON.parse(body)) } as unknown as ServerResponse, new URL("http://x/?" + q));
});
for (const use of ["b1", "e1"]) {
  const r = await call("id=x&turn=t&use=" + use);
  assert.equal(r.ok, true);
  const dataTxt = JSON.stringify(r.data), htmlTxt = String(r.html);
  for (const sec of SECRETS) {
    assert.ok(!dataTxt.includes(sec), use + ": data 不含 " + sec);
    assert.ok(!htmlTxt.includes(sec), use + ": html 不含 " + sec);
  }
  assert.ok(dataTxt.includes("***") && htmlTxt.includes("***"), use + ": 两路都留下了遮罩");
}
const b = await call("id=x&turn=t&use=b1");
assert.ok(JSON.stringify(b.data.result).includes("PATH=/usr/bin") && b.data.result.endsWith("ok"), "无关内容原样保留");
assert.equal(rec.items[0]!.t === "tool_use" && (rec.items[0] as { toolInput: { password: string } }).toolInput.password, "hunter2-pass", "不改动存储里的原记录");
console.log("tool-redact: /api/tool 的 input / result 在 data 与 html 两路都已脱敏");
