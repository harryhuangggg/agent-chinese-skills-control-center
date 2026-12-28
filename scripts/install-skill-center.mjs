#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_NAME = "codex-chinese-skill-center";

async function pathExists(value) {
  try {
    await stat(value);
    return true;
  } catch {
    return false;
  }
}

export function assertCompatibleNodeVersion(version, nodePath = "node") {
  const match = /^v?(\d+)(?:\.|$)/.exec(String(version).trim());
  if (!match || Number(match[1]) < 24) {
    throw new Error(`Node.js 24 or newer is required: ${nodePath} reported ${version || "no version"}`);
  }
}

async function resolveCompatibleNode(nodePath) {
  const absolute = path.resolve(nodePath);
  const info = await stat(absolute).catch(() => null);
  if (!info?.isFile()) throw new Error(`Node executable was not found: ${absolute}`);
  const result = spawnSync(absolute, ["--version"], { encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`Could not run Node executable: ${absolute}`);
  }
  assertCompatibleNodeVersion(result.stdout, absolute);
  return absolute;
}

async function validateServer(nodePath, serverPath) {
  const result = spawnSync(nodePath, ["--check", serverPath], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`MCP server syntax validation failed: ${result.stderr || result.error?.message || "unknown error"}`);
  }
}

// Windows can lock the current working directory of an active MCP process.
// Leave the root in place and publish the manifest last. Other files are untouched.
async function replaceBusyPayload(pluginTarget, staging, backup, move) {
  const info = await lstat(pluginTarget);
  if (info.isSymbolicLink() || !info.isDirectory()) throw Error("Invalid plugin directory");
  await mkdir(backup);
  const undo = [];
  const cleanup = async () => {
    await rm(staging, { recursive: true, force: true });
    await rm(backup, { recursive: true, force: true });
  };
  async function rollback() {
    const failures = [];
    for (const [from, to] of undo.reverse()) {
      try { await move(from, to); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      throw new AggregateError(failures, "Incomplete recovery. Preserve " + backup + " and " + staging);
    }
    await cleanup();
  }
  async function swap(from, to) {
    await move(from, to);
    undo.push([to, from]);
  }
  try {
    for (const name of ["mcp-server", "skills", ".mcp.json", ".codex-plugin"]) {
      const target = path.join(pluginTarget, name);
      if (await pathExists(target)) await swap(target, path.join(backup, name));
      await swap(path.join(staging, name), target);
    }
  } catch (error) {
    await rollback();
    throw error;
  }
  return { commit: cleanup, rollback };
}

async function replacePluginPayload({ projectRoot, pluginTarget, nodePath, move }) {
  const pluginsRoot = path.dirname(pluginTarget);
  const token = randomUUID().replaceAll("-", "");
  const staging = path.join(pluginsRoot, `.${PLUGIN_NAME}.staging-${token}`);
  const backup = path.join(pluginsRoot, `.${PLUGIN_NAME}.backup-${token}`);
  await mkdir(pluginsRoot, { recursive: true });
  await mkdir(staging);
  let movedExisting = false;
  try {
    for (const directory of [".codex-plugin", "mcp-server", "skills"]) {
      const source = path.join(projectRoot, directory);
      if (!(await pathExists(source))) throw new Error(`Required plugin directory is missing: ${source}`);
      await cp(source, path.join(staging, directory), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
    }

    const manifest = JSON.parse(
      await readFile(path.join(staging, ".codex-plugin", "plugin.json"), "utf8"),
    );
    if (manifest.name !== PLUGIN_NAME) {
      throw new Error("Plugin manifest name does not match the install directory");
    }

    const installedServer = path.resolve(pluginTarget, "mcp-server", "server.mjs");
    const mcpConfig = {
      mcpServers: {
        [PLUGIN_NAME]: {
          cwd: path.resolve(pluginTarget),
          command: nodePath,
          args: [installedServer],
        },
      },
    };
    await writeFile(path.join(staging, ".mcp.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8");

    if (await pathExists(pluginTarget)) {
      try {
        await move(pluginTarget, backup);
      } catch (error) {
        if (error.code !== "EBUSY") throw error;
        // The fallback owns both directories from here, including recovery on failure.
        return replaceBusyPayload(pluginTarget, staging, backup, move);
      }
      movedExisting = true;
    }
    await rename(staging, pluginTarget);
    let completed = false;
    return {
      async commit() {
        if (completed) return;
        if (movedExisting) await rm(backup, { recursive: true, force: true });
        completed = true;
      },
      async rollback() {
        if (completed) return;
        await rm(pluginTarget, { recursive: true, force: true });
        if (movedExisting && (await pathExists(backup))) {
          await rename(backup, pluginTarget);
        }
        await rm(staging, { recursive: true, force: true });
        await rm(backup, { recursive: true, force: true });
        completed = true;
      },
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (movedExisting && !(await pathExists(pluginTarget)) && (await pathExists(backup))) {
      await rename(backup, pluginTarget);
    }
    throw error;
  }
}

async function writeJsonAtomic(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${randomUUID().replaceAll("-", "")}`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function updateMarketplace(marketplacePath) {
  let marketplace;
  try {
    marketplace = JSON.parse(await readFile(marketplacePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    marketplace = {
      name: "personal",
      interface: { displayName: "Personal" },
      plugins: [],
    };
  }
  if (!marketplace || typeof marketplace !== "object" || Array.isArray(marketplace)) {
    throw new Error("The personal Marketplace must be a JSON object");
  }
  if (!marketplace.name) throw new Error("The existing personal Marketplace is missing its name field");
  if (!marketplace.interface) marketplace.interface = { displayName: "Personal" };
  const plugins = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
  const entry = {
    name: PLUGIN_NAME,
    source: { source: "local", path: `./plugins/${PLUGIN_NAME}` },
    policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
    category: "Developer Tools",
  };
  marketplace.plugins = [...plugins.filter((item) => item?.name !== PLUGIN_NAME), entry];
  await writeJsonAtomic(marketplacePath, marketplace);
  return marketplace.name;
}

function registerPlugin(marketplaceName) {
  if (!/^[a-zA-Z0-9_.-]+$/.test(marketplaceName)) throw Error("Invalid marketplace name");
  const command = process.platform === "win32" ? "codex.cmd" : "codex";
  const result = spawnSync(command, ["plugin", "add", `${PLUGIN_NAME}@${marketplaceName}`], {
    encoding: "utf8",
    shell: process.platform === "win32",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    console.warn(
      `Automatic Codex registration was unavailable. Enable ${PLUGIN_NAME} from the plugin UI after restart.`,
    );
    return false;
  }
  return true;
}

export async function installSkillCenter({
  projectRoot,
  home,
  nodePath,
  skipRegister = false,
  move = rename,
}) {
  const sourceRoot = path.resolve(projectRoot);
  const targetHome = path.resolve(home);
  const resolvedNode = await resolveCompatibleNode(nodePath);
  const sourceServer = path.join(sourceRoot, "mcp-server", "server.mjs");
  await validateServer(resolvedNode, sourceServer);

  const pluginTarget = path.join(targetHome, "plugins", PLUGIN_NAME);
  const marketplacePath = path.join(targetHome, ".agents", "plugins", "marketplace.json");
  const pluginTransaction = await replacePluginPayload({
    move,
    projectRoot: sourceRoot,
    pluginTarget,
    nodePath: resolvedNode,
  });
  let marketplaceName;
  try {
    marketplaceName = await updateMarketplace(marketplacePath);
  } catch (error) {
    await pluginTransaction.rollback();
    throw error;
  }
  await pluginTransaction.commit();
  const registered = skipRegister ? false : registerPlugin(marketplaceName);
  return { pluginTarget, marketplacePath, nodePath: resolvedNode, registered };
}

function parseArguments(argv) {
  const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
  const options = {
    projectRoot: path.resolve(scriptDirectory, ".."),
    home: process.env.HOME || process.env.USERPROFILE || os.homedir(),
    nodePath: process.env.CODEX_SKILL_CENTER_NODE || process.execPath,
    skipRegister: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--skip-register") {
      options.skipRegister = true;
      continue;
    }
    if (["--project-root", "--home", "--node"].includes(argument)) {
      const value = argv[index + 1];
      if (!value) throw new Error(`${argument} requires a value`);
      index += 1;
      if (argument === "--project-root") options.projectRoot = value;
      if (argument === "--home") options.home = value;
      if (argument === "--node") options.nodePath = value;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

async function main() {
  assertCompatibleNodeVersion(process.version, process.execPath);
  const result = await installSkillCenter(parseArguments(process.argv.slice(2)));
  console.log(`Codex Chinese Skill Center installed at ${result.pluginTarget}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
