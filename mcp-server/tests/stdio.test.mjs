import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

test("plugin MCP config launches Node from the plugin root", async () => {
  const config = JSON.parse(await readFile(path.resolve(".mcp.json"), "utf8"));
  const server = config.mcpServers["codex-chinese-skill-center"];

  assert.equal(server.cwd, ".");
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["./mcp-server/server.mjs"]);
});

test("STDIO server completes initialize and tools/list JSON-RPC round trips", async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "skill-center-stdio-"));
  const server = spawn(process.execPath, [path.resolve("mcp-server/server.mjs")], {
    cwd: path.resolve("."),
    env: { ...process.env, USERPROFILE: profile, HOME: profile },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let buffer = "";
  server.stdout.setEncoding("utf8");
  server.stdout.on("data", (chunk) => {
    buffer += chunk;
    while (buffer.includes("\n")) {
      const index = buffer.indexOf("\n");
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) lines.push(JSON.parse(line));
    }
  });
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);

  const deadline = Date.now() + 5_000;
  while (lines.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  server.kill();
  await once(server, "exit");

  assert.equal(lines[0].result.serverInfo.name, "codex-chinese-skill-center");
  assert.equal(lines[1].result.tools.length, 7);
});
