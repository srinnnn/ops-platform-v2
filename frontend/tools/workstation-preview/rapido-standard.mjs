import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {realpath,stat} from 'node:fs/promises';
import {isAbsolute,relative} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const brand='842552234f8c9496f6c55ba2359ae221';
const root='/api/p3/v1/rapido/standard/';
const paths=new Map(['current','preview','confirm'].map(name=>[root+name,name]));
paths.set('/api/p4/v1/rapido/promotion-observation','review');
const maximum=2*1024*1024;
const unavailable={status:503,data:{error:{code:'STANDARD_UNAVAILABLE'}}};

// One startup packet from the local operator. There is no browser-facing ingestion endpoint.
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
  let init;
  try{
    const chunks=[];let size=0;
    for await(const chunk of process.stdin){
      if((size+=chunk.length)>32*1024*1024)throw Error();
      chunks.push(chunk);
    }
    const seed=Buffer.concat(chunks).toString('utf8').trim();
    if(!seed||/[\r\n]/.test(seed))throw Error();
    init=await exchange(seed);
    if(init.status!==200 || !['SAMPLE','LOCAL'].includes(init.data.mode))throw Error();
  }catch{
    worker.kill();
    throw Error('活动登记或读取证据不完整，未启动本地比对。');
  }
  return makeStandardService(init.data.mode,exchange);
}

export function makeStandardService(mode,exchange) {
  const sessions=new WeakMap();
  let tail=Promise.resolve();
  async function handle(req,res,url,json,{getAccess,origin,csrf}){
    const action=paths.get(url.pathname);
    if(!action)return false;
    const review=action==='review';
    const {session}=getAccess(brand);
    const allowed=()=>{
      const access=getAccess(brand);
      return session && access.session===session && !access.isAdmin && !access.signedOut && !access.denied &&
        access.apps.some(app=>app.active && !app.promotion_simulation && app.promotion_standard===mode &&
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
    const preview=action==='preview';
    if(req.method!=='POST'||url.search||req.headers['content-encoding']||
        req.headers['content-type']!==(preview?'application/octet-stream':'application/json'))return refuse(400);
    if(!sessions.has(session))sessions.set(session,randomUUID());
    const owner=sessions.get(session);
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
    const work=tail.then(()=>{
      if(!allowed()||res.destroyed||req.aborted)return null;
      return exchange(JSON.stringify({action,body,session:owner}));
    });
    tail=work.then(()=>undefined,()=>undefined);
    const result=await work.catch(()=>unavailable);
    if(!allowed()||!result)return refuse(403);
    if(result.status===200&&result.data?.mode!==mode)return respond(unavailable);
    return respond(result);
  }
  return {mode,handle};
}
