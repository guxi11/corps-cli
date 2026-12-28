// relay 瘦身的回归钉: 每个 pane 一个 relay 进程, 内存按 pane 数放大。
// 2026-12-28 实测 (node 22, smaps_rollup 私有脏页): 空 ESM 6.9MB; 静态 `import … from "node:http"` 12.0MB;
// 同一个 http 用 createRequire 加载 7.3MB → relay 由 12.5MB 降到 8.3MB (PSS 15.4 → 12.5MB)。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/mcp/relay.ts", import.meta.url), "utf8");
const imports = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gmu)].map((m) => m[1]!);

assert.ok(!imports.includes("node:http") && !imports.includes("http"), "node:http 不许静态 import (ESM 包装白多 ~5MB/pane), 走 createRequire");
assert.match(src, /createRequire\(import\.meta\.url\)\("node:http"\)/, "http 经 createRequire 加载");
// 只许内建 + 两个纯内建的 shared 模块: 一旦拖进 SDK / zod / daemon 就回到每 pane ~33MB。
const allowed = (s: string): boolean => s.startsWith("node:") || /^\.\.\/shared\/(daemon-addr|daemon-token|home|brand-ids)\.js$/.test(s);
assert.deepEqual(imports.filter((s) => !allowed(s)), [], "relay 只依赖 node 内建与 shared/{daemon-addr,daemon-token,home,brand-ids}");
console.log("relay-lean ok");
