import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {handleConfigPreview} from './config-preview.mjs';

const brand='842552234f8c9496f6c55ba2359ae221';
const prefix='/api/p3/v1/brands/'+brand+'/rapido-promotion';
const base=prefix+'s';
const review='/api/p4/v1/rapido/promotion-reviews';
const routes=new Map([[prefix+'-previews','preview'],[base,'list'],[base+'/detail','detail'],[base+'/confirm','confirm'],[review,'review']]);
const unavailable={status:503,body:{error:{code:'UNAVAILABLE'}}};

function allowed(access,action,session) {
  if (access.signedOut || access.denied || access.session!==session) return false;
  const [module,id]=action==='review' ? ['P4','p4-rapido-review'] : ['P3','p3-rapido-promotion'];
  return access.apps.some(app=>app.module_id===module && app.application_id===id &&
    app.active && app.actions.includes('view') && (action==='preview' ||
      (!access.isAdmin && app.promotion_simulation===true && app.actions.includes('execute'))));
}

function startWorker() {
  const win=process.platform==='win32';
  return spawn(win?'py':'python3', [...(win?['-3']:[]),'-I','-B','-X','utf8',
    fileURLToPath(new URL('../../../functions/tests/rapido_workbench.py',import.meta.url))],
    {windowsHide:true,stdio:['pipe','pipe','inherit']});
}

// The pipe belongs to a single simulated employee. Keep the queue here so a
// revoked request can still be rejected before it reaches the Python worker.
export function createPromotionPreview(worker=startWorker()) {
  let stopped=false;
  let pending;
  let tail=Promise.resolve();
  function stop() {
    stopped=true;
    pending?.(unavailable);
    pending=undefined;
  }
  worker.once('error',stop);
  worker.once('exit',stop);
  worker.stdin.on('error',stop);
  createInterface({input:worker.stdout}).on('error',stop).on('close',stop).on('line',line=>{
    try {
      const result=JSON.parse(line);
      if (!Number.isInteger(result.status) || result.status<200 || result.status>599 || !result.body) return stop();
      pending?.(result);
      pending=undefined;
    } catch { stop(); }
  });
  async function handle(req,res,url,respond,{getAccess,csrf,origin}) {
    const action=routes.get(url.pathname);
    if (!action) return false;
    const json=(body,status)=>{
      if (!res.destroyed && !res.writableEnded) respond(body,status);
    };
    const access=getAccess(brand);
    const {session}=access;
    const authorized=()=>allowed(getAccess(brand),action,session);
    const deny=()=>json({error:{code:'PERMISSION_DENIED'}},getAccess(brand).signedOut?401:403);
    if (!allowed(access,action,session) || req.headers.origin!==origin || req.headers['x-csrf-token']!==csrf) {
      deny();
      return true;
    }
    if (action==='preview') {
      try {
        await handleConfigPreview(req,res,url,(body,status)=>{
          if (res.destroyed) return;
          const current=getAccess(brand);
          if (!allowed(current,action,session)) return deny();
          if (status===200 && body?.status==='PREVIEW_READY' && body.writes_performed===0 &&
              body.brand_id===brand && body.application_id==='p3-rapido-promotion' &&
              typeof body.standard_sha256==='string' && /^[0-9a-f]{64}$/.test(body.standard_sha256) &&
              allowed(access,'confirm',session) && allowed(current,'confirm',session)) session.add(body.standard_sha256);
          json(body,status);
        },access);
      } catch { json({error:{code:'INVALID_INPUT'}},400); }
      return true;
    }
    if (req.method!=='POST'||url.search||req.headers['content-type']!=='application/json') {
      json({error:{code:'INVALID_REQUEST'}},400);
      return true;
    }
    // A preview that completes during a slow upload cannot approve that request.
    const previewed=action==='confirm' ? new Set(session) : null;
    let size=0, body, input;
    const chunks=[];
    try {
      for await (const chunk of req) {
        size+=chunk.length;
        if (size>2*1024*1024) {json({error:{code:'REQUEST_TOO_LARGE'}},413);return true;}
        chunks.push(chunk);
      }
      body=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
      input=JSON.parse(body);
    } catch {json({error:{code:'INVALID_INPUT'}},400);return true;}
    if (!authorized()) {deny();return true;}
    if (previewed && !previewed.has(input?.standard_sha256)) {
      json({error:{code:'PREVIEW_CHANGED'}},409);
      return true;
    }
    const reply=tail.then(()=>{
      if (stopped) return unavailable;
      if (!authorized() || res.destroyed) return null;
      return new Promise(resolve=>{
        pending=resolve;
        // Preserve the original JSON so Python can reject duplicate fields.
        try { worker.stdin.write('{"action":"'+action+'","body":'+body.replaceAll('\n',' ').replaceAll('\r',' ')+'}\n'); }
        catch { stop(); }
      });
    });
    tail=reply.then(()=>undefined);
    const result=await reply;
    if (!result || !authorized()) deny();
    else json(result.body,result.status);
    return true;
  }
  return {handle,close:()=>worker.stdin.end()};
}
