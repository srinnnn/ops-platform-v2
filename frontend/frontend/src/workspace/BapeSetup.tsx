import {useState} from 'react';

const register='在扩展选项点击「登记本机接收复查任务」，再到中台确认。';
const authorize='在「商家网站授权与检查」选择「BAPE 智慧商城」，点击「授权并检查商家页」。';
const messages={
  unregistered:'本机尚未登记。'+register,
  approval:'本机登记等待本人确认。请返回中台核对设备并确认连接。找不到确认页时，在扩展选项点击「打开确认页」。',
  permission:'本机尚未授权访问智慧商城。'+authorize,
  pauseUnconfirmed:'本机已暂停接单。请在扩展选项核对原任务，点击「重新确认停收」。',
  revoking:'本机正在解除登记，暂时无法接单。请在扩展选项点击「核实状态」，勿重复登记。',
  paused:'本机已暂停接单。请在扩展选项中点击「恢复连接」。',
  switched:'本机登记的中台账号与当前账号不一致。请用原账号登录并核对登记。',
  expired:'本机登记已过期。请在扩展选项核对原登记后重新连接。',
  busy:'本机正在处理其他任务。请等待原任务结束，勿重复提交。',
  denied:'本机接单受限。请在扩展选项核对登记和授权状态，必要时联系管理员。',
  upgrade:'插件已更新，原登记需要核对。请在扩展选项查看更新后的连接要求。',
  offline:'本机暂时无法接收核价任务。请保持中台和智慧商城已登录，在扩展选项点击「核实状态」。',
  ready:'中台尚未确认本次可用的接单浏览器，正在重新核对。',
  unknown:'暂时无法核实本机接单状态。请打开扩展选项核对，勿重复登记。',
  unsupported:'当前插件不支持 BAPE 核价。请先核对原任务，待任务结束后按安装说明更新插件。',
  legacy:'当前版本无法自动检查本机设置。右键点击「员工数字工作站」插件，选择「选项」。'+register+authorize,
  silent:'未收到「员工数字工作站」插件回应。请在本机 Chrome 检查插件是否已安装并启用。'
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
        if(data.version==='0.2.5'||data.version==='0.2.6')finish({state:'legacy'});
        else if(/^0\.2\.[0-4]$/.test(data.version))finish({state:'unsupported'});
      }
      if(data.type==='OPS_BAPE_SETUP_RESULT_V1'&&typeof data.state==='string'&&
        Object.hasOwn(messages,data.state)&&!['silent','legacy','unsupported'].includes(data.state)){
        const blocked=typeof data.blocked==='string'&&/^[a-f0-9]{64}$/.test(data.blocked)?data.blocked:undefined;
        finish({state:data.state,permission:typeof data.permission==='boolean'?data.permission:undefined,requestId,blocked});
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

export function setupHint({state,permission}:Setup){
  return messages[state]+(state==='unregistered'&&permission===false?'确认后，'+authorize:'');
}

export default function BapeSetup({setup,pinned,scheduled}:{setup:Setup;pinned:boolean;scheduled:boolean}) {
  const [opened,showFallback]=useState(false);
  const state=setup.state;
  return <div className="pilot-feedback" role="status">
    {pinned?<div>请重新连接本单原先的浏览器，不能改派。</div>:
      scheduled&&<div>暂无授权覆盖预约时间的浏览器。请核对预约接单权限和登记有效期。</div>}
    <div>{setupHint(setup)}</div>
    {state==='legacy'||state==='silent'||state==='unsupported'?
        <a href="/downloads" target="_blank" rel="noopener noreferrer">查看 Chrome 插件安装说明 ↗</a>:
        <><button type="button" data-bape-setup="" onClick={()=>showFallback(true)}>打开扩展选项</button>
          {opened&&<span>如未打开，请右键点击「员工数字工作站」插件，选择「选项」。</span>}</>}
    <div>本页会自动检查连接，保留已选的表和列。确认导出后才会开始核验。</div>
  </div>;
}
