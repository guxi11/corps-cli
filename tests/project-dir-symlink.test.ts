// 单测: transcript 项目目录按 realpath 编码 + 新群引导丢会话不再让人 /new (2026-12-26)
// 运行: npx tsx tests/project-dir-symlink.test.ts
//
// 现场: `~/.wezard` 是指向 `~/.corps` 的软链, 引导 pane 的 cwd 写成 `~/.wezard/workspace`。
// Claude Code 按 realpath 起项目目录, daemon 却按字面路径编码 → 记在绑定里的 jsonlPath 永远不存在,
// 漂移跟随把它当成「进了 worktree」认领了目录里一份无关旧会话, pane cap 又按那份旧文件的 mtime
// 判「闲置 25h」把刚起的引导 pane 收了, 随后人收到「会话记录已丢失, 请发 /new」。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeProjectDir, projectDirFor, resolveCliBackend, spawnProjectDir } from "../src/shared/cli-backends.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "symlink-enc-")));
mkdirSync(join(root, "real", "workspace"), { recursive: true });
symlinkSync(join(root, "real"), join(root, "link"));

const viaLink = join(root, "link", "workspace");
const real = join(root, "real", "workspace");
const backend = resolveCliBackend({});
const projects = (cwd: string): string => spawnProjectDir(backend, cwd);
assert.equal(projects(viaLink), projects(real), "软链路径与真实路径预测到同一个项目目录");
assert.ok(projects(viaLink).endsWith(real.replace(/[/.]/g, "-")), "预测的是 realpath 编码");
// 读侧编码仍是字面的: project-links 靠它给别名目录算名字, 不能被 realpath 吞掉。
assert.notEqual(encodeProjectDir(viaLink), encodeProjectDir(real), "encodeProjectDir 仍按字面编码");
assert.equal(projectDirFor("/nonexistent/projects/x.jsonl", viaLink) === projectDirFor("/nonexistent/projects/x.jsonl", real), false);

// 目录不存在 (还没建 / 已删): 按字面编码, 不抛。
const ghost = join(root, "gone", "dir.x");
assert.ok(projects(ghost).endsWith(ghost.replace(/[/.]/g, "-")), "不存在的路径按字面编码");

// spawn 三处都走它 (tmux 新建 / 备用 / 无头启动计划)。
const spawn = readFileSync(new URL("../src/daemon/spawn-tmux.ts", import.meta.url), "utf8");
assert.equal(spawn.split("spawnProjectDir(").length - 1, 3, "buildSpare / spawnTmuxInner / headlessLaunchPlan 都按 realpath 预测 transcript 目录");

// 丢会话分支 (行为): 绑定的 pane 没了 + 转录也没了 —— 新群引导化身放掉绑定 (让下一句重开一个), 其余成员保留绑定走 fail-visible。
// 真 startMirror + 假 tmux (display-message 一律「pane 不在」) + 临时 store; isGuide 由 index.ts 注入的那个谓词。
{
  const { installFakeTmux } = await import("./support/fake-tmux.js");
  const tmux = installFakeTmux();
  tmux.answer({ code: 1 });
  const { ConfigSchema } = await import("../src/shared/config.js");
  const { loadMirrorStore } = await import("../src/daemon/mirror-store.js");
  const { startMirror } = await import("../src/daemon/mirror-bridge.js");
  const approvalFlows = await import("../src/daemon/approval.js");
  const { NO_IDENTITY } = await import("../src/daemon/session/types.js");
  const { FakeWecomClient } = await import("./support/fake-wecom-client.js");
  const pino = (await import("pino")).default;
  const cfg = ConfigSchema.parse({ bot: { botId: "t", secret: "s" }, daemon: { stateDir: join(root, "state") }, wrc: { allowFrom: ["user:tester"], cwd: root } });
  const noTransport = { of: () => undefined, byId: () => undefined, send: async () => ({ ok: false, reason: "x", retryable: false }), sendCard: async () => ({ ok: false, reason: "x", retryable: false }) };
  const lost = async (isGuide: ((t: string) => boolean) | undefined): Promise<boolean> => {
    const store = loadMirrorStore(join(root, `store-${Math.random().toString(36).slice(2)}.json`));
    store.set("chat:g", { sessionId: "gone-sid", jsonlPath: join(root, "projects", "x", "gone-sid.jsonl"), tmuxSession: "s", tmuxPane: "%gone", cwd: root } as never);
    const bridge = startMirror({ cfg, log: pino({ level: "silent" }), client: new FakeWecomClient().asClient(), transports: noTransport as never, store, approvalFlows, identity: NO_IDENTITY, ...(isGuide ? { isGuide } : {}) } as never);
    await bridge.restored;
    // 触发懒恢复: 随便一次按 target 的注入。
    await bridge.injectText("chat:g", "hi").catch(() => undefined);
    const kept = store.get("chat:g") !== undefined;
    bridge.shutdown();
    return kept;
  };
  assert.equal(await lost((t) => t === "chat:g"), false, "引导化身丢了会话: 放掉绑定");
  assert.equal(await lost((t) => t === "chat:other"), true, "非引导成员: 绑定保留 (fail-visible, 不静默新开)");
  assert.equal(await lost(undefined), true, "没注入谓词 (缺省都不是引导): 绑定保留");
  tmux.dispose();
}

console.log("project-dir-symlink: ok");
process.exit(0);
