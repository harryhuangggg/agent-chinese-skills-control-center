import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, mkdir, readFile, writeFile, rename, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillCenterStore, installSkills } from "../core.mjs";
import { createSkillCenterRuntime } from "../runtime.mjs";

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "catalog-"));
  const project = join(base, "project");
  await mkdir(project);
  const store = new SkillCenterStore(join(base, "data.db"));
  t.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  const roots = [];
  const runtime = createSkillCenterRuntime({ roots, store });
  const call = async (name = "list_skills", args = {}) =>
    (await runtime.callTool(name, { project_path: project, ...args })).structuredContent;
  async function add(body, repo, name = "demo") {
    const root = join(base, String(roots.length));
    roots.push(root);
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "---\nname: demo\ndescription: sample\n---\n" + body);
    if (repo) await writeFile(join(root, ".skill-source.json"), JSON.stringify({ repo_url: repo }));
    return dir;
  }
  const dest = join(project, ".agents", "skills", "demo", "SKILL.md");
  return { add, call, roots, store, project, dest };
}

test("same folder name in two roots is selectable independently and survives reorder", async t => {
  const { add, call, roots, dest } = await fixture(t);
  const a = await realpath(await add("A"));
  await add("B");
  const { skills, health } = await call("open_skill_center");
  assert.equal(new Set(skills.map(s => s.id)).size, 2);
  assert.ok(health.some(h => h.kind === "conflict"));
  roots.reverse();
  const id = skills.find(s => s.source_path === a).id;
  await call("install_skills", { skill_ids: [id] });
  assert.match(await readFile(dest, "utf8"), /A$/);
  const after = await call();
  assert.equal(after.skills.filter(s => s.installed_in_project).length, 1);
  await assert.rejects(call("install_skills", { skill_ids: skills.map(s => s.id), conflict_policy: "replace" }), /conflict/i);
});

test("lost source retains project copy and project edits, returning source is reconciled", async t => {
  const { add, call, roots, dest } = await fixture(t);
  await add("A", "https://github.com/example/demo");
  const [s] = (await call("open_skill_center")).skills;
  await call("install_skills", { skill_ids: [s.id] });
  const root = roots.pop();
  await writeFile(dest, "---\nname: demo\ndescription: changed\n---");
  const report = await call();
  assert.equal(report.skills[0].id, s.id);
  assert.ok(report.skills[0].source_missing);
  assert.ok(report.health.some(h => h.kind === "modified"));
  roots.push(root);
  assert.equal((await call()).skills.length, 1);
  await call("install_skills", { skill_ids: [s.id], conflict_policy: "replace" });
  assert.match(await readFile(dest, "utf8"), /A$/);
});

test("replacement restores original even when promotion fails, preserves backup on failed recovery", async t => {
  const { add, call, dest, project } = await fixture(t);
  await add("new");
  const { skills } = await call("open_skill_center");
  await call("install_skills", { skill_ids: [skills[0].id] });
  await writeFile(dest, "old");
  for (const failRestore of [false, true]) {
    const move = async (from, to) => {
      if (from.includes(join("new", "demo")) || (failRestore && from.includes(join("backup", "demo"))))
        throw Error("injected");
      await rename(from, to);
    };
    await assert.rejects(installSkills({ projectPath: project, skills, skillIds: [skills[0].id],
      conflictPolicy: "replace", move }), failRestore ? /staging/ : /injected/);
    if (!failRestore) assert.equal(await readFile(dest, "utf8"), "old");
  }
  const staging = join(project, ".skill-center", ".staging");
  const [batch] = await readdir(staging);
  assert.equal(await readFile(join(staging, batch, "backup", "demo", "SKILL.md"), "utf8"), "old");
});

test("unique legacy localization and collection resolve without rewriting ambiguous records", async t => {
  const { add, call, store } = await fixture(t);
  await add("A");
  const legacy = "source-unconfirmed::demo";
  store.saveLocalizations([{ skill_id: legacy, zh_name: "原名称", zh_summary: "摘要", status: "edited" }]);
  store.saveCollection({ name: "旧集合", skill_ids: [legacy] });
  const { skills, collections } = await call();
  assert.equal(skills[0].zh_name, "原名称");
  assert.deepEqual(collections[0].skill_ids, [skills[0].id]);
  await add("B");
  assert.ok((await call()).skills.every(s => !s.zh_name));
});

test("fingerprint suggests a source and identical copies can be folded and restored", async t => {
  const { add, call } = await fixture(t);
  const repo = "https://github.com/example/demo";
  await add("A", repo);
  await add("A");
  const { skills, health } = await call("open_skill_center");
  const copy = skills.find(s => !s.source.repo_url);
  assert.ok(health.some(h => h.kind === "duplicate"));
  assert.equal(copy.candidates[0].url, repo);
  const update = (action) => call("review_skill", { skill_id: copy.id, action, repo_url: repo });
  await update("confirm_source");
  await update("fold");
  const folded = (await call()).skills.find(s => s.id === copy.id);
  assert.equal(folded.source.repo_url, repo);
  assert.equal(folded.folded, true);
  await update("restore");
  assert.equal((await call()).skills.find(s => s.id === copy.id).folded, false);
});

test("health distinguishes local updates, missing directories, invalid metadata and missing commands", async t => {
  const { add, call, dest } = await fixture(t);
  const dir = await add("source");
  const [s] = (await call("open_skill_center")).skills;
  await call("install_skills", { skill_ids: [s.id] });
  await writeFile(join(dir,"SKILL.md"), "---\nname: demo\nrequired-tools: definitely-absent-975675\n---\nhttps://github.com/example/tool");
  const result = await call();
  for (const kind of ["update", "dependency", "broken", "unknown"])
    assert.ok(result.health.some(h => h.kind === kind), kind);
  assert.equal(result.skills[0].candidates[0].url, "https://github.com/example/tool");
  await rm(join(dest,".."), { recursive:true });
  assert.ok((await call()).health.some(h => h.detail.includes("目录缺失")));
});

test("content changes automatically unfold a copy, unrelated source URLs are rejected", async t => {
  const { add, call } = await fixture(t);
  await add("same");
  const folder = await add("same");
  const skills = (await call("open_skill_center")).skills;
  const id = skills.find(s => s.source_path === folder || s.source_path.endsWith(join("1","demo"))).id;
  await assert.rejects(call("review_skill", {skill_id:id,action:"confirm_source",repo_url:"https://github.com/example/other"}));
  await call("review_skill", {skill_id:id,action:"fold"});
  await writeFile(join(folder,"extra.txt"),"changed");
  assert.equal((await call()).skills.find(s => s.id === id).folded,false);
});

test("lock promotion failure rolls back entire installation including previous lock", async t => {
  const { add, call, project, dest } = await fixture(t);
  await add("original");
  const { skills } = await call("open_skill_center");
  await call("install_skills", { skill_ids: [skills[0].id] });
  const lock = join(project,".skill-center","skills.lock.json");
  const before = await readFile(lock,"utf8");
  await writeFile(dest,"manual edits");
  const move = async (from,to) => {
    if (from.endsWith(".tmp")) throw Error("cannot promote lock");
    await rename(from,to);
  };
  await assert.rejects(installSkills({projectPath:project, skills, skillIds:[skills[0].id], conflictPolicy:"replace", move}), /cannot promote/);
  assert.equal(await readFile(dest,"utf8"),"manual edits");
  assert.equal(await readFile(lock,"utf8"),before);
});

test("two revisions of one repository remain independent, with version and similarity hints", async t => {
  const { add, roots, call, dest } = await fixture(t);
  const repo = "https://github.com/example/demo";
  for (const commit of ["first", "second"]) {
    await add(commit, repo);
    await writeFile(join(roots.at(-1), ".skill-source.json"),JSON.stringify({repo_url:repo,commit}));
  }
  const initial = await call("open_skill_center");
  assert.equal(new Set(initial.skills.map(s=>s.id)).size,2);
  assert.ok(initial.health.some(h=>h.kind==="update"));
  const choice = initial.skills.find(s=>s.source.commit==="first");
  await call("install_skills",{skill_ids:[choice.id]});
  assert.match(await readFile(dest,"utf8"),/first$/);
  roots.pop();
  const remaining = await call();
  assert.equal(remaining.skills.length,1);
  assert.equal(remaining.skills[0].installed_in_project,true);
  const other = await add("other",null,"different");
  const shared = "Create beautiful interactive charts showing sales across regions";
  await writeFile(join(other,"SKILL.md"),"---\nname: charts\ndescription: "+shared+" monthly\n---");
  await writeFile(join(roots[0],"demo","SKILL.md"),"---\nname: demo\ndescription: "+shared+"\n---");
  assert.ok((await call()).health.some(h=>h.kind==="similar"));
});

test("pre-upgrade lock, collection and edited translation still resolve to the same installed skill", async t => {
  const { add, store, call, project } = await fixture(t);
  await add("A");
  const legacy = "source-unconfirmed::demo";
  store.saveLocalizations([{skill_id:legacy,zh_name:"旧译",zh_summary:"人工翻译",status:"edited"}]);
  store.saveCollection({ name:"旧版",skill_ids:[legacy] });
  const [skill] = (await call("open_skill_center")).skills;
  await call("install_skills",{skill_ids:[skill.id]});
  const file = join(project,".skill-center","skills.lock.json");
  const lock = JSON.parse(await readFile(file,"utf8"));
  lock.skills[0].id = legacy;
  await writeFile(file,JSON.stringify(lock));
  const after = await call();
  assert.equal(after.skills.length,1);
  assert.equal(after.skills[0].zh_name,"旧译");
  assert.equal(after.skills[0].installed_in_project,true);
  assert.deepEqual(after.collections[0].skill_ids,[skill.id]);
  assert.equal((await call("get_update_status")).statuses[0].source_changed,false);
});

test("0.2 desktop drafts resolve legacy IDs on initial open and background sync, sent drafts stay closed", async t => {
  const { add, store, project, call } = await fixture(t);
  await add("legacy draft");
  const legacy = "source-unconfirmed::demo";
  const draft = {
    id:"old-draft",project_path:await realpath(project),ordered_items:[{kind:"skill",id:legacy}],
    ordered_skill_ids:[legacy],invoke_names:["demo"],task_text:"draft task",message:"$demo",
    created_at:new Date().toISOString(),
  };
  store.saveInvocationDraft(draft);
  const opened = await call("open_skill_center");
  const id = opened.skills[0].id;
  assert.notEqual(id,legacy);
  for (const result of [opened, await call("get_invocation_draft")]) {
    assert.deepEqual(result.pending_invocation.ordered_skill_ids,[id]);
    assert.equal(result.pending_invocation.ordered_items[0].id,id);
  }
  await call("ack_invocation_draft",{draft_id:draft.id});
  await call("mark_invocation_sent",{draft_id:draft.id});
  assert.equal((await call("get_invocation_draft")).pending_invocation,null);
});
