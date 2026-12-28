(async()=>{
  const token=location.hash.slice(1);
  async function callTool(name,args={}){
    const response=await fetch("/api",{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
      body:JSON.stringify({name,args})
    });
    const data=await response.json();
    if(!response.ok)throw Error(data.error);
    return data.result;
  }
  try{
    const initial=await callTool("open_skill_center");
    const client=initial.structuredContent.client;
    const label=client==="claude"?"Claude Code":"Codex";
    const dialog=document.createElement("dialog");
    dialog.innerHTML='<h2>发送到 '+label+'</h2><p>复制下方内容，粘贴到目标项目的对话中发送。面板不会自动执行命令。</p><textarea class="field" rows="10" readonly aria-label="调用内容"></textarea><p role="status"></p><div class="footer-actions"><button class="button" id="dismiss">关闭</button><button class="button" id="copy-text">复制内容</button><button class="button primary" id="sent">我已发送</button></div>';
    document.body.append(dialog);
    const find=id=>dialog.querySelector(id);
    const area=find("textarea"),note=find("[role=status]");
    find("#dismiss").onclick=()=>dialog.close();
    find("#copy-text").onclick=async()=>{
      try{await navigator.clipboard.writeText(area.value);note.textContent="已复制，等待你在目标会话中发送。"}
      catch{area.select();note.textContent="请手动复制选中的内容。"}
    };
    function present(message,draftId,onSent){
      if(dialog.open)throw Error("请先处理已有草稿");
      area.value=message;
      note.textContent=draftId?"确认已发送后才记录到最近使用。":"请在已启用本插件的会话中提交此翻译请求。";
      find("#sent").hidden=!draftId;
      find("#sent").onclick=async()=>{
        find("#sent").disabled=true;
        try{await onSent();dialog.close()}
        catch(error){note.textContent=error.message}
        finally{find("#sent").disabled=false}
      };
      dialog.showModal();
    }
    window.skillPanel={label,present};
    window.openai={toolOutput:initial,callTool,sendFollowUpMessage:async({prompt})=>present(prompt)};
    const script=document.createElement("script");
    script.src="/ui.js";
    document.body.append(script);
  }catch(error){
    document.body.textContent="无法加载本地面板，请重新运行启动器。"+error.message;
  }
})();
