import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillCenterStore } from "../core.mjs";
import { createSkillCenterRuntime } from "../runtime.mjs";
import { defaultRoots, clientConfig } from "../client.mjs";
import { servePanel } from "../browser.mjs";

async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),"clients-"));
  const project=join(base,"中文 项目");
  await mkdir(project);
  t.after(()=>rm(base,{recursive:true,force:true}));
  const env={HOME:base};
  async function skill(root,name){
    const folder=join(root,name);
    await mkdir(folder,{recursive:true});
    await writeFile(join(folder,"SKILL.md"),"---\nname: "+name+"\ndescription: a test\n---");
  }
  for(const dir of [".claude",".codex"]){
    await skill(join(base,dir,"skills"),"alpha");
    await skill(join(base,dir,"skills"),dir.slice(1));
  }
  function connect(client){
    const store=new SkillCenterStore(":memory:");
    t.after(()=>store.close());
    const runtime=createSkillCenterRuntime({store,roots:defaultRoots(client,env),client});
    const call=async(name,args={})=>(await runtime.callTool(name,{project_path:project,...args})).structuredContent;
    return {runtime,call};
  }
  return {base,project,skill,connect};
}

test("both clients keep project folders, locks and invocation formats independent",async t=>{
  const {project,connect}=await fixture(t);
  for(const client of ["codex","claude"]){
    const {call}=connect(client);
    const info=clientConfig(client);
    const {skills}=await call("open_skill_center");
    assert.deepEqual(skills.map(s=>s.invoke_name),["alpha",client]);
    const ids=skills.map(s=>s.id);
    await call("install_skills",{skill_ids:[ids[0]]});
    const dir=join(project,info.directory,"skills","alpha");
    await stat(join(dir,"SKILL.md"));
    if(client==="claude")await assert.rejects(stat(join(dir,"agents","openai.yaml")));
    else await stat(join(dir,"agents","openai.yaml"));
    const lock=JSON.parse(await readFile(join(project,".skill-center",info.lock),"utf8"));
    assert.equal(lock.skills[0].installed_path,info.directory+"/skills/alpha");
    const draft=await call("prepare_invocation",{ordered_skill_ids:ids.slice(0,1),task_text:"hello"});
    assert.equal(draft.message,client==="claude"?"/alpha hello":"$alpha\n\nhello");
    const multi=await call("prepare_invocation",{ordered_skill_ids:ids,task_text:"hello"});
    if(client==="claude")assert.match(multi.message,/1\. \/alpha\n2\. \/claude/);
    else assert.equal(multi.message,"$alpha $codex\n\nhello");
    assert.equal((await call("get_update_status")).statuses.length,1);
    assert.deepEqual((await call("list_skills")).errors,[]);
  }
  assert.throws(()=>clientConfig("unknown"));
});

test("Claude discovers enabled plugins with slash namespaces and skips disabled ones",async t=>{
  const {base,skill,connect}=await fixture(t);
  const conf=join(base,".claude");
  await mkdir(join(conf,"plugins"));
  await skill(join(base,"enabled","skills"),"build");
  await skill(join(base,"disabled","skills"),"build");
  const plugins={};
  for(const id of ["enabled","disabled"])plugins[id+"@local"]=[{scope:"user",installPath:join(base,id)}];
  await writeFile(join(conf,"plugins","installed_plugins.json"), JSON.stringify({plugins}));
  await writeFile(join(conf,"settings.json"),JSON.stringify({enabledPlugins:{"enabled@local":true}}));
  const {call,runtime}=connect("claude");
  const {skills}=await call("open_skill_center");
  const filtered=skills.filter(s=>s.plugin_namespace);
  assert.deepEqual(filtered.map(s=>s.invoke_name),["enabled:build"]);
  const result=await call("prepare_invocation",{ordered_skill_ids:[filtered[0].id]});
  assert.equal(result.message,"/enabled:build");
  const {tools}=await runtime.handleRequest({method:"tools/list"});
  assert.equal(tools.length,15);
  assert.ok(tools.every(tool=>!tool._meta));
});

test("browser requires a local, authorized request scoped to the connected project",async t=>{
  const {base,project,connect}=await fixture(t);
  const {runtime}=connect("claude");
  const server=await servePanel({client:"claude",project,runtime});
  t.after(server.close);
  const {origin,hash}=new URL(server.url);
  const headers={origin,authorization:"Bearer "+hash.slice(1),"content-type":"application/json"};
  const request=(name,args={},overrides={})=>fetch(origin+"/api",{method:"POST",headers:{...headers,...overrides},body:JSON.stringify({name,args})});
  const html=await (await fetch(origin)).text();
  assert.ok(html.includes("/panel.js") && !html.includes(hash.slice(1)));
  assert.equal((await request("open_skill_center",{}, {authorization:""})).status,403);
  assert.equal((await request("open_skill_center",{}, {origin:"https://example.org"})).status,403);
  assert.equal((await request("install_skills",{project_path:base})).status,403);
  assert.equal((await request("save_localizations")).status,403);
  const data=await (await request("open_skill_center")).json();
  assert.equal(data.result.structuredContent.client,"claude");
  assert.equal(data.result.structuredContent.skills.length,2);
});
