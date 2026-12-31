// web 输入框的 `.me` 前缀路由 (纯函数): 只有开头第一个 name token 是 `.me` 才分流到全局 me。
// 判据沿用 session-label 的 nameTokenRe (兼容 `👮 me` 记号), 名字精确等于 ME_TAG。
import { nameTokenRe } from "./session-label.js";

export const ME_TAG = "me";

/** 消息开头 (trimStart 后) 的第一个 name token 是不是 `.me`。`.metoo` / 句中出现的 `.me` 都不算。 */
export const leadingMe = (text: string): boolean => {
  const m = nameTokenRe().exec(text.trimStart());
  return !!m && m.index === 0 && m[2] === ME_TAG;
};

/** 行首 `.name` 后紧跟 `/cmd [args]` (`.me /kill` / `.fix: /stop`) = 对该成员执行斜杠命令。
 *  命令名只认字母/数字/-/? 的单段 (`/tmp/x` 之类路径不算); `.name 文本` 与句中的 `/cmd` 都不算。 */
export const leadingNamedSlash = (text: string): { name: string; cmd: string } | undefined => {
  const lead = text.trimStart();
  const m = nameTokenRe().exec(lead);
  if (!m || m.index !== 0) return undefined;
  const cmd = lead.slice(m[0].length).replace(/^[\s​-‍⁠﻿:：]+/u, "").trim();
  return /^\/[\p{L}\p{N}?_-]+(?:\s|$)/u.test(cmd) ? { name: m[2] ?? "", cmd } : undefined;
};
