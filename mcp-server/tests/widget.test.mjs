import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function loadLocalizationSenderFactory() {
  const html = await readFile(new URL("../ui.html", import.meta.url), "utf8");
  const source = /\/\* localization-sender:start \*\/([\s\S]*?)\/\* localization-sender:end \*\//.exec(html)?.[1];
  assert.ok(source, "widget must embed the testable localization sender state machine");
  return Function(`${source}; return createLocalizationSender;`)();
}

async function loadLocalizationRunnerFactory() {
  const html = await readFile(new URL("../ui.html", import.meta.url), "utf8");
  const source = /\/\* localization-runner:start \*\/([\s\S]*?)\/\* localization-runner:end \*\//.exec(html)?.[1];
  assert.ok(source, "widget must embed the testable localization job runner");
  const factory = Function(
    `${source}; return typeof createLocalizationRunner === "function" ? createLocalizationRunner : null;`,
  )();
  assert.equal(typeof factory, "function", "widget must expose createLocalizationRunner");
  return factory;
}

async function loadInvocationSyncFactory() {
  const html = await readFile(new URL("../ui.html", import.meta.url), "utf8");
  const source = /\/\* invocation-sync:start \*\/([\s\S]*?)\/\* invocation-sync:end \*\//.exec(html)?.[1];
  assert.ok(source, "widget must embed the testable invocation sync state machine");
  return Function(`${source}; return createInvocationSync;`)();
}

async function loadInitialInvocationSelector() {
  const html = await readFile(new URL("../ui.html", import.meta.url), "utf8");
  const source = /\/\* invocation-sync:start \*\/([\s\S]*?)\/\* invocation-sync:end \*\//.exec(html)?.[1];
  assert.ok(source, "widget must embed invocation synchronization helpers");
  return Function(`${source}; return selectInitialInvocationState;`)();
}

test("widget localization sender waits for a verified save and prevents duplicate sends", async () => {
  const createLocalizationSender = await loadLocalizationSenderFactory();
  const states = [];
  const resolvers = [];
  let calls = 0;
  const sender = createLocalizationSender({
    getRequest: () => ({ request_id: "request-1", count: 1, prompt: "localize", total: 1 }),
    send: () => {
      calls += 1;
      return new Promise((resolve) => resolvers.push(resolve));
    },
    verify: async () => ({ status: "completed", saved: 1 }),
    onStateChange: (state) => states.push(state),
  });

  const first = sender.send();
  const duplicate = await sender.send();
  assert.deepEqual(duplicate, { sent: false, reason: "sending" });
  assert.equal(calls, 1);
  resolvers.shift()();
  assert.deepEqual(await first, { sent: true, request_id: "request-1" });
  assert.equal(sender.status, "waiting");

  assert.deepEqual(await sender.check(), { completed: true, saved: 1 });
  assert.equal(sender.status, "complete");

  const resend = sender.send();
  assert.equal(calls, 2);
  resolvers.shift()();
  assert.deepEqual(await resend, { sent: true, request_id: "request-1" });
  assert.deepEqual(states, ["sending", "waiting", "complete", "sending", "waiting"]);
});

test("widget localization sender enters retry after failure and resets on hydration", async () => {
  const createLocalizationSender = await loadLocalizationSenderFactory();
  const states = [];
  let calls = 0;
  const sender = createLocalizationSender({
    getRequest: () => ({ request_id: "request-2", count: 1, prompt: "localize", total: 1 }),
    send: async () => {
      calls += 1;
      if (calls === 1) throw new Error("send failed");
    },
    verify: async () => ({ status: "pending" }),
    onStateChange: (state) => states.push(state),
  });

  await assert.rejects(sender.send(), /send failed/);
  assert.equal(sender.status, "retry");
  assert.deepEqual(await sender.send(), { sent: true, request_id: "request-2" });
  assert.equal(sender.status, "waiting");
  sender.reset();
  assert.equal(sender.status, "idle");
  assert.deepEqual(states, ["sending", "retry", "sending", "waiting", "idle"]);
});

test("widget localization sender reports an expired save authorization as retryable", async () => {
  const createLocalizationSender = await loadLocalizationSenderFactory();
  const states = [];
  const sender = createLocalizationSender({
    getRequest: () => ({ request_id: "expired", count: 1, prompt: "localize" }),
    send: async () => {},
    verify: async () => ({ status: "expired" }),
    onStateChange: (state) => states.push(state),
  });

  await sender.send();
  assert.deepEqual(await sender.check(), { completed: false, reason: "expired" });
  assert.equal(sender.status, "retry");
  assert.deepEqual(states, ["sending", "waiting", "retry"]);
});

test("widget localization runner visualizes progress, sends each batch once, and announces completion", async () => {
  const createLocalizationRunner = await loadLocalizationRunnerFactory();
  const prompts = [];
  const progress = [];
  const notices = [];
  let job = {
    id: "job-one",
    status: "running",
    total: 6,
    completed: 0,
    failed: 0,
    percent: 0,
    current_batch: { request_id: "request-one", prompt: "translate first five" },
  };
  const runner = createLocalizationRunner({
    startJob: async () => job,
    fetchJob: async () => job,
    sendPrompt: async (prompt) => prompts.push(prompt),
    onProgress: (value) => progress.push(value),
    onNotice: (message) => notices.push(message),
  });

  assert.equal((await runner.start()).id, "job-one");
  await runner.tick();
  await runner.tick();
  assert.deepEqual(prompts, ["translate first five"]);

  job = {
    ...job,
    completed: 5,
    percent: 83,
    current_batch: { request_id: "request-two", prompt: "translate final one" },
  };
  await runner.tick();
  await runner.tick();
  assert.deepEqual(prompts, ["translate first five", "translate final one"]);

  job = { ...job, status: "completed", completed: 6, percent: 100, current_batch: null };
  assert.deepEqual(await runner.tick(), { completed: true, job });
  assert.equal(progress.at(-1).percent, 100);
  assert.deepEqual(notices, ["6 个技能的中文优化已全部完成"]);
});

test("widget invocation sync applies a newer external draft once", async () => {
  const createInvocationSync = await loadInvocationSyncFactory();
  const applied = [];
  const acknowledged = [];
  const draft = { id: "desktop-draft", task_text: "重做首页" };
  const requestedAfterIds = [];
  const sync = createInvocationSync({
    fetchLatest: async (afterId) => {
      requestedAfterIds.push(afterId);
      return { pending_invocation: afterId === draft.id ? null : draft };
    },
    applyDraft: (value) => applied.push(value),
    acknowledgeDraft: async (value) => acknowledged.push(value.id),
    onError: (error) => assert.fail(error),
  });

  assert.deepEqual(await sync.check(), { updated: true, draft });
  assert.deepEqual(await sync.check(), { updated: false, reason: "unchanged" });
  assert.deepEqual(requestedAfterIds, [null, draft.id]);
  assert.deepEqual(applied, [draft]);
  assert.deepEqual(acknowledged, [draft.id]);
  assert.equal(sync.lastDraftId, draft.id);
});

test("widget invocation sync retries after a transient fetch failure", async () => {
  const createInvocationSync = await loadInvocationSyncFactory();
  const errors = [];
  let calls = 0;
  const draft = { id: "retry-draft", task_text: "检查改动" };
  const sync = createInvocationSync({
    fetchLatest: async () => {
      calls += 1;
      if (calls === 1) throw new Error("temporarily unavailable");
      return { pending_invocation: draft };
    },
    applyDraft: () => {},
    onError: (error) => errors.push(error.message),
  });

  assert.deepEqual(await sync.check(), { updated: false, reason: "error" });
  assert.deepEqual(await sync.check(), { updated: true, draft });
  assert.deepEqual(errors, ["temporarily unavailable"]);
});

test("widget prefers a pending desktop draft over stale persisted widget state", async () => {
  const selectInitialInvocationState = await loadInitialInvocationSelector();
  const pendingDraft = {
    id: "new-desktop-draft",
    ordered_items: [{ kind: "skill", id: "new-skill" }],
    task_text: "桌面端的新任务",
  };
  const widgetState = {
    ordered_items: [{ kind: "skill", id: "old-skill" }],
    task: "面板旧任务",
  };

  assert.deepEqual(selectInitialInvocationState(pendingDraft, widgetState), {
    ordered_items: pendingDraft.ordered_items,
    task: pendingDraft.task_text,
  });
});

async function searchFixture() {
  const html = await readFile(new URL("../ui.html", import.meta.url), "utf8");
  const source = html.split("/* catalog-search:start */")[1].split("/* catalog-search:end */")[0];
  const { searchIndex, findMatches } = Function(source + "; return { searchIndex, findMatches };")();
  const index = searchIndex([
    { id:"a", invoke_name:"slides", zh_name:"课件", zh_summary:"教学演示", source:{repo_url:"https://github.com/org/slides"}, translation_status:"edited" },
    { id:"b", invoke_name:"ppt", use_cases:["课堂教学"], installed_in_project:true, translation_status:"generated" },
    { id:"c", invoke_name:"paper", original_description:"Read papers", translation_status:"missing" },
    { id:"d", invoke_name:"ppt", folded:true },
  ], [{name:"学习资料",skill_ids:["a","c"]}]);
  return (q, filter) => findMatches(index,q,filter).map(s=>s.id);
}

test("search ranks exact matches, combines Chinese terms and aliases and supports invocation prefixes", async () => {
  const find = await searchFixture();
  assert.deepEqual(find("ＰＰＴ  教学"),["b","a"]);
  assert.deepEqual(find("  $SLI  "),["a"]);
  assert.deepEqual(find("org/slides 课件"),["a"]);
  assert.deepEqual(find("学习资料 papers"),["c"]);
  assert.deepEqual(find("课件 papers"),[]);
});

test("search filters never surface folded copies or reorder the source index", async () => {
  const find = await searchFixture();
  assert.deepEqual(find("幻灯片","installed"),["b"]);
  assert.deepEqual(find("PPT","available"),["a"]);
  assert.deepEqual(find("","unknown"),["b","c"]);
  assert.deepEqual(find("","translation"),["c"]);
  assert.deepEqual(find(""),["a","b","c"]);
});
