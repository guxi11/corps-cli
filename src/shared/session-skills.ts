// 企业微信等"只该在 corps 会话里出现"的 skill 也走**按会话注入** —— 全机
// ~/.codebuddy/skills / ~/.claude/skills 里不留任何东西, 人自己开的 CLI 会话看不见它。
//
//   claude / claude-internal / codebuddy : `--plugin-dir <pluginDir>`
//   codex: 没有这个参数, 不注入 (它的 skill 面不走这里)
//
// 插件目录只是壳, skills/ 里每一项是指向 <stateDir>/skills/<name> 的相对软链 ——
// 升级某个 skill 只替换内容, 启动行不用动。
import { existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { transportOfRoomId } from "./room-kind.js";
import { baseOfKey, isInternalKey } from "./session-label.js";
import { writeIfChanged } from "./session-hooks.js";
import { bundleRoot, ensureBundledSkills } from "./skill-sync.js";
import type { TransportId } from "./transport.js";

export interface SessionSkillSpec {
  /** --plugin-dir 用的插件目录。 */
  pluginDir: string;
  /** 这次实际挂上的 skill 名 (目录里有 SKILL.md 才算)。 */
  names: string[];
}

// ── 按传输挑 skill ──────────────────────────────────────────────────────
// 一句人话: 包里有张清单 skills/transports.json, 写着「哪个 skill 只给哪种 IM 的会话用」(企微文档套件 →
// 只给企微); 清单里没提的 skill (含用户自己放的) 一律都带。起会话时先看这个会话挂在哪种 IM 上
// (飞书群 / Slack 群 / 企微群 …), 只挂清单允许的那几个; 认不出是哪种 IM = 只带「不限传输」的。

/** skill 名 → 只许携带它的传输种类; 没列的 skill 不受限。 */
export type SkillTransportManifest = Readonly<Record<string, readonly string[]>>;

/** 解析清单文本: 坏 JSON / 形状不对 = 空清单 (= 都不受限, 与没有这份清单的老包一致); `_` 开头的键是注释。 */
export const parseSkillManifest = (raw: string): SkillTransportManifest => {
  try {
    const j = JSON.parse(raw) as unknown;
    if (!j || typeof j !== "object" || Array.isArray(j)) return {};
    return Object.fromEntries(Object.entries(j as Record<string, unknown>)
      .filter(([k, v]) => !k.startsWith("_") && Array.isArray(v) && v.every((x) => typeof x === "string"))
      .map(([k, v]) => [k, v as string[]]));
  } catch { return {}; }
};

export const readSkillManifest = (): SkillTransportManifest => {
  try { return parseSkillManifest(readFileSync(join(bundleRoot(), "transports.json"), "utf8")); }
  catch { return {}; }
};

/** 这个会话挂在哪种 IM 上: 看 target 的 home 群 (`chat:x#slot` → `chat:x`; 私有成员也按它的 home 群判);
 *  daemon 内部会话 / 没给 target = 认不出 = undefined。 */
export const skillTransportOf = (target: string | undefined): TransportId | undefined => {
  const t = (target ?? "").trim();
  return !t || isInternalKey(t) ? undefined : transportOfRoomId(baseOfKey(t));
};

/** 这些 skill 里该给 kind 这种传输带的: 清单没提的都带, 清单提了的只给列出的传输 (kind 认不出 = 不给)。 */
export const skillsForTransport = (names: readonly string[], manifest: SkillTransportManifest, kind: string | undefined): string[] =>
  names.filter((n) => !manifest[n] || (kind !== undefined && manifest[n]!.includes(kind)));

/** 备用池 / 插件壳的分档键: 清单里点过名的传输各自一档, 其余 (含认不出) 共用 `_` —— 同档的会话 skill 集合必然相同。 */
export const skillScopeKey = (manifest: SkillTransportManifest, kind: string | undefined): string =>
  kind !== undefined && Object.values(manifest).some((ks) => ks.includes(kind)) ? kind : "_";

const skillDirs = (stateDir: string): Array<{ name: string; dir: string }> => {
  const root = join(stateDir, "skills");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() || d.isSymbolicLink())
    .map((d) => ({ name: d.name, dir: join(root, d.name) }))
    .filter((s) => existsSync(join(s.dir, "SKILL.md")))
    .sort((a, b) => a.name.localeCompare(b.name));
};

/** 写插件壳并把该传输该带的 <stateDir>/skills/* 软链进去 (每个分档一个壳, 见 skillScopeKey)。
 *  没有 skill 就返回 undefined —— daemon 照常跑, 只是 pane 里少了这批工具知识。
 *  `kind` = 会话的传输种类 (`skillTransportOf(target)`); 不给 / 认不出 = 只带不限传输的 skill。 */
export const prepareSessionSkills = (stateDir: string, kind?: string): SessionSkillSpec | undefined => {
  // 包内置的 skill (企微文档套件) 先落到 <stateDir>/skills: 新装零操作, 老装升级 npm 后
  // 第一次 spawn 就拿到新版; 用户改过 / 删过的不覆盖 (规则见 skill-sync.ts)。
  // 物化失败只意味着少一批工具知识, 不能挡住挂载本身。
  try { ensureBundledSkills(stateDir); } catch { /* 忽略 */ }
  const manifest = readSkillManifest();
  const allowed = new Set(skillsForTransport(skillDirs(stateDir).map((s) => s.name), manifest, kind));
  const skills = skillDirs(stateDir).filter((s) => allowed.has(s.name));
  if (!skills.length) return undefined;
  // 旧版的单一壳 session-skill-plugin/ 不再维护: 已在跑的 pane 的启动行还指着它, 留着不动, 下次 spawn 起改用分档壳。
  const pluginDir = join(stateDir, "session-skill-plugins", skillScopeKey(manifest, kind));
  const dir = join(pluginDir, "skills");
  mkdirSync(dir, { recursive: true });
  writeIfChanged(join(pluginDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify({ name: "corps-session-skills", version: "0.0.0", description: "corps 按会话注入的 skill" }, null, 2)}\n`);
  const names = skills.map((s) => s.name);
  // 上游删掉的 skill / 改名的目录: 插件里别留死链, 否则 CLI 还报它可用。
  for (const entry of readdirSync(dir)) if (!names.includes(entry)) rmSync(join(dir, entry), { force: true });
  for (const s of skills) {
    const link = join(dir, s.name);
    const target = relative(dir, s.dir);
    try { if (readlinkSync(link) === target) continue; } catch { /* 没有或不是软链: 重建 */ }
    try { rmSync(link, { force: true }); symlinkSync(target, link, "dir"); } catch { /* 单项失败不影响其它 */ }
  }
  return { pluginDir, names };
};

/** 后端对应的注入参数; codex 没有 --plugin-dir。 */
export const sessionSkillArgs = (backendName: string, spec: SessionSkillSpec): string[] =>
  backendName === "codex" ? [] : ["--plugin-dir", spec.pluginDir];
