import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {realpath,stat} from 'node:fs/promises';
import {isAbsolute,relative} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {createReader,sampleReader} from './rapido-reader.mjs';

const brand='842552234f8c9496f6c55ba2359ae221';
const root='/api/p3/v1/rapido/standard/';
const paths=new Map(['current','preview','confirm'].map(name=>[root+name,name]));
paths.set('/api/p4/v1/rapido/promotion-observation','review');
paths.set(root+'activities','activities');
paths.set('/api/p4/v1/rapido/activities','reviewActivities');
const maximum=2*1024*1024;
const unavailable={status:503,data:{error:{code:'STANDARD_UNAVAILABLE'}}};

// Only the local launcher can register activities or provide isolated samples.
export async function startStandards(directory) {
  if(!isAbsolute(directory) || !(await stat(directory)).isDirectory())throw Error('请选择本机的独立标准目录。');
  const local=await realpath(directory);
  const repo=await realpath(fileURLToPath(new URL('../../../',import.meta.url)));
  const path=relative(repo,local);
  if(!isAbsolute(path)&&!path.startsWith('..'))throw Error('确认记录须保存在代码和网页目录外。');
  const windows=process.platform==='win32';
  const script=fileURLToPath(new URL('../../../functions/rapido_file_review.py',import.meta.url));
  const worker=spawn(windows?'py':'python3',[...(windows?['-3']:[]),'-I','-B','-X','utf8',script,local],
    {windowsHide:true,stdio:['pipe','pipe','ignore']});
  let pending,stopped=false;
  function stop(){
    stopped=true;
    pending?.(unavailable);
    worker.stdin.destroy();
  }
  worker.on('error',stop).on('exit',stop);
  worker.stdin.on('error',stop);
  const lines=createInterface({input:worker.stdout});
  lines.on('line',line=>{
    try{
      if(!pending)throw Error();
      pending(JSON.parse(line));
    }catch{stop();}
  });
  const exchange=bytes=>new Promise(resolve=>{
    if(stopped)return resolve(unavailable);
    const timer=setTimeout(()=>{stop();worker.kill();},30000);
    pending=reply=>{clearTimeout(timer);pending=null;resolve(reply);};
    worker.stdin.write(bytes);
    worker.stdin.write('\n');
  });
  let init,live;
  try{
    const chunks=[];let size=0;
    for await(const chunk of process.stdin){
      if((size+=chunk.length)>32*1024*1024)throw Error();
      chunks.push(chunk);
    }
    const seed=Buffer.concat(chunks).toString('utf8').trim();
    if(!seed||/[\r\n]/.test(seed))throw Error();
    const registration=JSON.parse(seed);
    if('activities' in registration){
      const {mode,activities,samples}=registration;
      if(mode==='LOCAL' && (samples!==undefined||!process.send))throw Error();
      live=mode==='LOCAL'?createReader():sampleReader(samples);
      live.ids=new Set(activities.map(a=>a.rule_id));
      init=await exchange(mode==='LOCAL'?seed:JSON.stringify({mode,activities}));
    }else init=await exchange(seed);
    if(init.status!==200 || !['SAMPLE','LOCAL'].includes(init.data.mode))throw Error();
  }catch{
    worker.kill();
    throw Error('活动登记或读取证据不完整，未启动本地比对。');
  }
  return makeStandardService(init.data.mode,exchange,live);
}

export function makeStandardService(mode,exchange,live) {
  const sessions=new WeakMap();
  let tail=Promise.resolve(),reviewTail=Promise.resolve();
  function enqueue(operation) {
    const work=tail.then(operation);
    tail=work.then(()=>undefined,()=>undefined);
    return work;
  }
  async function handle(req,res,url,json,{getAccess,origin,csrf}){
    const action=paths.get(url.pathname);
    if(!action)return false;
    const list=action==='activities'||action==='reviewActivities';
    const review=action==='review'||action==='reviewActivities';
    const activity=req.headers['x-rapido-activity'];
    const {session}=getAccess(brand);
    const allowed=()=>{
      const access=getAccess(brand);
      return session && access.session===session && !access.isAdmin && !access.signedOut && !access.denied &&
        access.apps.some(app=>app.active && !app.promotion_simulation && app.promotion_standard===mode &&
          !!live===(app.promotion_live===true) &&
          app.actions.includes('view') && (review
            ? app.module_id==='P4' && app.application_id==='p4-rapido-review' && app.promotion_observation===true
            : app.module_id==='P3' && app.application_id==='p3-rapido-promotion' && app.actions.includes('execute')));
    };
    const respond=({status,data})=>{
      if(!res.destroyed&&!res.writableEnded)json(data,status);
      return true;
    };
    const refuse=status=>respond({status,data:{error:{code:'REQUEST_REFUSED'}}});
    if(!allowed()||req.headers.origin!==origin||req.headers['x-csrf-token']!==csrf)
      return refuse(getAccess(brand).signedOut?401:403);
    if(list ? (!live||activity!==undefined) : (live?!live.ids.has(activity):activity!==undefined))return refuse(400);
    const preview=action==='preview';
    if(req.method!=='POST'||url.search||req.headers['content-encoding']||
        req.headers['content-type']!==(preview?'application/octet-stream':'application/json'))return refuse(400);
    if(!sessions.has(session))sessions.set(session,{owner:randomUUID(),uploads:new Map()});
    const {owner,uploads}=sessions.get(session);
    // Mark arrival before reading bytes. A slower, earlier upload must not replace its successor.
    const upload=preview?Symbol():null;
    if(preview)uploads.set(activity,upload);
    const superseded=()=>preview&&uploads.get(activity)!==upload;
    let body;
    try {
      const chunks=[];let size=0;
      for await(const chunk of req){
        if((size+=chunk.length)>(preview?maximum:512))return refuse(413);
        chunks.push(chunk);
      }
      const bytes=Buffer.concat(chunks);
      if(preview)body=bytes.toString('base64');
      else {
        body=JSON.parse(bytes.toString('utf8'));
        if(!body||Array.isArray(body)||typeof body!=='object'||JSON.stringify(body)!==bytes.toString('utf8'))return refuse(400);
        if(action==='confirm'){
          if(Object.keys(body).sort().join()!=='standard_sha256,version'||!Number.isSafeInteger(body.version)||
             body.version<1||typeof body.standard_sha256!=='string'||!/^[0-9a-f]{64}$/.test(body.standard_sha256))
            return refuse(400);
        }else if(Object.keys(body).length)return refuse(400);
      }
    }catch{return refuse(400);}
    const active=()=>allowed()&&!res.destroyed&&!req.aborted;
    const request={action,body,session:owner,activity};
    const send=payload=>enqueue(()=>{
      if(!active())return null;
      if(superseded())return {status:409,data:{error:{code:'STANDARD_CONFLICT'}}};
      return exchange(JSON.stringify(payload));
    });
    let work;
    if(live && action==='review'){
      // Only one merchant read at a time. Leave the worker available for P3
      // and check for a changed standard when the merchant reply arrives.
      work=reviewTail.then(async()=>{
        request.run=randomUUID();
        const prepared=await send({...request,action:'prepare'});
        if(prepared?.status!==200||prepared.data?.mode!==mode||!active())return unavailable;
        request.body=await live.collect(activity,request.run,res);
        if(!request.body&&live.connected?.()===false)
          return {status:503,data:{error:{code:'READER_DISCONNECTED'}}};
        return active()&&request.body?send(request):unavailable;
      });
      reviewTail=work.then(()=>undefined,()=>undefined);
    }else work=send(request);
    const result=await work.catch(()=>unavailable);
    if(!allowed()||!result)return refuse(403);
    if(superseded())return refuse(409);
    if(result.status===200&&result.data?.mode!==mode)return respond(unavailable);
    return respond(result);
  }
  return {mode,handle,live};
}
