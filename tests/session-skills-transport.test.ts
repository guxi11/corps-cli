// skill 按会话所属传输携带: 企微 pane 带 wecom-unified, 飞书 / Slack / 微信 pane 不带, 认不出传输 = 只带不限传输的。
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSkillManifest, prepareSessionSkills, readSkillManifest, sessionSkillArgs, skillScopeKey, skillTransportOf, skillsForTransport,
} from "../src/shared/session-skills.js";

// ── 包里那张清单: wecom-unified 只给企微 ──
const manifest = readSkillManifest();
assert.deepEqual(manifest["wecom-unified"], ["wecom"], "包内清单把 wecom-unified 限定给 wecom");

// ── target → 传输 ──
const kindOf = skillTransportOf;
assert.equal(kindOf("chat:wrabc"), "wecom");
assert.equal(kindOf("chat:wrabc#fix"), "wecom", "slot 后缀不影响");
assert.equal(kindOf("user:zhangsan"), "wecom");
assert.equal(kindOf("wecom@b2:chat:wr1"), "wecom", "命名企微 bot 仍是 wecom");
assert.equal(kindOf("feishu:chat:oc_x"), "feishu");
assert.equal(kindOf("feishu:chat:oc_x#a"), "feishu");
assert.equal(kindOf("feishu@sales:user:ou_x#me"), "feishu");
assert.equal(kindOf("slack:chat:C1"), "slack");
assert.equal(kindOf("chat:wx_abc"), "weixin");
assert.equal(kindOf(undefined), undefined, "没给 target = 认不出");
assert.equal(kindOf(""), undefined);
assert.equal(kindOf("wezard:internal"), undefined, "daemon 内部会话不是任何 IM");
assert.equal(kindOf("wezard:internal#steward"), undefined);

// ── 纯选择 ──
const names = ["wecom-unified", "mine"];
assert.deepEqual(skillsForTransport(names, manifest, "wecom"), ["wecom-unified", "mine"]);
assert.deepEqual(skillsForTransport(names, manifest, "feishu"), ["mine"]);
assert.deepEqual(skillsForTransport(names, manifest, "slack"), ["mine"]);
assert.deepEqual(skillsForTransport(names, manifest, "weixin"), ["mine"]);
assert.deepEqual(skillsForTransport(names, manifest, undefined), ["mine"], "认不出传输 = 不带受限的");
assert.deepEqual(skillsForTransport(names, {}, undefined), ["wecom-unified", "mine"], "没有清单 = 都不受限 (老包)");

// ── 分档键: 清单点过名的传输各一档, 其余共用 _ ──
assert.equal(skillScopeKey(manifest, "wecom"), "wecom");
assert.equal(skillScopeKey(manifest, "feishu"), "_");
assert.equal(skillScopeKey(manifest, "slack"), "_");
assert.equal(skillScopeKey(manifest, undefined), "_");
assert.equal(skillScopeKey({}, "wecom"), "_", "没有清单 = 不分档");

// ── 清单解析容错 ──
assert.deepEqual(parseSkillManifest("not json"), {});
assert.deepEqual(parseSkillManifest("[1]"), {});
assert.deepEqual(parseSkillManifest('{"_doc":"x","a":["wecom"],"b":"wecom","c":[1]}'), { a: ["wecom"] });

// ── 落盘: 插件壳里软链出来的就是该带的 ──
const stateDir = mkdtempSync(join(tmpdir(), "corps-skill-tx-"));
const linked = (spec: ReturnType<typeof prepareSessionSkills>): string[] =>
  spec ? readdirSync(join(spec.pluginDir, "skills")).sort() : [];
try {
  // 只有内置 skill (首次调用会物化 wecom-unified)
  const wecom = prepareSessionSkills(stateDir, kindOf("chat:wrabc#a"));
  assert.ok(wecom, "企微 pane 有 skill");
  assert.deepEqual(wecom.names, ["wecom-unified"]);
  assert.deepEqual(linked(wecom), ["wecom-unified"]);
  assert.ok(lstatSync(join(wecom.pluginDir, "skills", "wecom-unified")).isSymbolicLink());
  assert.ok(existsSync(join(wecom.pluginDir, "skills", "wecom-unified", "SKILL.md")), "软链指得到内容");
  assert.deepEqual(sessionSkillArgs("claude", wecom), ["--plugin-dir", wecom.pluginDir]);
  assert.deepEqual(sessionSkillArgs("codex", wecom), []);

  for (const t of ["feishu:chat:oc_x", "slack:chat:C1", "chat:wx_1", undefined, "wezard:internal"]) {
    assert.equal(prepareSessionSkills(stateDir, kindOf(t)), undefined, `${t ?? "(无 target)"}: 只有企微 skill 时不挂插件壳`);
  }

  // 用户自己放一个 skill (清单没提 → 所有传输都带)
  mkdirSync(join(stateDir, "skills", "mine"), { recursive: true });
  writeFileSync(join(stateDir, "skills", "mine", "SKILL.md"), "---\nname: mine\ndescription: x\n---\n");
  const feishu = prepareSessionSkills(stateDir, kindOf("feishu:chat:oc_x"));
  assert.deepEqual(feishu?.names, ["mine"], "飞书 pane 不带企微 skill, 带用户自己的");
  assert.deepEqual(linked(feishu), ["mine"]);
  const slack = prepareSessionSkills(stateDir, kindOf("slack:chat:C1"));
  assert.deepEqual(slack?.names, ["mine"]);
  assert.equal(slack?.pluginDir, feishu?.pluginDir, "不受限的传输共用一个壳");
  const unknown = prepareSessionSkills(stateDir, kindOf(undefined));
  assert.deepEqual(unknown?.names, ["mine"], "认不出传输 = 只带不限传输的");
  const wecom2 = prepareSessionSkills(stateDir, kindOf("user:zhangsan"));
  assert.deepEqual(wecom2?.names, ["mine", "wecom-unified"], "企微 pane 两个都带");
  assert.notEqual(wecom2?.pluginDir, feishu?.pluginDir, "企微与其它传输的壳分开");
  assert.deepEqual(linked(feishu), ["mine"], "给企微建壳不影响飞书那份");

  // 用户删掉一个 skill: 对应壳里的死链被清掉
  rmSync(join(stateDir, "skills", "mine"), { recursive: true, force: true });
  assert.equal(prepareSessionSkills(stateDir, kindOf("feishu:chat:oc_x")), undefined);
  assert.deepEqual(linked(wecom2), ["mine", "wecom-unified"], "旧壳没被重建前内容不变 (已在跑的 pane 不动)");
  assert.deepEqual(prepareSessionSkills(stateDir, kindOf("user:z"))?.names, ["wecom-unified"]);
  assert.deepEqual(linked(wecom2), ["wecom-unified"], "同档再 prepare 一次: 死链清掉");
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}

console.log("session-skills-transport: all ok");
