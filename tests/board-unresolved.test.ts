// rolepage 看板: 站在 role 页却认不出账本身份时必须明说「显示全部」(web/chat.js bdUnresolved, 按标记截出来跑);
// 服务端对名册里查不到的 wizard 回落 `.uid前缀`, 不发裸 uid (shared/room.ts unnamedWizard + chat-http namesOf + room-facts namesFor)。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unnamedWizard } from "../src/shared/room.js";

const src = readFileSync(new URL("../src/web/chat.js", import.meta.url), "utf8");
const m = /\/\/ <board-notice>\n([\s\S]*?)\/\/ <\/board-notice>/.exec(src);
assert.ok(m, "chat.js 里找得到 board-notice 标记");
const unresolved = new Function(m![1]!.replace("var bdUnresolved =", "return") + "\n")() as (role: string, who: string) => boolean;

assert.equal(unresolved("lisct-2", ""), true, "有 role 却没有 who: 退化成全部, 要提示");
assert.equal(unresolved("lisct-2", "wf1eaea68016b"), false, "认得出: 不提示");
assert.equal(unresolved("human:admin", "human:admin"), false);
assert.equal(unresolved("", ""), false, "没有 role (纯 room 视角): 全部本来就是预期");

assert.equal(unnamedWizard("w8bac683ef1f3"), ".w8bac68", "uid → .前7位");
assert.equal(unnamedWizard("alice"), "alice", "不是 uid 的原样 (已是名字 / 旧 key)");

// 两处 nameOf 都走回落
const chatHttp = readFileSync(new URL("../src/shared/chat-http.ts", import.meta.url), "utf8");
const roomFacts = readFileSync(new URL("../src/daemon/room-facts.ts", import.meta.url), "utf8");
assert.match(chatHttp, /\?\? unnamedWizard\(w\.id\)/, "chat-http namesOf 回落 unnamedWizard");
assert.match(roomFacts, /\?\? unnamedWizard\(w\.id\)/, "room-facts namesFor 回落 unnamedWizard");
console.log("board-unresolved ok");
