import {validatePriceContext} from './weisas-price.mjs';
import {submitCatalogForm} from './catalog-submit.mjs';
import {catalogBaseline, catalogRecord, verifyCatalogContract} from './catalog-history.mjs';
import {verifyCatalogArchive} from './catalog-archive.mjs';

const check = (ok, reason) => { if (!ok) throw Error('CATALOG_' + reason); };
const numeric = x => typeof x === 'string' && /^[1-9]\d{0,29}$/.test(x);
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const positive = n => Number.isSafeInteger(n) && n > 0;
const stamp = x => typeof x === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(x) ? Date.parse(x) : NaN;

export function verifyCatalogReceipt(task, receipt, captureSha256) {
  const archive=receipt?.file_archive, input=archive?.inputs, out=archive?.output;
  check(archive?.state==='VERIFIED' && input?.state==='VERIFIED' &&
    Array.isArray(input.files) && input.files.length===1 && digest(task.standard_sha256) &&
    input.files[0]?.sha256===task.standard_sha256 && typeof input.files[0].file_id==='string' &&
    input.files[0].file_id.trim(), 'RECEIPT');
  check(receipt?.task_id === task.task_id && receipt.execution_id === task.execution_id &&
    digest(captureSha256) && receipt.capture_sha256 === captureSha256 &&
    receipt.result_id === task.task_id && digest(receipt.result_sha256) && digest(receipt.output_sha256) &&
    out?.state === 'VERIFIED' && Array.isArray(out.files) && out.files.length === 1 &&
    typeof out.files[0]?.file_id === 'string' && out.files[0].file_id.trim() &&
    out.files[0].sha256 === receipt.output_sha256, 'RECEIPT');
  return {state:'archived', result_id:receipt.result_id, result_sha256:receipt.result_sha256,
    capture_sha256:receipt.capture_sha256};
}

// No live merchant or device transport is registered. The worker must supply
// a per-order approval, a trusted contract and atomic journal transitions.
// A click or timeout never establishes ownership. Only acknowledged submissions may bind history.
const active=new WeakMap();
export async function catalogStep(params) {
  const {journal,context}=params, key=context?.task_id;
  const running=active.get(journal)??new Set();
  check(!running.has(key),'CONCURRENT');
  active.set(journal,running);
  running.add(key);
  try {return await advanceCatalog(params);}
  finally {running.delete(key);}
}

async function advanceCatalog({context, approval, contract: input, evidence, merchant, checkpoint, journal, upload, now=Date.now}) {
  const task=structuredClone(context);
  const scope=validatePriceContext(task);
  const {task_id,execution_id,brand,shop_id,store_name}=scope;
  check(approval?.confirmed===true &&
    Object.entries(scope).every(([k,v])=>approval[k]===v), 'CONFIRMATION');
  const contract=await verifyCatalogContract(task,input,evidence);
  const key=task_id;
  let state=await journal.get(key);
  const requireCurrent=async()=>{
    check(await checkpoint({...scope})===true &&
      Object.entries(scope).every(([k,v])=>context[k]===v),'INACTIVE');
  };
  const guard=async()=>{
    await requireCurrent();
    const identity=await merchant.identity();
    // A shop lookup can outlive the employee session or task authorization.
    await requireCurrent();
    check(identity?.store_id===shop_id && identity.store_name===store_name && numeric(identity.operator_id) &&
      identity.operator_id===contract.operator && (!state || state.intent.operator_id===identity.operator_id), 'IDENTITY');
    return identity.operator_id;
  };
  async function save(next) {
    check(await journal.advance(key,state?.phase??null,structuredClone(next))===true,'CONCURRENT');
    state=next;
  }
  if (state) {
    const {intent}=state;
    check(Object.entries(scope).every(([k,v])=>state.scope?.[k]===v) && state.evidence===contract.evidence &&
      intent?.contract_version===contract.version && intent.operator_id===contract.operator &&
      intent.run_id===task_id && intent.store_id===shop_id && intent.store_name===store_name &&
      intent.brand_code===brand && intent.container_format==='ZIP' && intent.exclusive_operator===true,'SCOPE');
    if (state.phase==='submitting') return {state:'verify-submission'};
    if (state.phase==='archived') {
      await requireCurrent();
      const {result,sha256}=state;
      if (result?.state!=='archived' || result.result_id!==task_id || !digest(result.result_sha256) ||
          !digest(sha256) || result.capture_sha256!==sha256) return {state:'verify-upload'};
      return result;
    }
    if (state.phase==='uploading') return {state:'verify-upload'};
    check(['submitted','bound','downloading'].includes(state.phase) &&
      (state.phase==='submitted' ? !state.bound :
        numeric(state.bound?.id) && Number.isFinite(stamp(state.bound.createTime))) &&
      (state.phase!=='downloading' || typeof state.bound.fileName==='string'),'STATE');
  } else {
    const operator_id=await guard();
    const {selling,warehouse,skus,complete}=await merchant.inventory();
    const products=selling+warehouse;
    check(complete===true && [selling,warehouse].every(n=>Number.isSafeInteger(n) && n>=0) &&
      positive(products) && products<=200000 && positive(skus) && skus<=2000000,'INVENTORY');
    await guard();
    const history=await merchant.history();
    await guard();
    const submitted=now();
    const baseline_ids=catalogBaseline(history,shop_id,operator_id,submitted);
    const intent={run_id:task_id,brand_code:brand,store_name,store_id:shop_id,operator_id,
      submitted_after:new Date(submitted).toISOString(),expected_products:products,expected_skus:skus,
      expected_parts:Math.ceil(products/10000),baseline_ids,contract_version:contract.version,
      container_format:'ZIP',exclusive_operator:true};
    // Reserve space for the bounded filename, hashes, timestamps and envelope.
    check(JSON.stringify(intent).length<=65536-1024,'INVENTORY');
    await save({phase:'submitting',scope,intent,evidence:contract.evidence});
    await guard();
    const ack=await merchant.submit(submitCatalogForm,structuredClone(intent));
    const body=ack?.body;
    check(ack?.clicked===true && ack.status===200 && [100010,'100010'].includes(body?.statusCode) &&
      body.msg==='success' && (body.rid==null || typeof body.rid==='string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(body.rid)),
      'UNCONFIRMED');
    await save({...state,phase:'submitted'});
  }
  await guard();
  const history=await merchant.history();
  const {intent}=state;
  const row=catalogRecord(history,intent,contract,state.bound);
  await guard();
  if (!row) return {state:'verify-export'};
  const ownershipKey=['export',intent.store_id,intent.operator_id,row.id].join(':');
  const owner=await journal.get(ownershipKey);
  if (!owner) {
    check(await journal.advance(ownershipKey,null,{phase:'reserved',task_id,execution_id})===true,'CONCURRENT');
  } else {
    check(owner.task_id===task_id && owner.execution_id===execution_id,'OTHER_TASK');
  }
  if (!state.bound) await save({...state,phase:'bound',bound:{id:row.id,createTime:row.createTime}});
  if (state.phase==='downloading') {
    check(row.state==='ready' && state.bound.fileName===row.fileName,'CHANGED');
  } else {
    if (row.state==='pending') return {state:'waiting'};
    // An interrupted transfer can resume only the same bound export and name.
    await save({...state,phase:'downloading',bound:{...state.bound,fileName:row.fileName}});
  }
  await guard();
  const file=await merchant.download(row.id,row.fileName);
  const downloaded=now();
  check(file?.id===row.id && file.name===row.fileName && file.complete===true &&
    file.bytes instanceof Uint8Array && file.bytes.length>0 && file.bytes.length<=10*1024*1024 &&
    file.workbookCount===intent.expected_parts && downloaded>=Math.max(stamp(row.createTime),stamp(intent.submitted_after)), 'FILE');
  const bytes=new Uint8Array(file.bytes);
  const parts=await verifyCatalogArchive(bytes,intent.expected_parts);
  await guard();
  const current=catalogRecord(await merchant.history(),intent,contract,state.bound);
  check(current?.state==='ready' && current.fileName===row.fileName,'CHANGED');
  const form=new FormData();
  const blob=new Blob([bytes],{type:'application/zip'});
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())),
    value=>value.toString(16).padStart(2,'0')).join('');
  const metadata={intent,collection_complete:true,file:{task_id:row.id,file_name:row.fileName,sha256:hash,
    size:blob.size,created_at:row.createTime,downloaded_at:new Date(downloaded).toISOString(),workbook_count:parts}};
  form.append('file',blob,'capture.zip');
  const facts=JSON.stringify(metadata);
  check(facts.length<=65536,'FILE');
  form.append('metadata',facts);
  await guard();
  await save({...state,phase:'uploading',sha256:hash});
  await guard();
  const receipt=await upload('/api/p4/v1/tasks/'+task_id+'/'+task.tool+'-capture',form);
  await requireCurrent();
  const result=verifyCatalogReceipt(task,receipt,hash);
  await save({...state,phase:'archived',result});
  await requireCurrent();
  return result;
}
