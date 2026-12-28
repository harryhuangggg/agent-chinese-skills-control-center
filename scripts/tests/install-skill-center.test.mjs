import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const installerUrl = new URL("../install-skill-center.mjs", import.meta.url);

async function loadInstaller() {
  return import(installerUrl.href);
}

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-center-installer-test-"));
  const projectRoot = path.join(root, "project");
  const home = path.join(root, "home");
  await mkdir(path.join(projectRoot, ".codex-plugin"), { recursive: true });
  await mkdir(path.join(projectRoot, "mcp-server"), { recursive: true });
  await mkdir(path.join(projectRoot, "skills", "chinese-skill-center"), { recursive: true });
  await writeFile(
    path.join(projectRoot, ".codex-plugin", "plugin.json"),
    JSON.stringify({ name: "codex-chinese-skill-center", version: "0.1.0" }),
  );
  await writeFile(path.join(projectRoot, "mcp-server", "server.mjs"), "export {};\n");
  await writeFile(
    path.join(projectRoot, "skills", "chinese-skill-center", "SKILL.md"),
    "---\nname: chinese-skill-center\ndescription: Test.\n---\n",
  );
  return { root, projectRoot, home };
}

test("installer rejects Node versions older than 24", async () => {
  const { assertCompatibleNodeVersion } = await loadInstaller();
  assert.throws(
    () => assertCompatibleNodeVersion("v23.11.0", "/usr/local/bin/node"),
    /Node\.js 24 or newer/,
  );
});

test("installer copies only the plugin payload into a temporary home", async () => {
  const { installSkillCenter } = await loadInstaller();
  const { projectRoot, home } = await createFixture();

  const result = await installSkillCenter({
    projectRoot,
    home,
    nodePath: process.execPath,
    skipRegister: true,
  });

  assert.equal(result.pluginTarget, path.join(home, "plugins", "codex-chinese-skill-center"));
  assert.equal(
    JSON.parse(await readFile(path.join(result.pluginTarget, ".codex-plugin", "plugin.json"))).name,
    "codex-chinese-skill-center",
  );
  assert.match(await readFile(path.join(result.pluginTarget, "skills", "chinese-skill-center", "SKILL.md"), "utf8"), /Test/);
  await assert.rejects(readFile(path.join(result.pluginTarget, "scripts", "run-skill-center-mcp.ps1")));
});

test("installer preserves unrelated Marketplace fields and plugin entries", async () => {
  const { installSkillCenter } = await loadInstaller();
  const { projectRoot, home } = await createFixture();
  const marketplacePath = path.join(home, ".agents", "plugins", "marketplace.json");
  await mkdir(path.dirname(marketplacePath), { recursive: true });
  await writeFile(
    marketplacePath,
    JSON.stringify({
      name: "personal",
      custom: { keep: true },
      plugins: [{ name: "other-plugin", source: { source: "local", path: "./other" } }],
    }),
  );

  await installSkillCenter({ projectRoot, home, nodePath: process.execPath, skipRegister: true });

  const marketplace = JSON.parse(await readFile(marketplacePath, "utf8"));
  assert.deepEqual(marketplace.custom, { keep: true });
  assert.equal(marketplace.plugins.find((item) => item.name === "other-plugin").source.path, "./other");
  assert.equal(
    marketplace.plugins.find((item) => item.name === "codex-chinese-skill-center").source.path,
    "./plugins/codex-chinese-skill-center",
  );
});

test("reinstall is idempotent and leaves no staging or backup directories", async () => {
  const { installSkillCenter } = await loadInstaller();
  const { projectRoot, home } = await createFixture();
  const options = { projectRoot, home, nodePath: process.execPath, skipRegister: true };
  const first = await installSkillCenter(options);
  await writeFile(path.join(first.pluginTarget, "stale.txt"), "old");

  await installSkillCenter(options);

  await assert.rejects(readFile(path.join(first.pluginTarget, "stale.txt")));
  const marketplace = JSON.parse(await readFile(first.marketplacePath, "utf8"));
  assert.equal(
    marketplace.plugins.filter((item) => item.name === "codex-chinese-skill-center").length,
    1,
  );
  assert.deepEqual(
    (await readdir(path.dirname(first.pluginTarget))).filter(
      (name) => name.includes(".staging-") || name.includes(".backup-"),
    ),
    [],
  );
});

test("marketplace failure restores the previous plugin without transaction residue", async () => {
  const { installSkillCenter } = await loadInstaller();
  const { projectRoot, home } = await createFixture();
  const pluginsRoot = path.join(home, "plugins");
  const pluginTarget = path.join(pluginsRoot, "codex-chinese-skill-center");
  const marketplacePath = path.join(home, ".agents", "plugins", "marketplace.json");
  await mkdir(path.join(pluginTarget, "nested"), { recursive: true });
  await writeFile(path.join(pluginTarget, "old-marker.txt"), "previous plugin");
  await writeFile(path.join(pluginTarget, "nested", "preserve.txt"), "keep this too");
  await mkdir(path.dirname(marketplacePath), { recursive: true });
  await writeFile(marketplacePath, JSON.stringify({ plugins: [] }));

  await assert.rejects(
    installSkillCenter({ projectRoot, home, nodePath: process.execPath, skipRegister: true }),
    /missing its name field/,
  );

  assert.equal(await readFile(path.join(pluginTarget, "old-marker.txt"), "utf8"), "previous plugin");
  assert.equal(
    await readFile(path.join(pluginTarget, "nested", "preserve.txt"), "utf8"),
    "keep this too",
  );
  assert.deepEqual((await readdir(pluginTarget)).sort(), ["nested", "old-marker.txt"]);
  assert.deepEqual(
    (await readdir(pluginsRoot)).filter(
      (name) => name.includes(".staging-") || name.includes(".backup-"),
    ),
    [],
  );
});

test("installed MCP config contains verified absolute executable and server paths", async () => {
  const { installSkillCenter } = await loadInstaller();
  const { projectRoot, home } = await createFixture();
  const result = await installSkillCenter({
    projectRoot,
    home,
    nodePath: process.execPath,
    skipRegister: true,
  });

  const config = JSON.parse(await readFile(path.join(result.pluginTarget, ".mcp.json"), "utf8"));
  const server = config.mcpServers["codex-chinese-skill-center"];
  assert.equal(path.isAbsolute(server.command), true);
  assert.equal(server.command, path.resolve(process.execPath));
  assert.equal(server.cwd, path.resolve(result.pluginTarget));
  assert.deepEqual(server.args, [path.resolve(result.pluginTarget, "mcp-server", "server.mjs")]);
});

test("installed MCP config completes initialize and exposes all fifteen tools", async () => {
  const { installSkillCenter } = await loadInstaller();
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-center-installed-smoke-"));
  const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
  const result = await installSkillCenter({
    projectRoot,
    home: path.join(root, "home"),
    nodePath: process.execPath,
    skipRegister: true,
  });
  const config = JSON.parse(await readFile(path.join(result.pluginTarget, ".mcp.json"), "utf8"));
  const server = config.mcpServers["codex-chinese-skill-center"];
  const child = spawn(server.command, server.args, {
    cwd: server.cwd,
    env: { ...process.env, HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const replies = [];
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString("utf8");
    for (;;) {
      const end = output.indexOf("\n");
      if (end < 0) break;
      const line = output.slice(0, end);
      output = output.slice(end + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("installed MCP smoke test timed out")), 10_000);
    const poll = setInterval(() => {
      if (replies.some((reply) => reply.id === 2)) {
        clearInterval(poll);
        clearTimeout(timeout);
        resolve();
      }
    }, 20);
    child.on("error", reject);
  });
  child.kill();
  assert.ok(replies.find((reply) => reply.id === 1)?.result);
  assert.equal(replies.find((reply) => reply.id === 2)?.result?.tools?.length, 15);
});

test("macOS shell entrypoints use Node and open without PowerShell", async () => {
  const installScript = await readFile(new URL("../install-skill-center.sh", import.meta.url), "utf8");
  const launchScript = await readFile(
    new URL("../launch-chatgpt-skill-center.sh", import.meta.url),
    "utf8",
  );

  assert.match(installScript, /install-skill-center\.mjs/);
  assert.match(installScript, /--version/);
  assert.match(installScript, /NODE_VERSION=\$\("\$NODE_PATH" --version/);
  assert.doesNotMatch(installScript, /powershell/i);
  assert.match(launchScript, /open\s+-a/);
  assert.match(launchScript, /SKILL_CENTER_APP_NAME/);
  assert.match(launchScript, /CHATGPT_APP_NAME/);
});

test("PowerShell installer delegates payload installation and omits the legacy MCP runner", async () => {
  const script = await readFile(new URL("../install-skill-center.ps1", import.meta.url), "utf8");
  assert.match(script, /install-skill-center\.mjs/);
  assert.doesNotMatch(script, /run-skill-center-mcp\.ps1/);
});

test("macOS development check validates the target architecture and toolchain", async () => {
  const script = await readFile(new URL("../check-macos-dev.sh", import.meta.url), "utf8");
  for (const expected of [
    "uname -s",
    "uname -m",
    "sw_vers",
    "xcode-select -p",
    "brew",
    "node",
    "npm",
    "rustc",
    "cargo",
    "git",
    "gh",
    "gh auth status",
  ]) {
    assert.match(script, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(script, /arm64/);
  assert.match(script, /MACOS_MAJOR.*-lt 14/);
  assert.match(script, /NODE_MAJOR.*-lt 24/);
});

test("macOS setup installs the required development packages and opens the official Codex download", async () => {
  const script = await readFile(new URL("../setup-macos-dev.sh", import.meta.url), "utf8");
  assert.match(script, /xcode-select --install/);
  assert.match(script, /brew install node@24 rustup gh git/);
  assert.match(script, /brew link --overwrite node@24/);
  assert.match(script, /rustup default stable/);
  assert.match(script, /https:\/\/chatgpt\.com\/download\//);
  assert.match(script, /check-macos-dev\.sh/);
});

test("skill-center test command includes installer tests", async () => {
  const packageJson = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  assert.match(packageJson.scripts["test:skill-center"], /scripts\/tests\/\*\.test\.mjs/);
});

for (const fault of ["none","promote","marketplace"]) {
  test("busy working directory upgrade: " + fault, async () => {
    const { installSkillCenter } = await loadInstaller();
    const { projectRoot, home } = await createFixture();
    const options = { projectRoot, home, nodePath: process.execPath, skipRegister: true };
    const { pluginTarget, marketplacePath } = await installSkillCenter(options);
    await writeFile(path.join(pluginTarget, "keep.txt"), "original");
    await writeFile(path.join(projectRoot, "mcp-server", "server.mjs"), "export const version = 4;");
    if (fault === "marketplace") await writeFile(marketplacePath, "{");
    const move = async (from, to) => {
      if (from === pluginTarget) throw Object.assign(Error("busy"), {code:"EBUSY"});
      if (fault === "promote" && from.includes(".staging-") && path.basename(from) === "skills")
        throw Error("cannot promote");
      return rename(from, to);
    };
    const upgrade = installSkillCenter({ ...options, move });
    if (fault === "none") await upgrade;
    else await assert.rejects(upgrade);
    const server = await readFile(path.join(pluginTarget,"mcp-server","server.mjs"), "utf8");
    assert.equal(server, fault === "none" ? "export const version = 4;" : "export {};\n");
    assert.equal(await readFile(path.join(pluginTarget,"keep.txt"), "utf8"), "original");
    assert.deepEqual(await readdir(path.dirname(pluginTarget)), [path.basename(pluginTarget)]);
  });
}
