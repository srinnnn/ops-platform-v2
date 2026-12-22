import {readRituals,holdRitualsPage} from './rituals-reader.mjs';

export const ritualsScope = {
  brand_id: '6fda585d42e1e842fcdc26a34888c3be', application_id: 'rituals-price-audit'
};
export const ritualsSites = {
  permissions:['scripting'],
  origins:['https://weisas-admin.baozun.com/*','https://store.weixin.qq.com/*']
};

const check = ok => { if (!ok) throw Error('RITUALS_UNCONFIRMED'); };
const matches = (value, fields) => check(value && Object.entries(fields).every(([k,v])=>value[k]===v));
const hash = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b=>b.toString(16).padStart(2,'0')).join('');
}

// A catalogue is read-only and may be rebuilt after suspension. From the moment
// upload is journalled, consult the original receipt before any new read.
export async function ritualsTask({browser,job,owner,execution,lease,checkpoint,p4,event,stopProof,
    save,persist,now,signal,canonical,read=readRituals}) {
  matches(execution,ritualsScope);
  const tid=execution.task_id, path='rituals/tasks/'+tid+'/', original='tasks/'+tid+'/';
  check(/^[a-f0-9]{32}$/.test(tid) && job.rituals && !job.bape);
  const target={...execution, ...owner, chrome_rituals_price:true, tool:'rituals',
    operation:'price',shop_id:'sit-rituals-review'};
  const update=async patch=>{await save(patch);job={...job,...patch};};
  const revision=()=>job.runningRevision??1;
  const get=async (suffix,headers)=>{await checkpoint();return p4(path+suffix,undefined,headers);};
  const pause=async deniedPage=>{
    // Save the refusal and any wait period before a simultaneous cancellation
    // or interrupted heartbeat can prevent the waiting receipt.
    if(deniedPage)await update({deniedPage,phase:job.phase==='login'?'login':'waiting'});
    await checkpoint();
    if(job.phase==='login')return;
    if(job.phase!=='waiting')await update({phase:'waiting'});
    await event('WAITING_FOR_USER',revision()+1);
    await update({phase:'login',waitingRevision:revision()+1});
  };
  const running=async()=>{
    const n=job.waitingRevision+1;
    check(n===revision()+2);
    await event('RUNNING',n);
    await update({phase:'catalog',runningRevision:n,waitingRevision:null});
  };
  if(job.phase==='start'){
    await checkpoint();
    await event('RUNNING',revision());
    await update({phase:'catalog'});
  }
  if(job.phase==='resuming')await running();
  if(job.phase==='waiting'){
    await checkpoint();
    await event('WAITING_FOR_USER',revision()+1);
    await update({phase:'login',waitingRevision:revision()+1});
    return;
  }
  if(job.phase==='catalog'||job.phase==='login'){
    if(!await browser.permissions.contains(ritualsSites))return pause();
    // Never poll a denied page. A reload cannot shorten the server's waiting period.
    if(job.deniedPage){
      await checkpoint();
      for(const {tabId,documentId,channel,retryAt} of [job.deniedPage,job.deniedPage.otherPage].filter(Boolean)){
        if(retryAt&&Date.now()<retryAt)return;
        const tabs=await browser.tabs.query({url:ritualsSites.origins[channel==='mini_program'?0:1]});
        if(tabs.some(tab=>tab.id===tabId)){
          const frames=await browser.scripting.executeScript({target:{tabId,frameIds:[0]},world:'ISOLATED',func:()=>true});
          if(!frames?.[0]?.documentId||frames[0].documentId===documentId)return;
        }
      }
      await update({deniedPage:null});
    }
    let task;
    try{task=await get('input',{'X-P4-Rituals-Search':'batch-v2'});}
    catch(error){
      if(job.capture&&error.ritualsRecovery==='REVIEW_ALREADY_STARTED')return update({phase:'upload',closed:true});
      throw error;
    }
    matches(task,{...target,...lease,stop_proof_required:true,wechat_search:'batch-v2'});
    check(hash(task.standard_sha256)&&hash(task.confirmation_sha256));
    const standard=task.standard_sha256;
    const pin=await digest(canonical([standard,task.confirmation_sha256,task.channel_shops,task.codes]));
    if(job.pin)check(job.pin===pin&&job.standard===standard);
    else await update({pin,standard});
    let source;
    try{
      source=await read({browser,task,checkpoint,signal});
      await checkpoint();
      if(job.phase==='login'){
        await update({phase:'resuming'});
        await running();
      }
      await source.confirmProduct();
      const selection=await p4(path+'device-plan',source.index);
      matches(selection,{format:'rituals-source-fields-v1',task_id:tid,standard_sha256:standard});
      check(hash(selection.plan_sha256));
      const packet=await source.select(selection.fields);
      matches(packet,{task_id:tid,standard_sha256:standard});
      check(packet.captures?.length===2 && packet.captures[0].channel==='mini_program' &&
        packet.captures[1].channel==='wechat_shop');
      await source.dispose();
      const capture=await digest(canonical(packet.captures));
      await checkpoint();
      if(!await browser.permissions.contains(ritualsSites))return pause();
      const previous={phase:job.phase,capture:job.capture??null,plan:job.plan??null,closed:job.closed??false};
      await update({phase:'upload',capture,plan:selection.plan_sha256,closed:true});
      // Only roll back the journal while we know no upload has been attempted.
      try{await source.confirmProduct();}
      catch(error){await update(previous);throw error;}
      const receipt=await p4(path+'device-captures',packet);
      matches(receipt,{task_id:tid,standard_sha256:standard,capture_sha256:capture});
      check(hash(receipt.result_sha256)&&typeof receipt.complete==='boolean');
      await update({phase:'review',result:receipt.result_sha256,complete:receipt.complete});
    }catch(error){
      if(!holdRitualsPage(error))signal.throwIfAborted();
      if(job.phase==='catalog'&&job.capture&&error.ritualsRecovery==='REVIEW_ALREADY_STARTED')
        return update({phase:'upload',closed:true});
      if(!['catalog','login'].includes(job.phase))throw error;
      if(holdRitualsPage(error)){
        const hold=({tabId,documentId,channel,code,retryAt,stage,issue})=>{
          check(Number.isInteger(tabId)&&documentId&&['mini_program','wechat_shop'].includes(channel));
          const page={tabId,documentId,channel,reason:code,retryAt:Number.isFinite(retryAt)?retryAt:null};
          if(channel==='wechat_shop'&&['products','details'].includes(stage)){
            page.stage=stage;
            if(['AUTH','FORBIDDEN','RATE','SERVICE','HTTP','TIMEOUT','NETWORK','FORMAT','BUSINESS'].includes(issue))
              page.issue=issue;
          }
          return page;
        };
        return pause({...hold(error),otherPage:error.otherPage?hold(error.otherPage):null});
      }else if(!['LOGIN','SHOP','PERMISSION'].includes(error.code))throw error;
      return pause();
    }finally{await source?.dispose();}
  }
  check(job.closed===true&&hash(job.capture)&&hash(job.standard));
  if(job.phase==='upload'||job.phase==='review'){
    check(hash(job.plan));
    let result;
    try{result=await get('collector-result',{'X-P4-Rituals-Plan':job.plan});}
    catch(error){
      // Only Core's matching plan with no reservation permits a new read.
      // Preserve the old digest in case an in-flight POST wins the race.
      if(job.phase==='upload'&&error.ritualsRecovery==='RITUALS_CAPTURE_NOT_RECEIVED')
        return update({phase:'catalog',closed:false});
      throw error;
    }
    matches(result,{...target,...lease,standard_sha256:job.standard,capture_sha256:job.capture});
    const fact=result.review_result,archive=result.file_archive;
    matches(fact,{producer:'FUNCTIONS',standard_sha256:job.standard,capture_sha256:job.capture});
    check(hash(fact.result_sha256)&&typeof fact.complete==='boolean'&&
      (!job.result||(fact.result_sha256===job.result&&fact.complete===job.complete))&&
      ['COMPLETED','INCOMPLETE'].includes(result.state)&&
      ['PASS','FAIL','INCOMPLETE'].includes(fact.outcome)&&(fact.outcome!=='PASS'||fact.complete)&&
      result.result?.outcome===fact.outcome&&result.result.complete===fact.complete);
    check(archive?.state==='VERIFIED'&&archive.output?.state==='VERIFIED'&&archive.output.files?.length===1);
    const [file]=archive.output.files;
    check(file?.file_id&&hash(file.sha256)&&Number.isSafeInteger(file.size)&&file.size>0);
    const run=(await digest(canonical([tid,fact.result_sha256,file.file_id,file.sha256,file.size]))).slice(0,32);
    check(run===result.local_run_id);
    await checkpoint();
    const issued=await p4(original+'stop-credential',job.verifier);
    const proof=await stopProof(issued,{...execution,...lease,store_id:target.shop_id,input_sha256:job.standard},run,now);
    await update({phase:'proof',proof});
  }
  if(job.phase==='proof'){
    await checkpoint();
    const ack=await p4(original+'stop-proof',job.proof);
    matches(ack,{task_id:tid,execution_id:execution.execution_id,
      proof_sha256:await digest(canonical(job.proof)),state:'RECORDED'});
    await update({phase:'finish',index:2});
  }
  check(job.phase==='finish'&&[2,3,4].includes(job.index));
  for(let i=job.index;i<=4;i++){
    if(i<4)await checkpoint();
    await event(['UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED'][i-2],revision()+i-1);
    if(i<4)await update({index:i+1});
  }
  await persist(null);
  return 'completed';
}
