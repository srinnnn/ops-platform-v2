// Local Core test fixture; credentials arrive on stdin and are never printed.
import {clearanceSource} from '../extension/clearance-source.mjs';
let input='';for await(const part of process.stdin)input+=part;
const settings=JSON.parse(input),origin=new URL(settings.origin);
if(origin.protocol!=='http:' || origin.hostname!=='127.0.0.1' || !origin.port || origin.username || origin.password ||
   origin.pathname!=='/' || origin.search || origin.hash)throw Error('local fixture only');
const path=origin.origin+'/api/core/v1/automation/resources/'+settings.resource_id+'/clearance-source-collection';
const calls=[],journal=[],events=[];
async function request(action,snapshot){
  const response=await fetch(path,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',
    Authorization:'Bearer '+settings.device_bearer},body:JSON.stringify({brand_id:settings.brand_id,
      collection_id:settings.collection_id,action,...(snapshot?{snapshot}:{})})});
  if(!response.ok)throw Error('Core rejected source operation');
  const data=await response.json();calls.push(action);
  if(action==='complete' && settings.failure==='lost')throw Error('fixture drops committed response');
  return data;
}
const adapter={
  async observeShop(){return {shop_id:settings.shop_id,tab_id:1,document_id:'fixture-document'};},
  async capture(binding,check){
    await check();events.push('capture');
    if(settings.failure==='revoke'){
      const response=await fetch(origin.origin+'/__fixture/revoke',{method:'POST'});
      if(!response.ok)throw Error('fixture control failed');
    }
    return {brand_id:binding.brand_id,observed_at:new Date().toISOString(),categories:[{id:'source',name:'1201 新增 男',
      status:'VALID',sync_status:'SYNCED',count:1,codes:['KIC_1-1-1-1']}]};
  },
  async close(){events.push('close');}
};
const step=clearanceSource({openAdapter:async()=>adapter,readJournal:async()=>journal,
  journal:()=>({async start(row){if(journal.length)throw Error('existing');journal.push(row);},async write(row){journal.push(row);}})});
const context={trigger:{brand_id:settings.brand_id,collection_id:settings.collection_id},
  identity:{employee_id:'user',resource_id:settings.resource_id,resource_generation:1},request,signal:new AbortController().signal,now:Date.now};
const result=await step(context),after=calls.length;
if(settings.failure && (await step(context)).state!=='unknown')throw Error('uncertain source was replayed');
if(calls.length!==after)throw Error('second source request');
console.log(JSON.stringify({state:result.state,calls,events}));
