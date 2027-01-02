// Rolepage 的服务端外壳 —— 只剩一张静态 HTML 骨架。
//
// 样式与脚本在 web/chat.css / web/chat.js, 由 /chat/app.css、/chat/app.js 独立提供
// (见 ./chat-http)。页面 shell 常驻不变, 资源按 ETag 缓存; 消息正文由服务端渲染
// (diff / ANSI / 语法高亮只在 shared/detail-render 实现一次)。
//
// 资源 URL 一律用相对路径 —— svr 常挂在反代子路径下 (如 /wc/role), 绝对路径会 404。
// /role 与 /chat 同在根下, 所以两者都能用同一个 `chat/app.js`。
//
// 左栏顶上是「Chats」标题 (右侧一行搜索提示), 下面直接是会话列表; 当前 role 的名片
// (身份 + 关系/日程入口) 住在右侧上下文面板顶部 (成员侧栏, 默认展开)。右栏
// 只管一个会话 —— 头上写这个群聊/私聊是什么, 下面是消息。关系与日程都是当前 role
// 的, 所以入口挂在名片上, 视图在右栏里换显。
//
// 用量卡 (.usage, #cx-usage) 紧跟成员名片 (上下文面板的成员模式), 不写 role 名 (名字已在名片 / 标题上); 页面其他地方不展示。
import { createHash } from "node:crypto";
import { SHARED_CSS, TURN_CSS } from "./detail-render.js";
import { readAsset, type Asset } from "./web-assets.js";
import { SPEAKER_KIT } from "./session-label.js";
import { escHtml as stdEscHtml } from "./std.js";
import { makeHighlight } from "./highlight.js";
import { makeAnsi } from "./ansi.js";
import { DEFAULT_TIER, SYSTEM_AUTHORS, TIER_EMOJI, WEB_CSRF_HEADER, tierEmoji } from "./brand-ids.js";
import { needState } from "./need-view.js";
import { packageVersion } from "./skill-sync.js";

/** 拼出来的资源的 ETag = 各片 ETag 之和 —— 任一片变了整体都失效, 缺片记 `-`。 */
const etagOf = (parts: readonly (Asset | undefined)[]): string =>
  `W/"${parts.map((a) => a?.etag.slice(3, -1) ?? "-").join("+")}"`;

/** 资源 URL 里的 ?v=: etag 的短摘要 (etag 本身形如 `W/"a+b+c"`, 带引号 / 斜杠, 放进 URL 又长又丑)。
 *  服务端比对时也认完整 etag (热换 CSS 拼的就是 `?v=<etag>`), 见 chat-http 的 asset 路由。 */
export const assetVersion = (a: Asset): string => createHash("sha1").update(a.etag).digest("hex").slice(0, 12);

/** 编进代码里的那几片样式 (SHARED_CSS / TURN_CSS) 没有文件 mtime: 按内容哈希算它那一片的 ETag ——
 *  只改了它们时 ETag 也得变, 否则浏览器拿 304 一直用旧样式 (改 detail-render 的 CSS 在页面上不生效)。 */
const BUILTIN_CSS: Asset = ((body) => ({ body, type: "text/css", etag: `W/"${createHash("sha1").update(body).digest("hex").slice(0, 12)}"` }))(`${SHARED_CSS}${TURN_CSS}`);

/** /chat/app.css = 代码高亮主题 + 详情页共用样式 + 本视图外壳样式。 */
export const chatStyles = (): Asset => {
  const [theme, own] = ["hljs-github.min.css", "chat.css"].map(readAsset);
  return {
    body: `${theme?.body ?? ""}${BUILTIN_CSS.body}${own?.body ?? ""}`,
    type: "text/css; charset=utf-8",
    etag: etagOf([theme, BUILTIN_CSS, own]),
  };
};

/** /chat/vendor.js = markdown-it + highlight.js, 随包分发。原先走 unpkg: 外网慢的时候
 *  head 里的阻塞脚本能把整页卡上十几秒, 而这两个库本来就不随页面变。 */
export const chatVendor = (): Asset => {
  const parts = ["markdown-it.min.js", "highlight.min.js"].map(readAsset);
  return {
    body: parts.map((a) => a?.body ?? "").join(";\n"),
    type: "text/javascript; charset=utf-8",
    etag: etagOf(parts),
  };
};

/** 提交 diff 弹层的渲染库 (diff2html 的 ui-base 包 + 它的样式, MIT, 见 docs/dev/arch/web.md): 只有打开 diff 才要, 所以不并进 vendor.js,
 *  由 chat.js 第一次开弹层时按壳上 `data-diff-js` / `data-diff-css` 的带版本 URL 懒加载 (语法高亮用 vendor.js 里已有的 hljs)。 */
/** 缺文件 (打包遗漏) 时回一份空资源: 路由照常 200, 前端拿不到 Diff2HtmlUI 就写「渲染库没加载上」。 */
const orEmpty = (a: Asset | undefined, type: string): Asset => a ?? { body: "", type, etag: 'W/"-"' };
export const diffScriptAsset = (): Asset => orEmpty(readAsset("diff2html-ui-base.min.js"), "text/javascript; charset=utf-8");
export const diffStylesAsset = (): Asset => orEmpty(readAsset("diff2html.min.css"), "text/css; charset=utf-8");

/** 发言头的原子 (session-label 的 SPEAKER_KIT) 与档位 emoji (brand-ids 的 tierEmoji) 原样拼成浏览器里的全局 `WZ` ——
 *  rolepage 与群里、room_read 走同一份实现, 不在 chat.js 里另抄一份 (emoji 表 / 回落档位以 JSON 注入, 函数源码就是数据:
 *  toString 即可送达; 测试把这段脚本跑一遍与 shared 的 tierEmoji 逐档比对)。 */
const KIT_FNS: Readonly<Record<string, (...a: never[]) => string>> = { ...SPEAKER_KIT, tierEmoji, needState };
// 工具正文的浏览器渲染要用同一份代码高亮 / ANSI 转换 (src/shared 的工厂函数原样送达, 不抄第二份)。
const KIT: Asset = ((body) => ({ body, type: "text/javascript", etag: `W/"${createHash("sha1").update(body).digest("hex").slice(0, 12)}"` }))(
  `var TIER_EMOJI = ${JSON.stringify(TIER_EMOJI)}, DEFAULT_TIER = ${JSON.stringify(DEFAULT_TIER)};\n` +
    `var WZ = (function () {\n` +
    `  var escHtml = ${stdEscHtml.toString()};\n` +
    // tsx/esbuild 的 keepNames 会把源码里的具名箭头包一层 __name(...) —— tsc 产物没有; 给一个恒等占位兼容两路执行。
    `  var __name = function (f) { return f; };\n` +
    `  var makeHighlight = ${makeHighlight.toString()};\n` +
    `  var makeAnsi = ${makeAnsi.toString()};\n` +
    `  var _hl = makeHighlight(escHtml);\n` +
    `  var _an = makeAnsi(escHtml);\n` +
    `${Object.entries(KIT_FNS).map(([k, f]) => `  var ${k} = ${f.toString()};`).join("\n")}\n` +
    // 品牌标识 (写路由的 CSRF 头名、各代系统作者 id) 同样从 brand-ids 注入, chat.js 里不写品牌字面量。
    `  return { ${Object.keys(KIT_FNS).map((k) => `${k}: ${k}`).join(", ")}, highlightCode: _hl.highlightCode, langFromPath: _hl.langFromPath, ansiToHtml: _an.ansiToHtml, ` +
    `csrfHeader: ${JSON.stringify(WEB_CSRF_HEADER)}, systemAuthors: ${JSON.stringify(SYSTEM_AUTHORS)} };\n})();\n`,
);

export const chatScript = (): Asset => {
  const own = readAsset("chat.js");
  return { body: `${KIT.body}${own?.body ?? ""}`, type: "text/javascript; charset=utf-8", etag: etagOf([KIT, own]) };
};

/** 页签图标: corps logo 小尺寸版 (docs/brand/icon-small.svg, ≤48px 用的 10 点三角), 所有 role 同一枚, 不随 role 换。 */
const FAVICON = encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect x="4" y="4" width="504" height="504" rx="72" fill="#F4F6F0" stroke="#C5CFBC" stroke-width="8"/><circle cx="121.7" cy="256.0" r="55.5" fill="#F2B01E" stroke="#B9800A" stroke-width="7"/><circle cx="215.2" cy="202.0" r="43.0" fill="#0A8A47"/><circle cx="215.2" cy="310.0" r="43.0" fill="#0A8A47"/><circle cx="308.8" cy="148.0" r="43.0" fill="#0A8A47"/><circle cx="308.8" cy="256.0" r="43.0" fill="#0A8A47"/><circle cx="308.8" cy="364.0" r="43.0" fill="#0A8A47"/><circle cx="402.3" cy="94.0" r="43.0" fill="#0A8A47"/><circle cx="402.3" cy="202.0" r="43.0" fill="#0A8A47"/><circle cx="402.3" cy="310.0" r="43.0" fill="#0A8A47"/><circle cx="402.3" cy="418.0" r="43.0" fill="#0A8A47"/></svg>`,
);

/** 官网地址的唯一常量: 页内 logo 链接用它 (README / site 里的同一地址是文档, 不走这里)。 */
export const OFFICIAL_SITE_URL = "https://guxi11.com/corps-cli/";

/** 页签标题 = 左栏左上角标题: 版本取包内 package.json, 读不到 (packageVersion 退 0.0.0) 就不带版本。 */
export const chatPageTitle = (version: string = packageVersion()): string =>
  version && version !== "0.0.0" ? `Corps v${version}` : "Corps";

/** 左栏标题的 HTML: 「Corps」+ 单独一个 span 装版本号 (样式上比名字小、更淡); 无版本时只有名字。 */
export const chatTitleHtml = (version: string = packageVersion()): string => {
  const [name = "Corps", ver] = chatPageTitle(version).split(" ");
  return ver ? `${escHtml(name)} <span class="side-ver">${escHtml(ver)}</span>` : escHtml(name);
};

const escHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

export const renderChatPage = (): string =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<meta name="theme-color" content="#f8f8f8">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="corps">
<title>${escHtml(chatPageTitle())}</title>
<link rel="icon" href="data:image/svg+xml,${FAVICON}">
<link rel="stylesheet" href="chat/app.css?v=${assetVersion(chatStyles())}">
</head><body data-diff-js="chat/diff.js?v=${assetVersion(diffScriptAsset())}" data-diff-css="chat/diff.css?v=${assetVersion(diffStylesAsset())}">
<div class="app" id="app">
  <aside class="side">
    <header class="side-head" id="side-head">
      <h1 class="side-title"><a class="side-logo" href="${OFFICIAL_SITE_URL}" target="_blank" rel="noopener" aria-label="corps 官网" title="corps 官网"></a>${chatTitleHtml()}</h1>
    </header>
    <div class="side-body">
      <nav class="convs" id="convs" aria-label="会话"></nav>
    </div>
  </aside>
  <main class="main">
    <header class="chathead" id="chathead">
      <button class="back" id="tb-back" aria-label="返回会话列表"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3 5 8l5 5"/></svg></button>
      <div class="ch-who" id="ch-who"></div>
      <div class="ch-acts" id="ch-acts"></div>
      <button type="button" class="cx-handle" id="cx-handle" aria-label="展开上下文面板" title="展开" hidden></button>
    </header>
    <div class="thread-box"><div class="thread" id="thread"><div class="thread-in" id="thread-in"></div></div><button type="button" class="to-bottom" id="to-bottom" aria-label="回到底部" title="回到底部" hidden><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 3v10M3.5 8.5 8 13l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button></div>
    <div class="pane" id="pane-plan" hidden><div class="plan-in" id="plan-in"></div></div>
    <div class="pane" id="pane-graph" hidden><div class="graph-in" id="graph-in"></div></div>
    <div class="pane" id="pane-stats" hidden><div class="board-in st-in" id="stats-in"></div></div>
    <div class="pane" id="pane-me" hidden><div class="board-in st-in me-in" id="me-in"></div></div>
  </main>
  <aside class="gside" id="gside" hidden aria-label="上下文面板">
    <div class="cx-shell">
      <header class="rolebar" id="rolebar">
        <div class="who" id="rb-who"></div>
      </header>
      <footer class="usage" id="cx-usage" hidden></footer>
      <header class="cx-head" id="cx-head"></header>
      <div class="cx-body" id="cx-body"></div>
    </div>
  </aside>
</div>
<script src="chat/vendor.js?v=${assetVersion(chatVendor())}" defer></script>
<script src="chat/app.js?v=${assetVersion(chatScript())}" defer></script>
</body></html>`;
