import {openBape} from './bape-page.mjs';
import {catalogBaseline,catalogRecord} from './catalog-history.mjs';
import {verifyBapeArchive} from './catalog-archive.mjs';
import {verifyCatalogReceipt} from './catalog-receipt.mjs';

export const bapeScope={brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification'};
const shop='22', store='Bape商城', version='BAPE_STORE22_V1';
const contract={eventType:'102',windowSeconds:120};
const check=ok=>{if(!ok)throw Error('BAPE_UNCONFIRMED');};
const match=(record,expected)=>check(record&&Object.keys(expected).every(k=>record[k]===expected[k]));
const digest=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
  typeof value==='string'?new TextEncoder().encode(value):value)),v=>v.toString(16).padStart(2,'0')).join('');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// Large downloads and server-side workbook processing can each exceed a lease
// heartbeat. Wait for any in-flight renewal before accepting a response.
async function transfer(checkpoint, operation) {
  await checkpoint();
  let renewal, failure;
  const timer=setInterval(()=>{
    if(!renewal&&!failure)renewal=checkpoint().catch(error=>{failure=error;}).finally(()=>{renewal=null;});
  },10000);
  try{return await operation(async()=>{
    if(renewal)await renewal;
    if(failure)throw failure;
  });}
  finally{
    clearInterval(timer);
    await renewal;
    if(failure)throw failure;
    await checkpoint();
  }
}

export async function bapeTask({browser,job,owner,execution,lease,checkpoint,p4,event,stopProof,
    save,persist,now,signal,canonical,openMerchant=openBape}) {
  match(execution,bapeScope);
  const tid=execution.task_id,path='tasks/'+tid+'/';
  const update=async patch=>{await save(patch);job={...job,...patch};};
  const request=(suffix,body,headers)=>p4(path+suffix,body,headers);
  const revision=()=>job.runningRevision??1;
  const bound={binding_id:owner.binding_id,binding_generation:owner.binding_generation};
  const input=async()=>{
    await checkpoint();
    const task=await request('input');
    match(task,{...execution,...bound,employee_id:owner.employee_id,tool:'bape',operation:'price_review',
      shop_id:shop,store_name:store,contract_version:version,chrome_bape_price:true,export_confirmed:true,stop_proof_required:true});
    const files=task.file_archive?.inputs;
    check(/^[a-f0-9]{64}$/.test(task.standard_sha256)&&(!job.standard||job.standard===task.standard_sha256)&&
      files?.state==='VERIFIED'&&files.files?.length===1&&files.files[0].sha256===task.standard_sha256);
    if(task.bape_export_started){
      check(job.intent && task.bape_inventory_sha256===job.counts.sha256 &&
        (task.bape_snapshot_sha256===undefined||task.bape_snapshot_sha256===await digest(canonical(job.counts))) &&
        task.bape_intent_sha256===await digest(canonical(job.intent)));
    }else check(task.bape_export_started===false&&(!job.intent||job.phase==='registering'||job.resume==='registering'));
    return task;
  };
  async function failureHeaders(){
    if(!job.rejection)return;
    const {reason,after}=job.rejection;
    check(['INVENTORY_CHANGED','CAPTURE_REJECTED'].includes(reason)&&job.closed===true&&
      job.bound?.id===job.file?.task_id&&/^[1-9]\d{0,29}$/.test(job.bound?.id)&&
      /^[a-f0-9]{64}$/.test(job.capture)&&job.file.sha256===job.capture&&job.intent?.run_id===tid&&
      !job.noExport&&!job.notSentIntent&&!job.waitingRevision);
    if(reason==='INVENTORY_CHANGED')
      check(/^[a-f0-9]{64}$/.test(after)&&after!==await digest(canonical(job.counts)));
    else check(!after);
    return {'X-P4-Bape-Failure':reason,'X-P4-Bape-Intent':await digest(canonical(job.intent)),
      'X-P4-Bape-Capture':job.capture,'X-P4-Bape-Export-Id':job.bound.id,
      ...(after?{'X-P4-Bape-Snapshot':after,'X-P4-Bape-Created-At':job.file.created_at,
        'X-P4-Bape-Downloaded-At':job.file.downloaded_at}:{})};
  }
  async function sign(noExport){
    await checkpoint();
    const extra=job.notSentIntent?{'X-P4-Not-Sent-Intent':job.notSentIntent}:{};
    const key=await request('stop-credential',job.verifier,noExport?{'X-P4-No-Export':'true',...extra}:await failureHeaders());
    const proof=await stopProof(key,{...execution,...lease,store_id:shop,input_sha256:job.standard},tid,now,noExport);
    await update({closed:true,phase:'proof',proof,noExport});
  }
  async function accept(receipt){
    match(receipt,{...execution,...bound,local_run_id:tid});
    verifyCatalogReceipt({...execution,standard_sha256:job.standard},receipt,job.capture);
    await update({phase:'archived',closed:true});
  }
  async function read(){
    const task=await input();
    if(job.phase==='start'){
      await event('RUNNING',revision());
      await update({phase:'catalog',standard:task.standard_sha256});
    }
    if(job.phase==='login'&&!job.waitingRevision){
      await event('WAITING_FOR_USER',revision()+1);
      await update({waitingRevision:revision()+1});
    }
    // Only a pre-call journal entry, or the page's explicit pre-call refusal,
    // can enter this path. An interrupted submit is never proof of no export.
    const preSubmit=job.phase==='registering'||job.phase==='expiredIntent'||
      job.phase==='login'&&job.resume==='registering';
    const expired=preSubmit&&now()-Date.parse(job.intent?.submitted_after)>=contract.windowSeconds*1000;
    if(expired){
      check(job.intent&&!job.bound&&!job.candidate&&!job.capture&&!job.file&&!job.proof);
      if(job.waitingRevision){
        check(job.waitingRevision===revision()+1);
        await event('RUNNING',job.waitingRevision+1);
      }
      await update({phase:'noExport',runningRevision:job.waitingRevision?job.waitingRevision+1:revision(),
        waitingRevision:null,notSentIntent:task.bape_export_started?task.bape_intent_sha256:null});
      return;
    }
    const site=await openMerchant(browser,signal,job.intent?.operator_id??job.operator);
    const inventory=()=>transfer(checkpoint,guard=>site.inventory(guard));
    if(job.phase==='login'){
      check(job.waitingRevision===revision()+1);
      await checkpoint();
      await event('RUNNING',job.waitingRevision+1);
      await update({phase:job.resume,runningRevision:job.waitingRevision+1,waitingRevision:null});
    }
    if(job.phase==='catalog'){
      check(!task.bape_export_started && !job.intent && /^[1-9]\d{0,29}$/.test(site.operator));
      await update({operator:site.operator});
      const counts=await inventory();
      const nums=[counts.selling.count,counts.warehouse.count,counts.skus.count];
      const products=nums[0]+nums[1];
      if(!nums.every(n=>Number.isSafeInteger(n)&&n>=0)||products<1||products>200000||nums[2]<1||nums[2]>2000000){
        await update({phase:'noExport'});
        return;
      }
      await checkpoint();
      const history=await site.history(now()-5000);
      const submitted=now();
      const intent={run_id:tid,brand_code:'BAPE',store_name:store,store_id:shop,operator_id:site.operator,
        submitted_after:new Date(submitted).toISOString(),expected_products:products,expected_skus:nums[2],
        expected_parts:Math.ceil(products/10000),baseline_ids:catalogBaseline(history,shop,site.operator,submitted,5000),
        contract_version:version,container_format:'ZIP',exclusive_operator:true};
      check(Number.isSafeInteger(task.progress_revision)&&task.progress_revision>=0);
      await update({phase:'registering',intent,counts,progress:task.progress_revision+1});
    }
    if(job.phase==='registering'){
      if(!task.bape_export_started){
        const snapshot=await digest(canonical(job.counts));
        const progress=await request('progress',{revision:job.progress,status:'RUNNING',bape_export_started:true,
          bape_intent:job.intent,bape_inventory_sha256:job.counts.sha256,bape_snapshot_sha256:snapshot});
        match(progress,{revision:job.progress,status:'RUNNING',bape_export_started:true,
          bape_intent_sha256:await digest(canonical(job.intent)),bape_inventory_sha256:job.counts.sha256,bape_snapshot_sha256:snapshot});
      }
      await checkpoint();
      check(Number.isFinite(Date.parse(job.intent.submitted_after)));
      if(now()-Date.parse(job.intent.submitted_after)>=contract.windowSeconds*1000){
        await update({phase:'expiredIntent'});
        return;
      }
      // A suspension or unknown response after this point cannot cause a second POST.
      await update({phase:'submitting'});
      check((await site.submit()).ok===true);
      await update({phase:'exporting'});
    }
    const {intent}=job;
    const cutoff=Date.parse(intent.submitted_after)-5000;
    const find=async()=>catalogRecord(await site.history(cutoff),intent,contract,job.bound);
    if(job.phase==='submitting'){
      // No acknowledgement. Keep even an apparent match for reconciliation only.
      const candidate=await find();
      await update({phase:'unconfirmed',candidate:candidate?.id});
      return;
    }
    check(['exporting','downloading'].includes(job.phase));
    let record;
    for(let attempt=0;attempt<5;attempt++){
      await checkpoint();
      record=await find();
      if(record&&!job.bound)await update({bound:{id:record.id,createTime:record.createTime}});
      if(record?.state==='ready')break;
      if(attempt===4)return;
      await pause(3000);
    }
    if(job.fileName)check(job.fileName===record.fileName);
    await update({phase:'downloading',fileName:record.fileName});
    const bytes=await transfer(checkpoint,()=>site.download(record.id));
    const downloaded=now();
    const parts=await verifyBapeArchive(bytes,intent.expected_parts);
    const capture=await digest(bytes);
    check(downloaded>=Math.max(Date.parse(record.createTime),Date.parse(intent.submitted_after)));
    match(await find(),record);
    if(job.capture)check(job.capture===capture&&job.file?.size===bytes.length&&job.file?.task_id===record.id);
    const file=job.file??{task_id:record.id,file_name:record.fileName,sha256:capture,size:bytes.length,
      created_at:new Date(record.createTime).toISOString(),downloaded_at:new Date(downloaded).toISOString(),workbook_count:parts};
    const after=canonical(await inventory());
    if(after!==canonical(job.counts)){
      // A previous upload may already be committed. Never turn a lost receipt
      // into an inventory failure on a subsequent read.
      if(job.capture){await update({phase:'upload',closed:true,uploadDeclined:true});return;}
      await update({phase:'changed',closed:true,file,capture,
        rejection:{reason:'INVENTORY_CHANGED',after:await digest(after)}});
      return;
    }
    const metadata=JSON.stringify({intent,file,collection_complete:true});
    check(metadata.length<=65536);
    const form=new FormData();
    form.append('file',new Blob([bytes],{type:'application/zip'}),'capture.zip');
    form.append('metadata',metadata);
    await checkpoint();
    await update({phase:'upload',file,capture,closed:true});
    await accept(await transfer(checkpoint,async()=>{
      try{return await request('bape-capture',form);}
      catch(error){
        // Persist the gateway decision before the final lease check can fail.
        if([413,422].includes(error.status))await update({uploadDeclined:true});
        throw error;
      }
    }));
  }
  if(['start','catalog','login','registering','expiredIntent','submitting','exporting','downloading'].includes(job.phase)){
    try{await read();}
    catch(error){
      // Only the original order readback can establish a durable rejection.
      if(job.phase==='upload'&&job.uploadDeclined)return;
      // A completed but incomplete export needs reconciliation. Freeze the
      // original before reporting the wait. This is not a server rejection.
      if(job.phase==='submitting'&&error.message==='CATALOG_INCOMPLETE'){
        await update({phase:'unconfirmed'});
      }else if(['exporting','downloading'].includes(job.phase)&&
          ['CATALOG_INCOMPLETE','CATALOG_ARCHIVE','BAPE_SIZE','BAPE_CHANGED','BAPE_DUPLICATE'].includes(error.message)){
        await update({phase:'rejected',closed:true});
      }else{
        const notSent=job.phase==='submitting'&&error.message==='BAPE_NOT_SENT';
        if((!notSent&&error.message!=='BAPE_LOGIN')||signal.aborted)throw error;
        if(job.phase!=='login'){
          await update({resume:notSent?'registering':job.phase,phase:'login'});
          await checkpoint();
          await event('WAITING_FOR_USER',revision()+1);
          await update({waitingRevision:revision()+1});
        }
        return;
      }
    }
  }else if(job.phase==='upload'){
    await checkpoint();
    try{await accept(await request('bape-result'));}
    catch(error){
      if(error.captureRejected && job.bound?.id && job.file?.task_id===job.bound.id && job.capture){
        await update({phase:'rejected',closed:true,rejection:{reason:'CAPTURE_REJECTED'}});
      }else if([413,422].includes(error.status)||job.uploadDeclined&&error.retryCapture)return update({phase:'rejected'});
      else if(!error.retryCapture)throw error;
      // Only a server-confirmed missing original or missing archive may
      // re-enter the download stage. Reuse the exact frozen metadata.
      if(error.retryCapture&&!job.rejection)await update({phase:'downloading',closed:false});
    }
  }
  if(job.rejection&&['rejected','changed'].includes(job.phase)){
    await sign(false);
  }else if(['unconfirmed','rejected','changed'].includes(job.phase)){
    if(!job.waitingRevision){
      await checkpoint();
      await event('WAITING_FOR_USER',revision()+1);
      await update({waitingRevision:revision()+1});
    }
    return;
  }
  if(job.phase==='noExport'||job.phase==='archived')await sign(job.phase==='noExport');
  if(job.phase==='proof'){
    await checkpoint();
    const ack=await request('stop-proof',job.proof,job.notSentIntent?{'X-P4-Not-Sent-Intent':job.notSentIntent}:await failureHeaders());
    match(ack,{task_id:tid,execution_id:execution.execution_id,proof_sha256:await digest(canonical(job.proof)),state:'RECORDED'});
    await update({phase:'finish',index:0});
  }
  if(job.phase!=='finish')return;
  check(job.closed===true);
  const events=job.noExport||job.rejection?['FAILED']:['UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED'];
  check(Number.isInteger(job.index)&&job.index>=0&&job.index<events.length);
  for(let i=job.index;i<events.length;i++){
    if(i<events.length-1)await checkpoint();
    await event(events[i],revision()+i+1);
    if(i<events.length-1)await update({index:i+1});
  }
  await persist(null);
  return job.noExport?'noExport':job.rejection?'exportRejected':'completed';
}
