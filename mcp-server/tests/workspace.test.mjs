import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SkillCenterStore } from "../core.mjs";
import { createSkillCenterRuntime } from "../runtime.mjs";

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(),"workspace-"));
  const roots = [join(base,"library")];
  const a = join(base,"A"), b = join(base,"B");
  for (const dir of [a,b]) await mkdir(dir);
  for (const name of ["alpha","beta"]) {
    const root = join(roots[0],name);
    await mkdir(root,{recursive:true});
    await writeFile(join(root,"SKILL.md"),"---\nname: "+name+"\ndescription: test\n---");
  }
  let store, runtime;
  function restart() {
    store?.close();
    store = new SkillCenterStore(join(base,"test.db"));
    runtime = createSkillCenterRuntime({ store, roots });
  }
  restart();
  t.after(async()=>{store.close();await rm(base,{recursive:true,force:true})});
  const call = async (project_path,name,args={})=>
    (await runtime.callTool(name,{project_path,...args})).structuredContent;
  const panel = (project,action="read",args={})=>call(project,"skill_workspace",{action,...args});
  const ids = (await call(a,"open_skill_center")).skills.map(s=>s.id);
  return {a,b,ids,call,panel,restart};
}

test("favorites persist across restarts and are available in other connected projects",async t=>{
  const {a,b,ids,call,panel,restart}=await setup(t);
  await assert.rejects(panel(b),/not connected/);
  await assert.rejects(panel(a,"favorite",{skill_id:"gone"}));
  for (const id of [...ids,ids[0]]) await panel(a,"favorite",{skill_id:id});
  restart();
  await call(b,"open_skill_center");
  assert.deepEqual((await panel(b)).favorites,[ids[1],ids[0]]);
  assert.deepEqual((await panel(b,"unfavorite",{skill_id:ids[1]})).favorites,[ids[0]]);
});

test("project scenarios preserve order and cannot be overwritten or deleted by another project",async t=>{
  const {a,b,ids,call,panel,restart}=await setup(t);
  const args = {name:"Workshop",skill_ids:[ids[1],ids[0],ids[1]],task_text:"private"};
  const [scene] = (await panel(a,"save",args)).scenarios;
  assert.deepEqual(scene.skill_ids,[ids[1],ids[0]]);
  await assert.rejects(panel(a,"save",args),/同名/);
  await assert.rejects(panel(a,"save",{...args,name:"two",skill_ids:["unknown"]}));
  await assert.rejects(panel(a,"save",{...args,name:" "}));
  await call(b,"open_skill_center");
  assert.deepEqual((await panel(b)).scenarios,[]);
  await assert.rejects(panel(b,"delete",{scenario_id:scene.id}));
  await assert.rejects(panel(b,"save",{...args,scenario_id:scene.id}));
  restart();
  const opened=await call(a,"open_skill_center");
  assert.equal(JSON.stringify(opened).includes("private"), false);
  assert.deepEqual((await panel(a)).scenarios,[scene]);
  const saved = await panel(a,"save",{scenario_id:scene.id,name:"Edited",skill_ids:ids});
  assert.equal(saved.scenarios.length,1);
  assert.equal(saved.scenarios[0].task_text,"");
  assert.deepEqual((await panel(a,"delete",{scenario_id:scene.id})).scenarios,[]);
  assert.equal((await call(a,"list_skills")).skills.length,2);
});

test("recent skills only include sent calls, scoped by project, without prompts or duplicate IDs",async t=>{
  const {a,b,ids,call,panel}=await setup(t);
  const draft = async keys=>call(a,"prepare_invocation",{ordered_skill_ids:keys,task_text:"private task"});
  const first = await draft(ids);
  await call(a,"ack_invocation_draft",{draft_id:first.id});
  assert.deepEqual((await panel(a)).recent,[]);
  await call(a,"mark_invocation_sent",{draft_id:first.id});
  const second = await draft([ids[1]]);
  await call(a,"mark_invocation_sent",{draft_id:second.id});
  const {recent}=await panel(a);
  assert.deepEqual(recent.map(entry=>entry.id),[ids[1],ids[0]]);
  assert.equal(JSON.stringify(recent).includes("private task"),false);
  await call(b,"open_skill_center");
  assert.deepEqual((await panel(b)).recent,[]);
});

test("presets flag ambiguous versions, prefer installed copies and never choose folded items",async()=>{
  const html=await readFile(new URL("../ui.html",import.meta.url),"utf8");
  const source=html.split("/* scenes:start */")[1].split("/* scenes:end */")[0];
  const resolve=Function(source+";return resolveTemplate")();
  const preset=["Example","Sample",["demo","second"],"prompt"];
  const skills=[{id:"a",invoke_name:"demo",content_hash:"1"},{id:"b",invoke_name:"demo",content_hash:"2"},
    {id:"c",invoke_name:"second",folded:true}];
  assert.equal(resolve(preset,skills).missing.length,2);
  skills[1].installed_in_project=true;
  assert.deepEqual(resolve(preset,skills).skill_ids,["b"]);
  skills[2].folded=false;
  assert.deepEqual(resolve(preset,skills).skill_ids,["b","c"]);
});
