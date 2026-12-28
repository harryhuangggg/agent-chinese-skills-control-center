import {statSync} from "node:fs";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cp, mkdir, readFile, writeFile, rename, rm, stat, lstat, mkdtemp } from "node:fs/promises";
import { installSkillCenter, assertCompatibleNodeVersion } from "./install-skill-center.mjs";

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
const codexName = "codex-chinese-skill-center";
const claudeName = "chinese-skill-center";
const market = "chinese-skills-local";
const plugin = claudeName+"@"+market;
const localRoot = path.join(home, ".skill-center-local");
const marketRoot = path.join(localRoot, "claude-market");
const codexRoot = path.join(home, "plugins",codexName);
const marketFile = path.join(home,".agents","plugins","marketplace.json");
const json = async f=>JSON.parse(await readFile(f,"utf8"));
const write = (f,v)=>writeFile(f,JSON.stringify(v,null,2)+"\n","utf8");
async function exists(f){
  try {await stat(f);return true} catch(e){if(e.code==="ENOENT")return false;throw e}
}
async function safeTarget(f) {
  try {if((await lstat(f)).isSymbolicLink()) throw Error("拒绝写入链接目录 "+f)}
  catch(e){if(e.code!=="ENOENT")throw e}
}
function locate(client) {
  const win=process.platform==="win32";
  const dirs=(process.env.PATH||"").split(path.delimiter).filter(p=>path.isAbsolute(p));
  if (client==="claude") dirs.push(path.join(home,".local","bin"));
  for(const dir of dirs) for(const ext of win?[".exe",".cmd"]:[""]){
    const file=path.join(dir,client+ext);
    if (fileExists(file)) return file;
  }
}
function fileExists(f){try{return statSync(f).isFile()}catch{return false}}
function cli(client,args){
  const file=locate(client);
  if(!file)throw Error("未检测到 "+client+"，请先安装客户端并重新打开安装器。");
  const cmd=file.endsWith(".cmd");
  const options={cwd:home,windowsHide:true,encoding:"utf8",timeout:90000,stdio:["ignore","pipe","pipe"]};
  if(cmd){
    options.env={...process.env,SC_TOOL:file,SC_ARGS:JSON.stringify(args)};
  }
  const result=cmd?spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $a=@($env:SC_ARGS | ConvertFrom-Json); & $env:SC_TOOL @a; exit $LASTEXITCODE'],options):spawnSync(file,args,options);
  if(result.error || result.status!==0)throw Error(client+" "+args.slice(0,3).join(" ")+": "+
    (result.error?.message || result.stderr || result.stdout || "命令失败").trim().slice(-650));
  return result.stdout.trim();
}
async function backup(f,label){
  if(!await exists(f))return;
  await mkdir(localRoot,{recursive:true});
  const dir=await mkdtemp(path.join(localRoot,"backup-"+label+"-"));
  await cp(f,path.join(dir,path.basename(f)),{recursive:true,errorOnExist:true,force:false});
  console.log("已备份",dir);
  return dir;
}
async function codexId(){
  const m=await json(marketFile);
  if(!/^[\w.-]+$/.test(m.name))throw Error("个人市场名称无效");
  return codexName+"@"+m.name;
}
async function installCodex(){
  if(await exists(codexRoot)){
    if((await json(path.join(codexRoot,".codex-plugin","plugin.json"))).name!==codexName)throw Error("安装目录已被其他文件占用");
    await backup(codexRoot,"codex");
  }
  if(await exists(marketFile)){
    await codexId();
    const existing=(await json(marketFile)).plugins?.find(p=>p.name===codexName);
    if(existing && existing.source?.path!=="./plugins/"+codexName)throw Error("已有同名插件指向不同目录，请先检查个人市场。");
  }
  await backup(marketFile,"market");
  await installSkillCenter({projectRoot:source,home,nodePath:process.execPath,skipRegister:true});
  cli("codex",["plugin","add",await codexId()]);
}
async function claudeList(){
  return JSON.parse(cli("claude",["plugin","list","--json"])).find(p=>p.id===plugin);
}
async function installClaude(){
  await mkdir(localRoot,{recursive:true});
  const stage=await mkdtemp(path.join(localRoot,"stage-"));
  const dest=path.join(stage,"plugins",claudeName);
  const manifest=await json(path.join(source,"claude-plugin",".claude-plugin","plugin.json"));
  const old=await claudeList();
  const hasMarket=await exists(marketRoot);
  if(hasMarket && (await json(path.join(marketRoot,".claude-plugin","marketplace.json"))).name!==market)
    throw Error("市场目录已被占用");
  let previous, promoted=false;
  try{
    await mkdir(path.join(stage,".claude-plugin"));
    await cp(path.join(source,"claude-plugin"),dest,{recursive:true});
    await cp(path.join(source,"mcp-server"),path.join(dest,"mcp-server"),{recursive:true,filter:p=>path.basename(p)!=="tests"});
    const mcp=await json(path.join(dest,".mcp.json"));
    mcp.mcpServers["skill-center"].command=process.execPath;
    await write(path.join(dest,".mcp.json"),mcp);
    await write(path.join(stage,".claude-plugin","marketplace.json"),{
      name:market,owner:manifest.author,plugins:[{name:claudeName,description:manifest.description,source:"./plugins/"+claudeName}]
    });
    cli("claude",["plugin","validate",dest]);
    cli("claude",["plugin","validate",stage]);
    if(hasMarket){
      previous=await mkdtemp(path.join(localRoot,"backup-claude-"));
      await rename(marketRoot,path.join(previous,"market"));
    }
    await rename(stage,marketRoot);
    promoted=true;
    const markets=JSON.parse(cli("claude",["plugin","marketplace","list","--json"]));
    const existing=markets.find(m=>m.name===market);
    if(existing){
      if(!hasMarket || !existing.path || path.resolve(existing.path)!==marketRoot)
        throw Error("同名市场已存在，请先检查已有配置");
      cli("claude",["plugin","marketplace","update",market]);
    } else cli("claude",["plugin","marketplace","add",marketRoot]);
    cli("claude",["plugin",old?"update":"install",plugin]);
    if((await claudeList())?.enabled===false)cli("claude",["plugin","enable",plugin]);
  } catch(e){
    if(promoted)await rename(marketRoot,stage);
    if(previous && await exists(path.join(previous,"market")))await rename(path.join(previous,"market"),marketRoot);
    throw e;
  } finally {await rm(stage,{recursive:true,force:true})}
}
async function removeClient(client) {
  if(client==="codex"){
    const id=await codexId();
    const m=await json(marketFile);
    const entry=m.plugins.find(p=>p.name===codexName);
    if(entry?.source?.path!=="./plugins/"+codexName)throw Error("没有找到本安装器管理的插件");
    await backup(marketFile,"market");
    cli("codex",["plugin","remove",id]);
    m.plugins=m.plugins.filter(p=>p.name!==codexName);
    const temp=marketFile+".tmp-"+process.pid;
    await write(temp,m);
    await rename(temp,marketFile);
  }else{
    const existing=JSON.parse(cli("claude",["plugin","marketplace","list","--json"])).find(m=>m.name===market);
    if(!existing?.path || path.resolve(existing.path)!==marketRoot)throw Error("本地市场路径不一致");
    if((await json(path.join(marketRoot,".claude-plugin","marketplace.json"))).name!==market)throw Error("市场名称不一致");
    if(await claudeList())cli("claude",["plugin","uninstall",plugin,"--keep-data"]);
    cli("claude",["plugin","marketplace","remove",market]);
  }
  const target=client==="codex"?codexRoot:marketRoot;
  if(await exists(target)){
    const archive=await mkdtemp(path.join(localRoot,"removed-"+client+"-"));
    try {await rename(target,path.join(archive,"plugin"))}
    catch(error) {
      if(error.code!=="EBUSY")throw error;
      console.warn("注册已移除，目录被占用，原文件保留在",target);
      return;
    }
    console.log("已卸载，原文件保留在",archive);
  }
}
async function status(client) {
  if(client==="claude"){
    const row=await claudeList();
    return row?.enabled?row.version:null;
  }
  const id=await codexId();
  const line=cli("codex",["plugin","list","--marketplace",id.split("@")[1]]).split("\n").find(l=>l.includes(id));
  return line?.match(/installed,\s*enabled\s+(\S+)/)?.[1] || null;
}
async function main(){
  assertCompatibleNodeVersion(process.version,process.execPath);
  const action=process.argv[2]||"install";
  let requested=process.argv[3]||"auto";
  let project=process.argv[4];
  let confirmed=process.argv.includes("--yes");
  if(requested==="choose"){
    const rl=createInterface({input:process.stdin,output:process.stdout});
    try{
      const found=["codex","claude"].filter(locate);
      if(!found.length && action!=="panel") throw Error("未找到 Codex CLI 或 Claude Code，请安装后重试。");
      console.log("已检测到："+(found.join("、") || "未找到客户端"));
      const panel=action==="panel";
      if(found.length===1 && !panel) requested=found[0];
      else {
        const choice=(await rl.question("1. Codex   2. Claude Code"+(panel?"":"   3. 两者")+"   0. 退出\n请选择：")).trim();
        requested=({1:"codex",2:"claude",3:"both"})[choice];
        if(!requested || (panel&&requested==="both"))return;
      }
      if(panel) project=(await rl.question("请输入项目目录（可拖入文件夹）：")).trim().replace(/^"|"$/g,"");
      if(action==="uninstall"){
        confirmed=(await rl.question("卸载 "+requested+" 的技能中心并保留数据库？输入 YES 继续：")).trim()==="YES";
        if(!confirmed)return;
      }
    }finally{rl.close()}
  }
  if(!["install","doctor","uninstall","panel"].includes(action)||!["auto","both","codex","claude"].includes(requested))
    throw Error("用法：node scripts/setup.mjs install|doctor|uninstall|panel codex|claude|both|auto [项目路径]");
  const clients=["codex","claude"].filter(c=>requested===c || requested==="both" || (requested==="auto"&&locate(c)));
  if(!clients.length)throw Error("未找到可用客户端，请安装 Codex CLI 或 Claude Code。");
  if(action==="panel"){
    if(clients.length!==1||!project)throw Error("请指定一个客户端和项目路径");
    const panel=spawnSync(process.execPath,[path.join(source,"mcp-server","browser.mjs"),clients[0],path.resolve(project)],{stdio:"inherit"});
    process.exitCode=panel.status??1;
    return;
  }
  if(action==="uninstall"&&!confirmed)throw Error("卸载需要明确指定 --yes");
  const version=(await json(path.join(source,".codex-plugin/plugin.json"))).version;
  console.log("中文技能中心",version,"· Node",process.version);
  for(const client of clients){
    try{
      const cliVersion=cli(client,["--version"]);
      console.log(client,cliVersion);
      await safeTarget(localRoot);
      await safeTarget(client==="codex"?codexRoot:marketRoot);
      if(action==="doctor"){
        const installed=await status(client);
        console.log("安装状态",installed||"未启用");
        if(!installed)process.exitCode=1;
        continue;
      }
      if(action==="uninstall"){
        await mkdir(localRoot,{recursive:true});
        await removeClient(client);
        continue;
      }
      if(client==="codex")await installCodex();else await installClaude();
      const actual=await status(client);
      if(actual!==version)throw Error("未能确认启用版本，检测到 "+(actual||"未注册"));
      console.log("已安装并启用",client,version,"，请重启客户端。");
    }catch(e){console.error(client,e.message);process.exitCode=1}
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
