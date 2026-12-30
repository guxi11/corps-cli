import assert from "node:assert/strict";
import { chatPageTitle, OFFICIAL_SITE_URL, renderChatPage } from "../src/shared/chat-render.js";

assert.equal(chatPageTitle("1.2.3"), "Corps v1.2.3");
assert.equal(chatPageTitle("0.0.0"), "Corps");
assert.equal(chatPageTitle(""), "Corps");
const html = renderChatPage();
assert.match(html, /<title>Corps v\d+\.\d+\.\d+[^<]*<\/title>/);
assert.match(html, /<\/a>Corps (<span class="side-ver">v[\d.]+[^<]*<\/span>)?<\/h1>/);
assert.ok(html.includes(`<a class="side-logo" href="${OFFICIAL_SITE_URL}" target="_blank" rel="noopener"`));
console.log("ok");
