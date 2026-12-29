// web 输入框的 `.me` 前缀路由 (纯函数): 只有开头第一个 name token 是 `.me` 才分流到全局 me。
// 判据沿用 session-label 的 nameTokenRe (兼容 `👮 me` 记号), 名字精确等于 ME_TAG。
import { nameTokenRe } from "./session-label.js";

export const ME_TAG = "me";

/** 消息开头 (trimStart 后) 的第一个 name token 是不是 `.me`。`.metoo` / 句中出现的 `.me` 都不算。 */
export const leadingMe = (text: string): boolean => {
  const m = nameTokenRe().exec(text.trimStart());
  return !!m && m.index === 0 && m[2] === ME_TAG;
};
