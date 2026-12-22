import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {capturePromotion,readRegistered} from './readonly.mjs';

const merchant = 'https://innoadmin.innourl.cn/inno/promotion_rule.php';
const stop = () => { throw new Error('商家查询轨迹不完整或超出只读范围，本次未出具结果。'); };

// Retain only request purpose and status. Never pass browser headers to P4.
export function checkTrace(events, scope, selected) {
  const detail = merchant + '?act=edit&rule_id=' + scope.rule_id;
  const expected = [['GET',detail]];
  if (selected) expected.push(['POST',merchant + '?act=goods_query']);
  expected.push(['GET',detail]);
  const requests = events.filter(e => e.method === 'Network.requestWillBeSent' &&
    new URL(e.params.request.url).origin === new URL(merchant).origin);
  if (requests.length !== expected.length) stop();
  return requests.map(({params},i) => {
    const [method, url] = expected[i];
    if (params.request.url !== url || params.request.method !== method || params.redirectResponse) stop();
    const result = events.find(e=>e.method === 'Network.responseReceived' && e.params.requestId === params.requestId);
    if (result?.params.response.status !== 200 || result.params.response.url !== url) stop();
    return {method, action:method === 'GET' ? 'edit' : 'goods_query', status:200};
  });
}

function inspect(data,workstation) {
  const windows = process.platform === 'win32';
  const script = fileURLToPath(new URL('./inspect_promotion.py', import.meta.url));
  return new Promise((resolve, reject) => {
    const failure = () => reject(new Error('未能完成本机复查，未生成活动结果。'));
    const child = execFile(windows ? 'py' : 'python3', [...(windows ? ['-3'] : []),'-I','-B','-X','utf8',script,
      ...(workstation?['--workstation']:[])],
      {windowsHide:true,timeout:30000}, (error, stdout) => {
        if (error) return failure();
        try {
          const result = JSON.parse(stdout);
          if (result.error) return reject(new Error(result.error));
          if (result.report?.outcome !== 'UNKNOWN' || !result.digests?.before ||
              result.digests.before !== result.digests.after) return failure();
          resolve(result);
        } catch { failure(); }
      });
    child.stdin.on('error',failure);
    child.stdin.end(JSON.stringify(data));
  });
}

// Only an operator can supply the target. There is no inbound HTTP service
// or page-supplied scope. P4 checks the independent shared-brand registration.
async function collect(page, scope, workstation=false) {
  const {packet} = await readRegistered(page,scope).catch(stop);
  if (await page.url() !== merchant) stop();
  const requests = checkTrace(await page.events(), scope, packet.selection !== null);
  const observed = await inspect({scope,packet},workstation);
  return {mode:'LOCAL',scope,packet,observation:{...observed, requests}};
}

export async function reviewPromotion(page,scope) {
  return (await collect(page,scope)).observation;
}

// The existing preview can only receive this capture once over its private startup pipe.
// It has neither a merchant session nor a route to upload a replacement capture.
export async function startStandardWorkbench(page,scope,directory,port) {
  if (!Number.isInteger(port) || port<1024 || port>65534) stop();
  const seed=await collect(page,scope,true);
  const {child}=await launch(page,seed,directory,port);
  return {observation:seed.observation,pid:child.pid,port};
}

async function launch(page,seed,directory,port) {
  const cwd=fileURLToPath(new URL('../../../../../',import.meta.url));
  const child=spawn('node',['frontend/tools/workstation-preview/workstation-preview.mjs','frontend/frontend/dist'],{
    cwd,windowsHide:true,detached:true,stdio:['pipe','ignore','ignore','ipc'],
    env:{...process.env,WORKSTATION_RAPIDO_STANDARD_DIR:directory,PORTAL_FIXTURE_BASE_PORT:String(port)},
  });
  const grant=await new Promise((resolve,reject)=>{
    const fail=()=>{
      clearTimeout(timer);
      child.kill();
      reject(new Error('未能启动独立工作台，请核对本地目录和端口。'));
    };
    const timer=setTimeout(fail,30000);
    child.once('error',fail).once('exit',fail);
    child.stdin.once('error',fail);
    child.once('message',data=>{
      if(data?.mode!=='LOCAL'||data.port!==port||!data.handoff)return fail();
      clearTimeout(timer);
      child.off('exit',fail);
      child.disconnect();
      child.unref();
      resolve(data);
    });
    child.stdin.end(JSON.stringify(seed));
  });
  const origin='http://127.0.0.1:'+port;
  try{
    await page.goto(origin+'/__rapido/start');
    if(await page.url()!==origin+'/__rapido/start')stop();
    const status=await page.evaluate(async ({origin,grant})=>{
      if(location.origin!==origin||location.pathname!=='/__rapido/start')return 0;
      const r=await fetch('/__rapido/start',{method:'POST',mode:'same-origin',credentials:'same-origin',
        cache:'no-store',redirect:'error',headers:{'X-Rapido-Handoff':grant}});
      return r.status;
    },{origin,grant:grant.handoff});
    if(status!==204)stop();
  }catch{
    child.kill();
    throw new Error('本机工作台未取得授权，请检查浏览器会话。');
  }
  return {child,origin,key:grant.reader};
}

// This local page owns the reader capability. A replacement popup needs a new
// handshake, but reuses only the original list of permitted activities.
export function connectReader({origin,merchant,key,challenge,activities}) {
  if(location.href!==origin+'/__rapido/start'||window!==window.top||!key)throw Error();
  const link=document.createElement('a');
  link.href=merchant;
  link.referrerPolicy='no-referrer';
  link.rel='opener';
  link.target='_blank';
  link.textContent='连接商家活动列表';
  const options={method:'POST',mode:'same-origin',cache:'no-store',redirect:'error',
    headers:{'X-Rapido-Reader':key,'Content-Type':'application/json'}};
  let disconnected=true;
  function offline(){
    disconnected=true;
    document.body.textContent='商家列表连接已中断。请让助手在 Ego 重新连接商家列表。';
    document.title='复查连接已中断';
  }
  function prepare(nonce){
    if(!disconnected||!nonce)throw Error();
    disconnected=false;
    document.body.replaceChildren(link);
    document.title='正在连接商家列表';
    window.addEventListener('message',connect);
    const expire=()=>{
      window.removeEventListener('message',connect);
      clearTimeout(deadline);
      delete window.cancelRapidoPair;
    };
    const deadline=setTimeout(()=>{expire();offline();},30000);
    window.cancelRapidoPair=()=>{expire();offline();};
    async function connect(event){
      if(event.origin!==new URL(merchant).origin||event.data!==nonce||event.ports.length!==1)return;
      expire();
      const port=event.ports[0];
      const controller=new AbortController();
      const stop=()=>controller.abort();
      let probe,timer,waiting;
      function check(job){
        clearTimeout(timer);
        waiting=job;
        probe=crypto.randomUUID();
        timer=setTimeout(stop,5000);
        port.postMessage({probe});
      }
      port.onmessageerror=stop;
      port.onmessage=async({data})=>{
        if(data.disconnected)return stop();
        if(data.ack){
          if(data.ack!==probe)return;
          clearTimeout(timer);
          probe=null;
          if(document.title!=='复查工作台已连接'){
            document.body.textContent='请保留此页和商家活动列表。复查工作台只在发起复查时读取商家数据。';
            document.title='复查工作台已连接';
            const notices=new BroadcastChannel('rapido-reader');
            notices.postMessage('ready');
            notices.close();
          }
          if(waiting)port.postMessage(waiting);
          return;
        }
        try{
          const result=await fetch('/__rapido/result',{...options,body:JSON.stringify(data),signal:controller.signal});
          if(result.status!==204 && result.status!==409)stop();
        }catch{stop();}
      };
      try{
        const channel=await fetch('/__rapido/listen',{...options,signal:controller.signal});
        if(!channel.ok)throw Error();
        const reader=channel.body.pipeThrough(new TextDecoderStream()).getReader();
        check(null);
        let buffer='';
        for(;;){
          const {done,value}=await reader.read();
          if(done)break;
          const lines=(buffer+value).split('\n');
          buffer=lines.pop();
          for(const line of lines){
            const job=JSON.parse(line);
            if(!job.cancel)check(job);
            else {
              if(waiting?.run===job.run)waiting=null;
              port.postMessage(job);
            }
          }
        }
      }catch{stop();}
      finally{
        clearTimeout(timer);
        stop();
        port.close();
        offline();
      }
    }
    return activities;
  }
  window.prepareRapidoReader=prepare;
  prepare(challenge);
}

async function pairReader(reader,origin,activities,challenge){
  await reader.snapshot();
  const popup=reader.waitForEvent('popup');
  await reader.click('a[target="_blank"]');
  const shop=await popup;
  await shop.waitForLoadState();
  if(await shop.url()!==merchant)stop();
  await shop.evaluate(capturePromotion,{connect:origin,challenge,activities});
  await reader.waitForFunction(()=>document.title==='复查工作台已连接'||document.title==='复查连接已中断');
  if(await reader.title()!=='复查工作台已连接')stop();
  return shop.label;
}

export async function startLiveWorkbench({page,reader,targets,directory,port}) {
  if(!Number.isInteger(port)||port<1024||port>65534)stop();
  const challenge=randomUUID();
  if(!page&&!targets&&!directory){
    const origin='http://127.0.0.1:'+port;
    if(await reader.url()!==origin+'/__rapido/start')stop();
    const activities=await reader.evaluate(({origin,challenge})=>{
      if(location.href!==origin+'/__rapido/start'||document.title!=='复查连接已中断')throw Error();
      return window.prepareRapidoReader(challenge);
    },{origin,challenge});
    try{
      return {port,shop:await pairReader(reader,origin,activities,challenge)};
    }catch(error){
      await reader.evaluate(()=>window.cancelRapidoPair?.());
      throw error;
    }
  }
  if(!Array.isArray(targets)||!targets.length||await reader.url()!==merchant||page.targetId===reader.targetId)stop();
  const {activities,listing}=await reader.evaluate(capturePromotion,{discover:targets});
  const {child,origin,key}=await launch(page,{mode:'LOCAL',activities},directory,port);
  try {
    await reader.goto(origin+'/__rapido/start');
    await reader.evaluate(connectReader,{origin,merchant,key,challenge,activities});
    const shop=await pairReader(reader,origin,activities,challenge);
    await page.goto(origin+'/workspace/workbench-p4');
    return {pid:child.pid,port,activities,listing,shop};
  } catch(error) {
    child.kill();
    throw error;
  }
}
