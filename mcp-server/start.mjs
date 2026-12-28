import path from "node:path";
import { defaultDatabasePath, SkillCenterStore } from "./core.mjs";
import { createSkillCenterRuntime } from "./runtime.mjs";
import { defaultRoots, clientConfig } from "./client.mjs";

export function createClientRuntime(client) {
  clientConfig(client);
  const db = defaultDatabasePath();
  const store = new SkillCenterStore(client === "codex" ? db : path.join(path.dirname(db),"claude-skill-center.db"));
  const runtime = createSkillCenterRuntime({ store, roots:defaultRoots(client), client });
  return {store, runtime};
}
