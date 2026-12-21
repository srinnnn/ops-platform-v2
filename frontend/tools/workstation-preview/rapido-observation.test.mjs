import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {reviewPromotion,checkTrace} from '../../../functions/p4/tools/rapido/promotion/review.mjs';
import {observationHandler} from './rapido-observation.mjs';

const target={rule_id:'9',name:'合成活动',kind:'AMOUNT_OFF',starts_at:'2040-03-01 12:00:00',ends_at:'2040-03-03 12:00:00'};
const merchant='https://innoadmin.innourl.cn/inno/promotion_rule.php';
const detail=merchant+'?act=edit&rule_id=9';
const query=merchant+'?act=goods_query';
const events=(steps)=>steps.flatMap(([method,url],requestId)=>[
  {method:'Network.requestWillBeSent',params:{requestId,request:{method,url}}},
  {method:'Network.responseReceived',params:{requestId,response:{status:200,url}}},
]);

test('an unregistered or self-approved target stops before browser access',async()=>{
  let accessed=false;
  const page=new Proxy({},{get(){accessed=true;throw Error();}});
  for(const scope of [target,{...target,rule_id:'10'},{...target,coverage:'RAPIDO_BEANPOLE'},null])
    await assert.rejects(reviewPromotion(page,scope));
  assert.equal(accessed,false);
});

test('trace requires exact merchant method, path, order, identity, status and reread',()=>{
  const good=events([['GET',detail],['POST',query],['GET',detail]]);
  assert.deepEqual(checkTrace(good,target,true).map(x=>x.action),['edit','goods_query','edit']);
  assert.equal(checkTrace(events([['GET',detail],['GET',detail]]),target,false).length,2);
  for (const invalid of [good.slice(0,-1),good.slice(2),good.concat(good),
    events([['GET',detail],['GET',query],['GET',detail]]),
    events([['GET',detail],['POST',query+'&extra=1'],['GET',detail]]),
    events([['GET',detail],['POST','https://example.invalid/'],['GET',detail]]),
    events([['GET',detail],['POST',query],['GET',detail+'0']])])
    assert.throws(()=>checkTrace(invalid,target,true));
  for(const field of [{status:302},{status:401},{url:query}]){
    const changed=structuredClone(good);
    Object.assign(changed[1].params.response,field);
    assert.throws(()=>checkTrace(changed,target,true));
  }
  good[2].params.redirectResponse={};
  assert.throws(()=>checkTrace(good,target,true));
});

test('dedicated and ordinary preview instances cannot reuse each other',()=>{
  const path=fileURLToPath(new URL('./workstation-preview.mjs',import.meta.url));
  for(const env of [{WORKSTATION_RAPIDO_OBSERVATION:path},{WORKSTATION_RAPIDO_CORE_FIXTURE:path}]){
    const result=spawnSync(process.execPath,[path,'--ensure'],{env:{...process.env,...env},timeout:6000,encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/专用复查服务不能复用/);
  }
});

const origin='http://127.0.0.1:21871';
const api=new URL('/api/p4/v1/rapido/promotion-observation',origin);
const app={application_id:'p4-rapido-review',module_id:'P4',active:true,actions:['view'],promotion_observation:true};
const hex=raw=>createHash('sha256').update(raw).digest('hex');
async function request(handler,{body='{}',url=api,method='POST',access={},headers={},revokeAt=100}={}){
  const req=Readable.from([Buffer.from(body)]);
  req.method=method;
  req.headers={origin,'content-type':'application/json','x-csrf-token':'test',...headers};
  let reads=0,output;
  const getAccess=()=>({session:'fixture',apps:[app],denied:++reads>=revokeAt,...access});
  assert.equal(await handler(req,{},url,(data,status)=>{output={data,status};},{getAccess,origin,csrf:'test'}),true);
  return output;
}

test('read requires active view permission at request, body read and registered pinned file',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'p4-read-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'summary.json');
  assert.throws(()=>observationHandler('relative',hex('x')));
  assert.throws(()=>observationHandler(path,''));
  const handler=observationHandler(path,hex('x'));
  for(const access of [{isAdmin:true},{denied:true},{apps:[]},{apps:[{...app,active:false}]},
    {apps:[{...app,promotion_simulation:true}]},{apps:[{...app,actions:['execute']}]}])
    assert.equal((await request(handler,{access})).status,403);
  assert.equal((await request(handler,{access:{signedOut:true}})).status,401);
  for(const options of [{headers:{origin:''}},{headers:{'x-csrf-token':'other'}},{revokeAt:3}])
    assert.equal((await request(handler,options)).status,403);
  for(const options of [{body:'{"scope":1}'},{body:'[]'},{method:'GET'},{url:new URL('?brand_id=x',api)}])
    assert.equal((await request(handler,options)).status,400);
  const report={...target,coverage:'RAPIDO_BEANPOLE',source:'MERCHANT_READ_ONLY',captured_at:'2040-03-01T00:00:00Z',
    outcome:'UNKNOWN',scope:'ALL',selected_count:0,unique_codes:0,rapido_titles:0,beanpole_titles:0,
    tiers:[{threshold:'100',value:'20'}],checks:Array(10).fill({label:'合成',expected:'关闭',actual:'关闭',matched:true})};
  const raw=JSON.stringify({report,digests:{before:hex('a'),after:hex('a'),selection:hex('b')},
    requests:Array(2).fill({method:'GET',action:'edit',status:200})});
  await writeFile(path,raw);
  for(const check of [handler,observationHandler(path,hex(raw))])
    assert.deepEqual(await request(check),{data:{error:{code:'REPORT_UNAVAILABLE'}},status:503});
});
