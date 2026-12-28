import { readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

export function clientConfig(client = "codex") {
  if (client === "claude") return { client, label: "Claude Code", directory: ".claude", lock: "claude-skills.lock.json", prefix: "/" };
  if (client === "codex") return { client, label: "Codex", directory: ".agents", lock: "skills.lock.json", prefix: "$" };
  throw Error("Unknown client: " + client);
}

export function defaultRoots(client, env = process.env) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const codex = env.CODEX_HOME || path.join(home, ".codex");
  const claude = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const roots = clientConfig(client).client === "claude"
    ? [{path:path.join(claude,"skills"),scope:"global"}]
    : [
        {path:path.join(codex,"skills"),scope:"global"},
        {path:path.join(home,".agents","skills"),scope:"global"},
        {path:path.join(codex,"plugins","cache"),scope:"plugin"},
      ];
  if (client === "claude") {
    // Only load the active user-level installation, not all cached versions.
    const json = file => {
      try { return JSON.parse(readFileSync(path.join(claude,file),"utf8")); }
      catch { return {}; }
    };
    const enabled = json("settings.json").enabledPlugins || {};
    const installed = json("plugins/installed_plugins.json").plugins || {};
    for (const [id, entries] of Object.entries(installed)) {
      const namespace = id.split("@")[0];
      if (!enabled[id] || !Array.isArray(entries) || !/^[a-zA-Z0-9_-]+$/.test(namespace)) continue;
      const entry = entries.find(v=>v.scope==="user" && typeof v.installPath==="string");
      if (entry && path.isAbsolute(entry.installPath))
        roots.push({path:path.join(entry.installPath,"skills"),scope:"plugin",namespace});
    }
  }
  for (const dir of (env.CODEX_SKILL_CENTER_ROOTS || "").split(path.delimiter).filter(Boolean)) {
    roots.push({path:dir,scope:client==="claude"?"catalog":"global"});
  }
  return roots;
}
