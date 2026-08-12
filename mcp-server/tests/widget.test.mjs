import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function loadLocalizationSenderFactory() {
  const html = await readFile(new URL("../ui.html", import.meta.url), "utf8");
  const source = /\/\* localization-sender:start \*\/([\s\S]*?)\/\* localization-sender:end \*\//.exec(html)?.[1];
  assert.ok(source, "widget must embed the testable localization sender state machine");
  return Function(`${source}; return createLocalizationSender;`)();
}

test("widget localization sender prevents duplicate sends and allows deliberate resend", async () => {
  const createLocalizationSender = await loadLocalizationSenderFactory();
  const states = [];
  const resolvers = [];
  let calls = 0;
  const sender = createLocalizationSender({
    getRequest: () => ({ count: 1, prompt: "localize", total: 1 }),
    send: () => {
      calls += 1;
      return new Promise((resolve) => resolvers.push(resolve));
    },
    onStateChange: (state) => states.push(state),
  });

  const first = sender.send();
  const duplicate = await sender.send();
  assert.deepEqual(duplicate, { sent: false, reason: "sending" });
  assert.equal(calls, 1);
  resolvers.shift()();
  assert.deepEqual(await first, { sent: true });
  assert.equal(sender.status, "sent");

  const resend = sender.send();
  assert.equal(calls, 2);
  resolvers.shift()();
  assert.deepEqual(await resend, { sent: true });
  assert.deepEqual(states, ["sending", "sent", "sending", "sent"]);
});

test("widget localization sender enters retry after failure and resets on hydration", async () => {
  const createLocalizationSender = await loadLocalizationSenderFactory();
  const states = [];
  let calls = 0;
  const sender = createLocalizationSender({
    getRequest: () => ({ count: 1, prompt: "localize", total: 1 }),
    send: async () => {
      calls += 1;
      if (calls === 1) throw new Error("send failed");
    },
    onStateChange: (state) => states.push(state),
  });

  await assert.rejects(sender.send(), /send failed/);
  assert.equal(sender.status, "retry");
  assert.deepEqual(await sender.send(), { sent: true });
  assert.equal(sender.status, "sent");
  sender.reset();
  assert.equal(sender.status, "idle");
  assert.deepEqual(states, ["sending", "retry", "sending", "sent", "idle"]);
});
