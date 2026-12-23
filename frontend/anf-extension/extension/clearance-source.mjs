import {clearanceJournal,readClearanceJournal} from './clearance-journal.mjs';
import {captureClearanceSources} from './clearance-source-reader.mjs';

const id=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const stable=value=>{
  if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
  if(value && typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';
  return JSON.stringify(value);
};

// Source collection has its own Core authorization lifecycle before a P3
// task exists. No Pioneer write operations are accepted by this coordinator.
export function clearanceSource({openAdapter,journal=clearanceJournal,readJournal=readClearanceJournal}={}) {
  return async ({trigger,identity,request,signal,now})=>{
    const expectedShop=trigger.brand_id==='e4df136a99874a164cf5910e8f8921c9'?'ANF0S01':
      trigger.brand_id==='ac21743329a6a4f80f7be4438c19c5ef'?'HCO0S01':null;
    if (!expectedShop || !id(trigger.collection_id)) return {state:'unavailable'};
    const scope={employee_id:identity.employee_id,device_id:identity.resource_id,device_generation:identity.resource_generation,
      execution_id:trigger.collection_id,kind:'source'};
    signal.throwIfAborted();
    if((await readJournal(scope)).length) return {state:'unknown'};
    if(typeof openAdapter!=='function')return {state:'unavailable'};
    const adapter=await openAdapter({trigger,signal});
    if(!adapter || typeof adapter.observeShop!=='function' ||
      typeof adapter.query!=='function' && typeof adapter.capture!=='function' ||
      typeof adapter.close!=='function') return {state:'unavailable'};
    let started=false,closed=false;
    try {
      const observed=await adapter.observeShop();
      signal.throwIfAborted();
      if(observed?.shop_id!==expectedShop || !id(observed.document_id) || !Number.isSafeInteger(observed.tab_id) || observed.tab_id<0)
        return {state:'unavailable'};
      const log=journal(scope);
      await log.start({state:'CLAIM_PENDING',collection_id:trigger.collection_id,brand_id:trigger.brand_id});started=true;
      signal.throwIfAborted();
      const claim=await request('claim');
      function valid(row,state,prior) {
        const fields=['brand_id','category_date','collection_id','employee_id','expires_at','gender','resource_generation','resource_id','shop_id','state'];
        const day=typeof row?.category_date==='string' && /^\d{4}-\d{2}-\d{2}$/.test(row.category_date)
          ? new Date(row.category_date+'T00:00:00Z') : new Date(NaN);
        if(!row || Object.keys(row).sort().join(',')!==[...fields,...(state==='COMPLETED'?['snapshot']:[])].sort().join(',') ||
          row.state!==state || row.collection_id!==trigger.collection_id || row.brand_id!==trigger.brand_id ||
          row.employee_id!==identity.employee_id || row.resource_id!==identity.resource_id ||
          row.resource_generation!==identity.resource_generation || row.shop_id!==expectedShop ||
          !['男','女'].includes(row.gender) || !Number.isFinite(day.getTime()) || day.getUTCFullYear()<1 ||
          day.toISOString().slice(0,10)!==row.category_date ||
          !Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at)<=now()) throw Error('CLEARANCE_SOURCE_SCOPE_INVALID');
        const binding=Object.fromEntries(fields.filter(k=>k!=='state').map(k=>[k,row[k]]));
        if(prior && stable(binding)!==stable(prior))throw Error('CLEARANCE_SOURCE_SCOPE_CHANGED');
        return binding;
      }
      const binding=valid(claim,'RUNNING');
      await log.write({state:'CLAIMED',collection_id:trigger.collection_id});
      async function check() {
        signal.throwIfAborted();
        valid(await request('check'),'RUNNING',binding);
        const current=await adapter.observeShop();
        signal.throwIfAborted();
        if(current?.shop_id!==observed.shop_id || current.tab_id!==observed.tab_id || current.document_id!==observed.document_id)
          throw Error('CLEARANCE_SOURCE_SHOP_CHANGED');
      }
      await check();
      const snapshot=typeof adapter.query==='function' ? await captureClearanceSources({
        scope:{brand_id:binding.brand_id,channel:binding.shop_id==='ANF0S01'?'unex2':'hco',gender:binding.gender},
        query:(...args)=>adapter.query(...args),check,now:()=>new Date(now())
      }) : await adapter.capture(binding,check);
      await check();
      if (!snapshot || snapshot.brand_id!==trigger.brand_id || !Array.isArray(snapshot.categories)) throw Error('CLEARANCE_SOURCE_INVALID');
      await adapter.close();closed=true;
      signal.throwIfAborted();
      valid(await request('check'),'RUNNING',binding);
      await log.write({state:'COMPLETE_PENDING',collection_id:trigger.collection_id});
      signal.throwIfAborted();
      const receipt=await request('complete',snapshot);
      valid(receipt,'COMPLETED',binding);
      if(stable(receipt.snapshot)!==stable(snapshot))throw Error('CLEARANCE_SOURCE_RECEIPT_INVALID');
      signal.throwIfAborted();
      await log.write({state:'RECEIPT',collection_id:trigger.collection_id});
      return {state:'completed'};
    } catch {return {state:started?'unknown':'unavailable'};}
    finally {if(!closed)await Promise.resolve().then(()=>adapter.close()).catch(()=>{});}
  };
}
