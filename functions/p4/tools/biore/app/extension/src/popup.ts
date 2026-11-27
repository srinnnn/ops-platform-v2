const root=document.getElementById('root')!;
const esc=(x:unknown)=>String(x??'').replace(/[&<>"']/g,s=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]!));
async function send(message:object){const r=await chrome.runtime.sendMessage(message);if(!r?.ok)throw Error(r?.error||'助手暂时没有响应');return r.value;}
async function render(){
 try{const s=await send({kind:'status'}),match=s.version===s.serverVersion;
 root.innerHTML=`<div class="status-card"><span class="dot ${s.paired&&match?'online':''}"></span><div><strong>${s.paired?(match?'已连接本地程序':'程序与助手版本不同'):'等待连接'}</strong><p>${s.paired?(match?'保持卖家后台登录即可':'请加载与程序相同版本的Chrome助手'):'先打开碧柔复查程序，获取连接码'}</p></div></div>${s.paired?`<div class="guide"><b>接下来，在复查程序中操作</b><ol><li>上传本期机制表</li><li>确认全部商品和规则</li><li>一键开始五项完整核验</li></ol><p>助手会自动读取后台，无需在这里采集页面。</p></div><details><summary>连接设置</summary><p>助手版本 ${esc(s.version)} · 程序版本 ${esc(s.serverVersion)}</p><p>Chrome配置 ${esc(s.installationId?.slice(0,8))}</p><button class="secondary" id="disconnect">断开此Chrome连接</button></details>`:`<label>本地程序提供的连接码<input id="code" maxlength="8" placeholder="输入8位连接码" autocomplete="off" spellcheck="false" /></label><button id="pair">连接本地程序</button>`}${s.message?`<div class="notice">${esc(s.message)}</div>`:''}<div id="result" role="status"></div>`;
 const result=document.getElementById('result')!;
 async function action(id:string,body:object){const b=document.getElementById(id) as HTMLButtonElement;b.disabled=true;result.textContent='正在连接…';try{await send(body);await render();}catch(e){result.className='notice error';result.textContent=e instanceof Error?e.message:String(e);b.disabled=false;}}
 const pair=()=>void action('pair',{kind:'pair',code:(document.getElementById('code') as HTMLInputElement).value});
 document.getElementById('pair')?.addEventListener('click',pair);document.getElementById('code')?.addEventListener('keydown',e=>{if(e.key==='Enter')pair();});document.getElementById('disconnect')?.addEventListener('click',()=>void action('disconnect',{kind:'disconnect'}));
 }catch(e){root.innerHTML=`<div class="notice error">${esc(e instanceof Error?e.message:String(e))}</div>`;}
}
void render();
