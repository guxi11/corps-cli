// 假的 `claude -p --input-format stream-json`: 只模仿无头驱动依赖的那几种行 (init / 回显 / result / control_response)。
// FAKE_MODE: die = 一起来就退 · noack = 不回显 · noinit = 不应答 initialize · apikey = 账号报成 API 计费 · (缺省) 正常。消息正文里的关键字: HANG = 这一轮不收尾直到被中断; CRASH = 回显后退出。
// FAKE_ENV_OUT: 起来时把关心的环境变量写进这个文件 (测剥 key)。
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const mode = process.env.FAKE_MODE ?? "";
if (process.env.FAKE_ENV_OUT) writeFileSync(process.env.FAKE_ENV_OUT, JSON.stringify({ key: process.env.ANTHROPIC_API_KEY ?? null, pane: process.env.TMUX_PANE ?? null, managed: process.env.CORPS_MANAGED ?? null, args: process.argv.slice(2) }));
if (mode === "die") { process.stderr.write("bad flag --nope\n"); process.exit(3); }
const argv = process.argv.slice(2);
const sid = argv[argv.indexOf("--session-id") + 1] && argv.includes("--session-id") ? argv[argv.indexOf("--session-id") + 1] : argv[argv.indexOf("--resume") + 1];
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let inited = false;
let hanging = false;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (!inited && m.type === "user") { inited = true; out({ type: "system", subtype: "init", session_id: sid, apiKeySource: process.env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : "none", model: "fake" }); }
  if (m.type === "control_request" && m.request.subtype === "initialize") {
    if (mode === "noinit") return;
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {
      claude_code_version: "9.9.9-fake", current_permission_mode: "default",
      account: mode === "apikey" ? { apiProvider: "firstParty" } : { apiProvider: "firstParty", subscriptionType: "Claude Max" },
    } } });
    return;
  }
  if (m.type === "control_request") {
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id } });
    if (hanging) { hanging = false; setTimeout(() => out({ type: "result", subtype: "error_during_execution", session_id: sid, is_error: true }), 20); }
    return;
  }
  const text = m.message.content[0].text;
  if (mode !== "noack") out({ type: "user", isReplay: true, uuid: m.uuid, session_id: sid, message: m.message });
  if (text.includes("CRASH")) process.exit(2);
  if (text.includes("HANG")) { hanging = true; return; }
  setTimeout(() => out({ type: "result", subtype: "success", session_id: sid, is_error: false, result: "ok" }), 30);
}).on("close", () => process.exit(0));
