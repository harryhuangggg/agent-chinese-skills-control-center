#!/usr/bin/env node
import { createInterface } from "node:readline";
import path from "node:path";

import { SkillCenterStore } from "./core.mjs";
import { createSkillCenterRuntime } from "./runtime.mjs";

function defaultRoots() {
  const home = process.env.USERPROFILE || process.env.HOME;
  const roots = [];
  if (home) {
    roots.push({ path: path.join(home, ".codex", "skills"), scope: "global" });
    roots.push({ path: path.join(home, ".agents", "skills"), scope: "global" });
    roots.push({ path: path.join(home, ".codex", "plugins", "cache"), scope: "plugin" });
  }
  const extra = process.env.CODEX_SKILL_CENTER_ROOTS;
  if (extra) {
    for (const root of extra.split(path.delimiter).filter(Boolean)) roots.push({ path: root, scope: "global" });
  }
  return roots;
}

const store = new SkillCenterStore();
const runtime = createSkillCenterRuntime({ store, roots: defaultRoots() });
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

input.on("line", async (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (!Object.hasOwn(request, "id")) return;
  try {
    const result = await runtime.handleRequest(request);
    send({ jsonrpc: "2.0", id: request.id, result });
  } catch (error) {
    send({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    });
  }
});

function shutdown() {
  store.close();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
