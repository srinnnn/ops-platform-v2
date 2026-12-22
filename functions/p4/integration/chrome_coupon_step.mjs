// Drive one real service-worker step against synthetic loopback services only.
import {readFileSync} from 'node:fs';
import {strict as assert} from 'node:assert';
import {couponStep} from '../../../frontend/anf-extension/extension/coupon-task.mjs';

const input=JSON.parse(readFileSync(0,'utf8'));
const {binding,core,functions,packet}=input;
for (const url of [core,functions]) assert.match(url,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
let job=input.job, reads=0;
const controller=new AbortController();
const browser={permissions:{contains:async()=>true}};
const persist=async value=>{
  job=value;
  if(input.interrupt && job?.phase==='proof')controller.abort();
};
async function request(path,body,token,signal,extra) {
  assert.match(path,/^\/api\/(core|p4)\/v1\//);
  const base=path.startsWith('/api/core/')?core:functions;
  const send=async(target,data)=>fetch(base+target,{
    signal,method:data===undefined?'GET':'POST',redirect:'error',
    headers:{...(token?{Authorization:'Bearer '+token}:{}),...extra,
      'Content-Type':typeof data==='string'?'text/plain':'application/json'},
    body:typeof data==='string'?data:JSON.stringify(data)
  });
  if (path.endsWith('/collector-captures')) {
    const wrong={...body,platform_identity:{...body.platform_identity,subject:'wrong merchant'}};
    assert.equal((await send(path,wrong)).status,409);
  }
  const reply=await send(path,body);
  const result=await reply.json();
  if(!reply.ok)throw Object.assign(Error(path+' '+reply.status+' '+(result.detail||result.error?.code)),{status:reply.status});
  if(path.includes('/collector-')) {
    assert.equal(reply.headers.get('cache-control'),'no-store');
    assert.doesNotMatch(JSON.stringify(result),/coupon_reviews|Synthetic review|coupon_history|"note"|"records"/);
    if (path.endsWith('/collector-context')) assert.equal(result.coupon_state.capture_sha256,null);
    if (path.endsWith('/collector-result') && result.coupon_review_revision>0) {
      const context=await send(path.replace('collector-result','collector-context'));
      assert.equal(context.status,200);
      assert.deepEqual((await context.json()).coupon_state,{capture_sha256:result.capture_sha256});
    }
  }
  if(path.endsWith('/collector-captures')) {
    const duplicate=await send(path,body);
    assert.equal(duplicate.status,200);
    assert.equal((await duplicate.json()).capture_sha256,result.capture_sha256);
    assert.equal((await send(path.replace('collector-captures','collector-coupon-reviews'),{})).status,403);
    const credential='/api/p4/v1/tasks/'+job.task_id+'/stop-credential';
    assert.equal((await send(credential,job.verifier)).status,409);
  }
  return result;
}
try {
  const status=await couponStep({browser,binding,bearer:binding.device_bearer,
    job,persist,request,signal:controller.signal,now:Date.now,enableBape:true,onlyBrand:'rapido',
    collect:async ({context})=>{
      reads++;
      assert.equal(context.task_id,packet.task_id);
      assert.deepEqual(context.coupon_ids,packet.platform_identity.coupon_ids);
      return {packet,closed:true};
    }});
  process.stdout.write(JSON.stringify({status,job,reads}));
} catch(error) {
  if (!controller.signal.aborted || job?.phase!=='proof') throw error;
  process.stdout.write(JSON.stringify({job,reads}));
}
