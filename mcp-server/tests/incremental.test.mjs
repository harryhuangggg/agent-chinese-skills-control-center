import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, utimes, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillCenterStore, scanSkills, installSkills } from "../core.mjs";
import { createSkillCenterRuntime } from "../runtime.mjs";

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "incremental-"));
  const root = join(base, "library");
  const project = join(base, "project");
  await mkdir(project);
  const db = join(base, "library.db");
  const store = new SkillCenterStore(db);
  t.after(async () => { store.close(); await rm(base, { recursive:true, force:true }); });
  for (const name of ["one", "two"]) {
    await mkdir(join(root, name, "scripts"), { recursive:true });
    await writeFile(join(root, name, "SKILL.md"), "---\nname: "+name+"\ndescription: unique private instructions\n---\n");
    await writeFile(join(root, name, "scripts", "data"), "initial");
  }
  const scan = (options = {}) => scanSkills({ roots:[root], store, ...options });
  return { root, db, store, project, scan };
}

test("cache survives restart without storing paths or instructions and full scan bypasses it", async t => {
  const { store, db, scan, root } = await fixture(t);
  const cold = await scan();
  assert.equal(cold.scan_stats.rehashed, 2);
  const rows = store.db.prepare("SELECT * FROM skill_scan_cache").all();
  assert.equal(rows.length, 2);
  assert.ok(!JSON.stringify(rows).includes("private instructions") && !JSON.stringify(rows).includes(JSON.stringify(root).slice(1,-1)));
  const reopened = new SkillCenterStore(db);
  try {
    const warm = await scan({store:reopened});
    assert.equal(warm.scan_stats.reused, 2);
    assert.deepEqual(warm.skills, cold.skills);
    const forced = await scan({forceRefresh:true});
    assert.equal(forced.scan_stats.reused, 0);
    assert.deepEqual(forced.skills, warm.skills);
  } finally { reopened.close(); }
});

test("nested edits, renames, deletes and new folders invalidate only affected entries", async t => {
  const { root, scan } = await fixture(t);
  let previous = await scan();
  const file = join(root,"one","scripts","data");
  for (const change of [()=>writeFile(file,"new value"),()=>rename(file,file+"2"),()=>rm(file+"2")]) {
    await change();
    const next = await scan();
    assert.equal(next.scan_stats.reused, 1);
    assert.notEqual(next.skills[0].content_hash, previous.skills[0].content_hash);
    assert.equal(next.skills[1].content_hash, previous.skills[1].content_hash);
    previous = next;
  }
  await rename(join(root,"two"),join(root,"moved"));
  const moved = await scan();
  assert.equal(moved.scan_stats.reused, 1);
  assert.notEqual(moved.skills[1].id, previous.skills[1].id);
  await rm(join(root,"moved"),{recursive:true});
  assert.equal((await scan()).skills.length,1);
});

test("a warm scan refreshes descriptions, source metadata and Chinese edits", async t => {
  const { root, scan, store } = await fixture(t);
  const {skills} = await scan();
  const marker = join(root,"one","SKILL.md");
  const info = await stat(marker);
  await writeFile(marker,(await readFile(marker,"utf8")).replace("unique","edited"));
  await utimes(marker,info.atime,info.mtime);
  assert.match((await scan()).skills[0].original_description,/edited/);
  store.saveLocalizations([{skill_id:skills[0].id,zh_name:"中文名",zh_summary:"摘要",status:"edited"}]);
  const edited = await scan();
  assert.equal(edited.scan_stats.reused,2);
  assert.equal(edited.skills.find(s=>s.id===skills[0].id).zh_name,"中文名");
  await writeFile(join(root,".skill-source.json"),JSON.stringify({repo_url:"https://github.com/example/tools"}));
  assert.ok((await scan()).skills.every(s=>s.source.repo_url==="https://github.com/example/tools"));
});

test("MCP refresh repairs an invalid cache and install refuses content changed after scanning", async t => {
  const { root, store, project } = await fixture(t);
  const rt = createSkillCenterRuntime({store, roots:[root]});
  const list = async force_refresh => (await rt.callTool("list_skills",{project_path:project,force_refresh})).structuredContent;
  const cold = await list(false);
  assert.equal((await list(false)).scan_stats.reused,2);
  store.db.exec("UPDATE skill_scan_cache SET content_hash='invalid'");
  assert.deepEqual((await list(false)).skills,cold.skills);
  assert.equal((await list(true)).scan_stats.rehashed,2);
  await writeFile(join(root,"one","scripts","data"),"different");
  await assert.rejects(installSkills({projectPath:project,skills:cold.skills,skillIds:[cold.skills[0].id]}), /已变化/);
  await assert.rejects(stat(join(project,".agents","skills","one")), {code:"ENOENT"});
});

test("parallel discovery preserves root priority, custom reads and isolation across projects", async t => {
  const { root, store, project, scan } = await fixture(t);
  const baseline = await scan();
  const second = await scan({ roots:[{path:root,scope:"plugin"},join(root,"one"),root] });
  assert.deepEqual(second.skills.map(s=>s.id),baseline.skills.map(s=>s.id));
  assert.ok(second.skills.every(s=>s.availability==="plugin"));
  const denied = await scan({readSkillDocument:async()=>{throw Error("denied");}});
  assert.equal(denied.errors.length,2);
  assert.equal(denied.scan_stats.reused,0);
  const other = join(project,"second");
  await mkdir(other);
  await installSkills({projectPath:project,skills:baseline.skills,skillIds:[baseline.skills[0].id]});
  const rt = createSkillCenterRuntime({store,roots:[root]});
  const [a,b] = await Promise.all([project,other].map(project_path=>rt.callTool("list_skills",{project_path})));
  assert.equal(a.structuredContent.skills.filter(s=>s.installed_in_project).length,1);
  assert.equal(b.structuredContent.skills.filter(s=>s.installed_in_project).length,0);
});
