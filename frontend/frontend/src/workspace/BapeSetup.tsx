const messages={
  unregistered:'首次使用，请确认允许本机连接中台和智慧商城。',
  approval:'请在中台确认本机连接，确认后这里会自动更新。',
  permission:'本机尚未授权访问智慧商城。请允许插件访问后继续。',
  login:'请登录 BAPE 智慧商城，登录后会自动核对店铺。',
  missing:'请在此浏览器打开 BAPE 智慧商城的工作台、商品库或销售价页，可留在后台。',
  wrongShop:'当前商城店铺不符。请在智慧商城打开 BAPE 店铺（22）。',
  ambiguous:'检测到多个商城账号。请只保留本次核价使用的账号。',
  pauseUnconfirmed:'连接已暂停，正在核对原任务。请勿重复提交。',
  revoking:'正在确认断开连接，请稍候。',
  paused:'本机已暂停接收任务。请在插件设置中恢复连接。',
  switched:'登录账号已更换。请使用原账号继续。',
  expired:'本机连接已过期。请在插件设置中重新连接。',
  busy:'本机正在处理其他任务，完成后将自动核对。',
  denied:'当前账号无法接收任务，请联系管理员核对核价权限。',
  upgrade:'插件已更新。请先完成原任务，再到原浏览器的插件设置中解除旧登记，回到这里确认连接。',
  offline:'本机暂时无法接收核价任务。请保持中台和智慧商城已登录。',
  ready:'中台尚未确认本机连接，正在重新核对。',
  unknown:'暂时无法核对连接，正在重试。请保持中台和智慧商城已登录。',
  unsupported:'当前插件不支持 BAPE 核价。请先核对原任务，待任务结束后按安装说明更新插件。',
  legacy:'当前版本无法自动核对店铺，请先核对原任务，再更新插件。',
  silent:'未收到插件回应。请确认此浏览器已启用员工数字工作站。'
};
type State=keyof typeof messages;
export type Setup={state:State;permission?:boolean;blocked?:string;requestId?:string};

// A page message may explain an empty list. Only the scoped server response can enable export.
export function inspectBapeSetup(signal:AbortSignal,hasCandidates:boolean):Promise<Setup>{
  signal.throwIfAborted();
  const origin=window.location.origin;
  const requestId=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  return new Promise((resolve,reject)=>{
    let detected=false;
    // Already registered remote devices still work without a local extension.
    const timer=window.setTimeout(()=>finish({state:detected?'unknown':'silent'}),4500);
    const remote=hasCandidates?window.setTimeout(()=>{if(!detected)finish({state:'silent'});},120):undefined;
    function dispose(){
      clearTimeout(timer);
      clearTimeout(remote);
      window.removeEventListener('message',receive);
      signal.removeEventListener('abort',abort);
    }
    function abort(){dispose();reject(signal.reason);}
    function finish(result:Setup){dispose();resolve(result);}
    function receive(event:MessageEvent){
      const data=event.data;
      if(event.source!==window||event.origin!==origin||data?.requestId!==requestId)return;
      if(data.type==='OPS_ANF_READY_V2'&&typeof data.version==='string'){
        detected=true;
        if(data.version==='0.2.5'||data.version==='0.2.6'||data.version==='0.2.7')finish({state:'legacy'});
        else if(/^0\.2\.[0-4]$/.test(data.version))finish({state:'unsupported'});
      }
      if(data.type==='OPS_BAPE_SETUP_RESULT_V1'&&typeof data.state==='string'&&
        Object.hasOwn(messages,data.state)&&!['silent','legacy','unsupported'].includes(data.state)){
        const blocked=typeof data.blocked==='string'&&/^[a-f0-9]{64}$/.test(data.blocked)?data.blocked:undefined;
        const state=data.state==='ready' && (data.permission!==true || data.merchantVerified!==true)?'unknown':data.state;
        finish({state,permission:typeof data.permission==='boolean'?data.permission:undefined,requestId,blocked});
      }
    }
    signal.addEventListener('abort',abort,{once:true});
    window.addEventListener('message',receive);
    window.postMessage({type:'OPS_BAPE_SETUP_V1',requestId},origin);
    window.postMessage({type:'OPS_ANF_PING_V2',requestId},origin);
  });
}

export async function blockedBrowser(setup:Setup,keys:string[]){
  if(!setup.blocked||!setup.requestId)return;
  for(const key of keys){
    const data=new TextEncoder().encode(setup.requestId+':'+key);
    const digest=await crypto.subtle.digest('SHA-256',data);
    const tag=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    if(tag===setup.blocked)return key;
  }
}

export function setupHint({state}:Setup){
  return messages[state];
}

export default function BapeSetup({setup,pinned,scheduled}:{setup:Setup;pinned:boolean;scheduled:boolean}) {
  const state=setup.state;
  const needsApproval=['unregistered','permission','approval'].includes(state);
  return <div className="pilot-feedback" role="status">
    {pinned?<div>请重新连接本单原先的浏览器，不能改派。</div>:
      scheduled&&<div>暂无授权覆盖预约时间的浏览器。请核对预约时间和授权有效期。</div>}
    <div>{setupHint(setup)}</div>
    {['legacy','silent','unsupported','upgrade'].includes(state)?
      <a href="/downloads" target="_blank" rel="noopener noreferrer">查看 Chrome 插件安装说明 ↗</a>:
      needsApproval&&<button type="button" data-bape-setup="">{state==='permission'?'允许访问智慧商城':'确认连接'}</button>}
  </div>;
}
