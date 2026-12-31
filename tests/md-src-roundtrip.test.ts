// M-09: 气泡正文原文经 <script class=md-src> 往返必须逐字还原 —— 不再带字面 &gt; &#39; &amp; (双重转义)。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mdSrc } from "../src/shared/detail-render.js";

// 读侧: 取 chat.js 里 mdSrcText 本体, 喂一个只有 textContent 的假节点 (script 内容 = 原始文本, 不解码实体)。
const js = readFileSync(new URL("../src/web/chat.js", import.meta.url), "utf8");
const a = js.indexOf("  var mdSrcText = function");
const b = js.indexOf("  var fillMd = function", a);
assert.ok(a > 0 && b > a, "chat.js 的 mdSrcText 段标记找不到了");
const mdSrcText = new Function(js.slice(a, b) + "; return mdSrcText;")() as (n: { textContent: string }) => string;
const scriptText = (html: string): string => {
  const m = /^<script type="application\/json" class="md-src">([\s\S]*)<\/script>$/.exec(html);
  assert.ok(m, "只有一个 <script> 包住: 正文里没有能提前收口的 </script");
  return m[1];
};

const cases = [
  "a => b",
  `it's "quoted" & <b>x</b>`,
  "https://x.test/?x=1&y=2&amp;z=3",
  "line1\nline2\ttab\\back\\slash",
  "```ts\nconst f = (x) => x < 1 && x > 0 ? '&' : \"<\";\n```",
  "</script><script>alert(1)</script>",
  "<!--<script>x</script>-->",
  "   中文 🫡",
  "",
];
for (const body of cases) {
  const html = mdSrc(body);
  const inner = scriptText(html);
  assert.ok(!/<(\/script|!--)/i.test(inner), `正文里的 < 必须被中和: ${JSON.stringify(body)}`);
  assert.ok(!/&(gt|lt|amp|quot|#39);/.test(inner) || body.includes("&"), "没有凭空多出实体");
  assert.equal(mdSrcText({ textContent: inner }), body, `往返还原: ${JSON.stringify(body)}`);
}
// 回归: 旧实现 escHtml 后读回是 &gt; / &#39; —— 现在必须是原字符。
assert.equal(mdSrcText({ textContent: scriptText(mdSrc("=> '&'")) }), "=> '&'");
console.log("md-src roundtrip ok");
