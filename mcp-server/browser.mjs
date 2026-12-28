import { createServer } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createClientRuntime } from "./start.mjs";
import { clientConfig } from "./client.mjs";

export async function servePanel({ client, project, runtime }) {
  const config = clientConfig(client);
  const root = await realpath(project);
  if (!(await stat(root)).isDirectory()) throw Error("请选择一个项目目录");
  const token = randomBytes(32).toString("hex");
  const html = await readFile(new URL("./ui.html",import.meta.url),"utf8");
  const script = html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
  if (!script) throw Error("未找到面板程序");
  const boot = await readFile(new URL("./panel.js",import.meta.url),"utf8");
  const index = html.replace(/<script>[\s\S]+?<\/script>/,'<script src="/panel.js"></script>');
  const assets = new Map([["/",index],["/ui.js",script],["/panel.js",boot]]);
  const allowed = new Set(["open_skill_center","list_skills","save_localization_edits",
    "start_localization_job","get_localization_job","get_localization_status","install_skills",
    "review_skill","prepare_invocation","ack_invocation_draft","get_invocation_draft",
    "mark_invocation_sent","skill_workspace","get_update_status"]);
  let origin, host;
  const server = createServer(async (req,res)=>{
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Content-Security-Policy","default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    function send(status,value,type="application/json") {
      res.writeHead(status,{"Content-Type":type+"; charset=utf-8"});
      res.end(type==="application/json"?JSON.stringify(value):value);
    }
    if(req.headers.host!==host) return send(403,{error:"地址无效"});
    if(req.method==="GET" && assets.has(req.url))
      return send(200,assets.get(req.url),req.url==="/"?"text/html":"text/javascript");
    if(req.method!=="POST" || req.url!=="/api")return send(404,{error:"未找到接口"});
    if(req.headers.origin!==origin || req.headers.authorization!=="Bearer "+token ||
        req.headers["content-type"]!=="application/json")return send(403,{error:"请使用启动器提供的链接"});
    try {
      const buffers=[];
      let bytes=0;
      for await(const chunk of req){
        bytes+=chunk.length;
        if(bytes>1024*1024)return send(413,{error:"请求过大"});
        buffers.push(chunk);
      }
      const {name,args={}}=JSON.parse(Buffer.concat(buffers).toString("utf8"));
      if(!allowed.has(name)|| (args.project_path!==undefined && args.project_path!==root))
        return send(403,{error:"仅可管理当前项目"});
      if (await realpath(root)!==root) return send(403,{error:"项目路径已变更，请重新启动面板"});
      const result=await runtime.callTool(name,{...args,project_path:root});
      send(200,{result,label:config.label});
    }catch(e){send(400,{error:e.message});}
  });
  await new Promise((resolve,reject)=>{
    server.once("error",reject);
    server.listen(0,"127.0.0.1",resolve);
  });
  host="127.0.0.1:"+server.address().port;
  origin="http://"+host;
  return {url:origin+"/#"+token,close:()=>new Promise(resolve=>server.close(resolve))};
}

async function main() {
  const [client,project]=process.argv.slice(2);
  if(!client||!project)throw Error("用法：node mcp-server/browser.mjs codex|claude 项目目录");
  const {store,runtime}=createClientRuntime(client);
  const panel=await servePanel({client,project,runtime});
  console.log("本机面板链接（请勿分享）。按 Ctrl+C 关闭服务。\n"+panel.url);
  if(!process.argv.includes("--no-open")){
    const bin=process.platform==="win32"?"rundll32.exe":process.platform==="darwin"?"open":"xdg-open";
    const args=process.platform==="win32"?["url.dll,FileProtocolHandler",panel.url]:[panel.url];
    const child=spawn(bin,args,{stdio:"ignore",windowsHide:true});
    child.on("error",()=>console.warn("请手动打开上方链接"));
    child.unref();
  }
  const close=async()=>{await panel.close();store.close();process.exit(0)};
  process.once("SIGINT",close);
  process.once("SIGTERM",close);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(e=>{console.error(e.message);process.exitCode=1});
