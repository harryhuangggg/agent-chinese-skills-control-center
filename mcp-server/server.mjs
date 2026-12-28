#!/usr/bin/env node
import { createInterface } from "node:readline";
import { createClientRuntime } from "./start.mjs";

const client = process.argv.find(arg => arg.startsWith("--client="))?.slice(9) || "codex";
const { store, runtime } = createClientRuntime(client);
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
