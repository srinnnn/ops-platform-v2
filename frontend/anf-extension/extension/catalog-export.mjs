import {validatePriceContext} from './weisas-price.mjs';
import {submitCatalogForm} from './catalog-submit.mjs';

const check = (ok, reason) => { if (!ok) throw Error('CATALOG_' + reason); };
const numeric = x => typeof x === 'string' && /^[1-9]\d{0,29}$/.test(x);
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const positive = n => Number.isSafeInteger(n) && n > 0;
const stamp = x => typeof x === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(x) ? Date.parse(x) : NaN;

export function verifyCatalogReceipt(task, receipt) {
  const archive=receipt?.file_archive, input=archive?.inputs, out=archive?.output;
  check(archive?.state==='VERIFIED' && input?.state==='VERIFIED' &&
    Array.isArray(input.files) && input.files.length===1 && digest(task.standard_sha256) &&
    input.files[0]?.sha256===task.standard_sha256 && typeof input.files[0].file_id==='string' &&
    input.files[0].file_id.trim(), 'RECEIPT');
  check(receipt?.task_id === task.task_id && receipt.execution_id === task.execution_id &&
    receipt.result_id === task.task_id && digest(receipt.result_sha256) && digest(receipt.output_sha256) &&
    out?.state === 'VERIFIED' && Array.isArray(out.files) && out.files.length === 1 &&
    typeof out.files[0]?.file_id === 'string' && out.files[0].file_id.trim() &&
    out.files[0].sha256 === receipt.output_sha256, 'RECEIPT');
  return {state:'archived', result_id:receipt.result_id, result_sha256:receipt.result_sha256};
}

function matchRecord(rows, intent, contract, bound) {
  const start = stamp(intent.submitted_after);
  const candidates = [];
  for (const r of rows) {
    if (intent.baseline_ids.includes(r.id)) continue;
    check(numeric(r.id) && numeric(r.storeId) && numeric(r.userId) && Number.isFinite(stamp(r.createTime)), 'HISTORY');
    if (r.storeId !== intent.store_id || r.userId !== intent.operator_id ||
        stamp(r.createTime) < start - 2000 || stamp(r.createTime) > start + 1000*contract.windowSeconds) continue;
    const q = r.queryContent;
    check(r.eventType === contract.eventType && q?.storeId === intent.store_id && q.type === 2 &&
      Object.keys(q).every(k=>['storeId','type','page','pageSize','pageOrders'].includes(k)), 'AMBIGUOUS');
    candidates.push(r);
  }
  check(candidates.length <= 1, 'AMBIGUOUS');
  const [r]=candidates;
  if (bound) check(r?.id === bound.id && r.createTime === bound.createTime, 'CHANGED');
  return r;
}

// No live merchant or device transport is registered. The worker must supply
// a per-order approval, a trusted contract and atomic journal transitions.
// A click or timeout never establishes ownership. Only acknowledged submissions may bind history.
export async function catalogStep({context, approval, contract, merchant, checkpoint, journal, upload, now=Date.now}) {
  const task=structuredClone(context);
  validatePriceContext(task);
  const {task_id,execution_id,brand,shop_id,employee_id,store_name,standard_sha256,brand_id,application_id}=task;
  const scope={task_id,execution_id,brand,shop_id,employee_id,store_name,standard_sha256,brand_id,application_id};
  check(typeof employee_id==='string' && employee_id.trim() && approval?.confirmed===true &&
    Object.entries(scope).every(([k,v])=>approval[k]===v), 'CONFIRMATION');
  check(contract?.brand===brand && contract.shop_id===shop_id && contract.store_name===store_name &&
    contract.exclusive===true && positive(contract.windowSeconds) && contract.windowSeconds<=120 &&
    typeof contract.version==='string' && contract.version.trim() && typeof contract.eventType==='string' &&
    contract.eventType.trim(), 'CONTRACT');
  const key=task_id;
  let state=await journal.get(key);
  const guard=async()=>{
    check(await checkpoint({...scope})===true,'INACTIVE');
    const identity=await merchant.identity();
    check(identity?.store_id===shop_id && identity.store_name===store_name && numeric(identity.operator_id) &&
      (!state || state.intent.operator_id===identity.operator_id), 'IDENTITY');
    return identity.operator_id;
  };
  async function save(next) {
    check(await journal.advance(key,state?.phase??null,structuredClone(next))===true,'CONCURRENT');
    state=next;
  }
  if (state) {
    check(Object.entries(scope).every(([k,v])=>state.scope[k]===v) && state.intent.contract_version===contract.version,'SCOPE');
    if (state.phase==='submitting') return {state:'verify-submission'};
    if (state.phase==='archived') return state.result;
    if (state.phase==='uploading') return {state:'verify-upload'};
    check(['submitted','bound'].includes(state.phase),'STATE');
  } else {
    const operator_id=await guard();
    const {products,skus,baseline,complete}=await merchant.inventory();
    check(complete===true && positive(products) && positive(skus) && Array.isArray(baseline) &&
      baseline.every(numeric) && new Set(baseline).size===baseline.length,'INVENTORY');
    const intent={run_id:task_id,brand_code:brand,store_name,store_id:shop_id,operator_id,
      submitted_after:new Date(now()).toISOString(),expected_products:products,expected_skus:skus,
      expected_parts:Math.ceil(products/10000),baseline_ids:[...baseline],contract_version:contract.version,
      container_format:'ZIP',exclusive_operator:true};
    await save({phase:'submitting',scope,intent});
    await guard();
    const ack=await merchant.submit(submitCatalogForm,structuredClone(intent));
    check(ack?.clicked===true && ack.statusCode==='100010' && ack.msg==='success','UNCONFIRMED');
    await save({...state,phase:'submitted'});
  }
  await guard();
  const history=await merchant.history();
  check(history?.complete===true && Array.isArray(history.rows),'HISTORY');
  const {intent}=state;
  const row=matchRecord(history.rows,intent,contract,state.bound);
  if (!row) return {state:'verify-export'};
  const ownershipKey=['export',intent.store_id,intent.operator_id,row.id].join(':');
  const owner=await journal.get(ownershipKey);
  if (!owner) {
    check(await journal.advance(ownershipKey,null,{phase:'reserved',task_id,execution_id})===true,'CONCURRENT');
  } else {
    check(owner.task_id===task_id && owner.execution_id===execution_id,'OTHER_TASK');
  }
  if (!state.bound) await save({...state,phase:'bound',bound:{id:row.id,createTime:row.createTime}});
  if (row.state==='pending') return {state:'waiting'};
  check(row.state==='ready' && row.successCount===intent.expected_products && row.failureCount===0 &&
    typeof row.fileName==='string' && /^[^/\\:\p{C}]{1,200}\.zip$/iu.test(row.fileName),'INCOMPLETE');
  await guard();
  const file=await merchant.download(row.id,row.fileName);
  const bytes=file.bytes;
  check(file.id===row.id && file.name===row.fileName && file.complete===true &&
    bytes instanceof Uint8Array && bytes.length>0 && bytes.length<=10*1024*1024 &&
    file.workbookCount===intent.expected_parts && now()>=Math.max(stamp(row.createTime),stamp(intent.submitted_after)), 'FILE');
  const form=new FormData();
  const blob=new Blob([bytes],{type:'application/zip'});
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())),
    value=>value.toString(16).padStart(2,'0')).join('');
  const metadata={intent,collection_complete:true,file:{task_id:row.id,file_name:file.name,sha256:hash,
    size:blob.size,created_at:row.createTime,downloaded_at:new Date(now()).toISOString(),workbook_count:file.workbookCount}};
  form.append('file',blob,'capture.zip');
  form.append('metadata',JSON.stringify(metadata));
  await guard();
  await save({...state,phase:'uploading',sha256:hash});
  await guard();
  const receipt=await upload('/api/p4/v1/tasks/'+task_id+'/'+task.tool+'-capture',form);
  const result=verifyCatalogReceipt(task,receipt);
  await save({...state,phase:'archived',result});
  return result;
}
