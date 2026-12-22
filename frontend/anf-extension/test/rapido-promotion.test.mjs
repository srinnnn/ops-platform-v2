import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {promotionReader,readPromotion} from '../extension/rapido-promotion.mjs';

const {JSDOM}=createRequire(new URL('../../frontend/package.json',import.meta.url))('jsdom');
const source=readFileSync(new URL('../extension/desk.js',import.meta.url),'utf8');
const desk='https://rscsiyu-sit.baozun.com';
const shop='https://innoadmin.innourl.cn';
const path='/inno/promotion_rule.php';
const brand='842552234f8c9496f6c55ba2359ae221';
const task_id='1'.repeat(32),claim_id='2'.repeat(32),employee_id='operator';
const message={type:'ops-rapido-promotion',task_id,employee_id};
const api=desk+'/api/p4/v1/rapido/promotion-reader/';
const subject='<span class="login_brand">三星法绅</span>';
const amount={rule_id:'11',name:'同名样例',kind:'AMOUNT_OFF',starts_at:'2040-12-01 00:00:00',ends_at:'2040-12-02 23:59:59'};
const count={...amount,rule_id:'13',kind:'QUANTITY_DISCOUNT'};
const listed=[amount,{...amount,kind:'UNKNOWN',rule_id:'12'},count];
function html(page) {
  const labels={AMOUNT_OFF:'商品金额',QUANTITY_DISCOUNT:'商品数量',UNKNOWN:'其他'};
  const contents=listed.slice((page-1)*2,page*2).map(row=>
    '<tr><td>'+row.name+'</td><td>'+labels[row.kind]+'</td><td>开启</td><td>'+row.starts_at+'</td><td>'+
    row.ends_at+'</td><td><a href="?act=edit&amp;rule_id='+row.rule_id+'">编辑</a></td></tr>').join('');
  return '<div id="listDiv"><table>'+contents+'</table><span id="totalRecords">3</span>'+
    '<input id="pageSize" value="2"><span id="pageCurrent">'+page+'</span><span id="totalPages">2</span></div>';
}
const detail=subject+'<form id="rule_form"><input name="act" value="update"><input name="rule_type" value="0">'+
  '<input name="rule_id" value="11"><input name="rule_name" value="同名样例">'+
  '<input name="start_time" value="'+amount.starts_at+'"><input name="end_time" value="'+amount.ends_at+'">'+
  '<input name="condition_type" value="1"><input name="condition_number[99]" value="100">'+
  '<input name="gift_type[53][99][8]" type="checkbox" value="8" checked><input name="gift_val[53][99][8]" value="20">'+
  '<input name="is_all_goods" type="radio" value="0" checked><input name="is_all_goods" type="radio" value="1">'+
  '<input name="goods_ids" value=\'{"19":"19"}\'></form>';
const product={count:1,error:0,goods_obj:'{"19":"19"}',content:'<li><input name="rule_goods_id" type="checkbox" '+
  'value="19" goods_id="19" checked><div class="cont">RAPIDO</div><p>货号：00xX</p></li>'};
const catalog={error:0,content:html(2),page_count:2,
  filter:{page:2,page_size:2,start:2,page_count:2,record_count:'3',start_date:'',end_date:''}};
const edit=path+'?act=edit&rule_id=11';

// Use separate desk, worker and merchant globals. Every request is intercepted
// here and all browser APIs are synthetic, without network or a Chrome profile.
function create(t,options={}) {
  const location=new URL(options.url??desk+'/workspace/workbench-p3?brand_id='+brand);
  const {window:merchant}=new JSDOM(options.subject??subject,{url:shop+path});
  const document=merchant.document;
  Object.defineProperty(document,'cookie',{get(){throw Error('unexpected credential read');}});
  Object.defineProperty(merchant.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  merchant.HTMLElement.prototype.checkVisibility=function(){return !this.closest('[hidden]');};
  const merchantBefore=document.documentElement.outerHTML;
  const writes=[],pageMessages=[],queries=[],workers=[],injections=[],failures=[],auth=[];
  const handlers={},listeners=[],gate={readers:new Set(),changing:options.changing};
  const deskTab={id:41,url:location.href};
  const shopTab={id:42,url:shop+path,status:'complete'};
  const sender=(tab,origin)=>({tab,id:'extension',origin,url:tab.url,frameId:0,documentId:'doc-'+tab.id});
  const controls={writes,pageMessages,queries,workers,injections,failures,auth,handlers,gate,options};
  function send(data,from) {
    return new Promise(resolve=>{
      const responds=listener(structuredClone(data),from,reply=>resolve(structuredClone(reply)));
      if (!responds) resolve(undefined);
    });
  }
  const window={
    addEventListener:(kind,callback)=>{handlers[kind]=callback;},
    postMessage:(data,target)=>pageMessages.push({data:structuredClone(data),target})
  };
  window.top=window;
  const listener=promotionReader({
    runtime:{id:'extension'},
    permissions:{contains:async grant=>{
      if (JSON.stringify(grant)!==JSON.stringify({origins:[shop+'/*'],permissions:['scripting']})) failures.push(grant);
      return options.allow!==false;
    }},
    tabs:{
      query:async()=>options.tabs??[shopTab],
      sendMessage:async(id,m,scope)=>{
        if (id!==41 || scope.documentId!=='doc-41') failures.push(scope);
        return new Promise(resolve=>{
          if (listeners[0](m,{id:'extension'},resolve)!==true) resolve(undefined);
        });
      }
    },
    scripting:{executeScript:async({target,func,world,args})=>{
      injections.push({target,world});
      const result=await runInNewContext('('+func.toString()+')(...args)',{
        args:structuredClone(args),document,window:merchant,location:merchant.location,AbortSignal,URLSearchParams,
        chrome:{runtime:{sendMessage:m=>send(m,sender(shopTab,shop))}},
        fetch:async(url,init)=>{
          const n=queries.push({url,method:init.method,body:init.body?.toString(),mode:init.mode,
            credentials:init.credentials,redirect:init.redirect,referrerPolicy:init.referrerPolicy});
          await options.onQuery?.(controls,n);
          const result=[subject+html(1),options.pageTwo??catalog,detail,product,subject,options.after??detail][n-1];
          return {status:options.status??200,url:shop+url,redirected:false,text:async()=>result,json:async()=>result};
        }
      });
      return [{frameId:0,documentId:options.documentId??'doc-42',result:structuredClone(result)}];
    }}
  },gate);
  const runtime={id:'extension',onMessage:{addListener:fn=>listeners.push(fn)},
    sendMessage:async m=>{
      if(m.kind!=='rapido-promotion') return;
      workers.push(structuredClone(m));
      return send(m,{...sender(deskTab,desk),...options.sender});
    }};
  const cookieStore={get:async name=>{
    if(name!=='__Host-ops-core-csrf') failures.push(name);
    return options.csrf===false?null:{value:'fixture%2Bcsrf'};
  }};
  async function fetch(url,init) {
    if(url===desk+'/api/core/v1/me' && init.method==='GET') {
      auth.push(true);
      return {status:200,json:async()=>({status:'ACTIVE',employee_id:options.employee??employee_id})};
    }
    if (!url.startsWith(api) || init.method!=='POST' || init.headers['X-CSRF-Token']!=='fixture+csrf' ||
        init.mode!=='same-origin' || init.credentials!=='same-origin' || init.redirect!=='error') failures.push(url);
    const operation=url.slice(api.length);
    writes.push({operation,body:JSON.parse(init.body)});
    if(options.interrupt===operation) throw Error('lost response');
    const claim={task_id,claim_id,employee_id,action:'catalog',scope:null,...options.claim};
    return {status:options.reject===operation?409:200,url,redirected:false,json:async()=>claim};
  }
  runInNewContext(source,{window,chrome:{runtime},location,URLSearchParams,AbortSignal,cookieStore,fetch,
    Event,setInterval:()=>1,clearInterval:()=>{}});
  t.after(()=>{
    assert.equal(document.documentElement.outerHTML,merchantBefore);
    assert.deepEqual(failures,[]);
    assert.equal(gate.readers.size,0);
    for(const {target,world} of injections){
      assert.equal(world,'ISOLATED');
      assert.equal(target.tabId,42);
      assert.ok(target.frameIds?.join()==='0'||target.documentIds?.join()==='doc-42');
    }
    for(const q of queries){
      assert.equal(q.mode,'same-origin');
      assert.equal(q.credentials,'same-origin');
      assert.equal(q.redirect,'error');
      assert.equal(q.referrerPolicy,'no-referrer');
    }
    for(const {data,target} of pageMessages){
      assert.equal(target,desk);
      assert.deepEqual(data,{type:'ops-rapido-promotion-receipt',task_id,phase:data.phase});
    }
  });
  t.after(()=>merchant.close());
  return {...controls,trigger:(data=message,overrides={})=>handlers.message({source:window,origin:desk,data,...overrides})};
}

test('P3 自动领取本人任务，完整读取两页，仅返回支持的场次，按编号区分同名活动',async t=>{
  const x=create(t);
  await Promise.all([x.trigger({...message,action:'capture',scope:amount,url:'https://invalid/'}),x.trigger()]);
  assert.equal(x.auth.length,2);
  assert.deepEqual(x.writes,[{operation:'claim',body:{task_id}},{operation:'complete',body:{task_id,claim_id,
    result:{activities:[amount,count],listing:{total:3,pages:2}}}}]);
  assert.deepEqual(x.workers,[{kind:'rapido-promotion',task_id,action:'catalog',scope:null}]);
  assert.deepEqual(x.pageMessages.map(m=>m.data.phase),['claimed','sent']);
  assert.deepEqual(x.queries.map(q=>[q.method,q.url,q.body]),[['GET',path,undefined],['POST',path+'?is_ajax=1',
    'act=query&start_date=&end_date=&record_count=3&page_size=2&page=2&page_count=2&start=0&init=1']]);
});

test('P4 按已确认编号只读取详情与选品，重读核实，商品编码保持原样，品牌缺证留空',async t=>{
  const x=create(t,{url:desk+'/workspace/workbench-p4?brand_id='+brand+'&rapido_activity=11',
    claim:{action:'capture',scope:amount}});
  await x.trigger();
  assert.deepEqual(x.queries.map(q=>[q.method,q.url]),[['GET',path],['POST',path+'?is_ajax=1'],['GET',edit],
    ['POST',path+'?act=goods_query'],['GET','/inno/goods.php?act=list'],['GET',edit]]);
  assert.equal(x.queries[3].body,'goods_ids=%7B%2219%22%3A%2219%22%7D&keyword=&show_select=1');
  assert.deepEqual(x.writes.map(w=>w.operation),['claim','complete']);
  const result=x.writes[1].body.result;
  assert.deepEqual(result.scope,amount);
  assert.deepEqual(result.packet.before,result.packet.after);
  assert.deepEqual(result.packet.selection.rows,[{id:'19',code:'00xX',checked:true}]);
  assert.equal(result.evidence,null);
});

test('异源、子窗口、非原入口、混用品牌、旧身份及错误任务不领取',async t=>{
  const x=create(t);
  await x.trigger(message,{origin:desk+'.invalid'});
  await x.trigger(message,{source:{}});
  await x.trigger({...message,task_id:'../task'});
  await x.handlers['portal-auth-confirmed']({detail:{employee_id:'new'}});
  await x.trigger();
  assert.equal(x.writes.length,0);
  for (const options of [{url:desk+'/admin?brand_id='+brand},{url:desk+'/workspace/workbench-p3?brand_id=other'},
    {url:desk+'/workspace/workbench-p4?brand_id='+brand+'&brand_id=other'},{csrf:false},{employee:'new'}]){
    const wrong=create(t,options);
    await wrong.trigger();
    assert.deepEqual(wrong.writes,[]);
    assert.deepEqual(wrong.queries,[]);
  }
});

test('被拒、丢失接单回执、任务或员工不符，不触达商家或重放写入',async t=>{
  for (const options of [{reject:'claim'},{interrupt:'claim'},{claim:{employee_id:'another'}},
    {claim:{task_id:'3'.repeat(32)}},{claim:{claim_id:'invalid'}}]){
    const x=create(t,options);
    await x.trigger();
    assert.deepEqual(x.writes,[{operation:'claim',body:{task_id}}]);
    assert.deepEqual(x.workers,[]);
  }
});

const validTab={id:42,url:shop+path,status:'complete'};
for (const [name,options,reason,reads=0] of [
  ['未授权',{allow:false},'UNAVAILABLE'],
  ['无商家列表',{tabs:[]},'UNAVAILABLE'],
  ['商家列表不唯一',{tabs:[validTab,{...validTab,id:43}]},'MISMATCH'],
  ['登录页',{tabs:[{...validTab,url:shop+'/inno/login.php'}]},'LOGIN'],
  ['登录中断',{subject:subject+'<input type="password">'},'LOGIN'],
  ['商家发生变化',{subject:subject.replace('三星法绅','其他')},'MISMATCH'],
  ['权限撤销',{onQuery:({options})=>{options.allow=false;}},'INTERRUPTED',1],
  ['非顶层来源',{sender:{frameId:2}},'INTERRUPTED'],
  ['商家页面被替换',{documentId:'new'},'INTERRUPTED',2],
  ['会话失效',{status:401},'LOGIN',1],
  ['缺少活动',{claim:{action:'capture',scope:null}},'MISMATCH'],
  ['不支持的动作',{claim:{action:'save',scope:amount}},'MISMATCH'],
  ['附加地址',{claim:{action:'capture',scope:{...amount,url:shop}}},'MISMATCH'],
  ['编号与名称不匹配',{claim:{action:'capture',scope:{...amount,name:'其他'}}},'MISMATCH',2],
  ['分页漂移',{pageTwo:{...catalog,page_count:3}},'MISMATCH',2],
  ['读取时档位变更',{claim:{action:'capture',scope:amount},after:detail.replace('value="20"','value="30"')},'MISMATCH',6]
]) test(name+'，仅上报失败原因',async t=>{
  const x=create(t,options);
  await x.trigger();
  assert.equal(x.queries.length,reads);
  assert.deepEqual(x.writes,[{operation:'claim',body:{task_id}},{operation:'fail',body:{task_id,claim_id,reason}}]);
  assert.deepEqual(x.pageMessages.map(m=>m.data.phase),['claimed','failed']);
});

test('中途换人、原页关闭或退出后停止继续取数，原单不向新账号回传',async t=>{
  for(const name of ['portal-auth-confirmed','portal-auth-expired','pagehide']){
    const x=create(t,{onQuery:({handlers})=>handlers[name]({detail:{employee_id:'new'}})});
    await x.trigger();
    assert.equal(x.queries.length,1);
    assert.deepEqual(x.writes.map(w=>w.operation),['claim']);
    assert.deepEqual(x.pageMessages.map(m=>m.data.phase),['claimed']);
  }
});

test('回传响应丢失时不重发也不覆盖为失败，页面必须读取服务端结果',async t=>{
  const x=create(t,{interrupt:'complete'});
  await x.trigger();
  assert.deepEqual(x.writes.map(w=>w.operation),['claim','complete']);
  assert.deepEqual(x.pageMessages.map(m=>m.data.phase),['claimed','failed']);
});

test('插件与本机采集的分页、详情、活动商品和品牌读取逻辑保持一致',()=>{
  const local=readFileSync(new URL('../../../functions/p4/tools/rapido/promotion/readonly.mjs',import.meta.url),'utf8');
  const normalize=text=>text.replace(/^\s+/gm,'').replaceAll('\r','').trim();
  for (const [start,end] of [['const parse = text','const read = async'],['async function catalog()','let scope=target;'],
    ['check(scope && Object.keys(scope)','let evidence=null;'],['const after = await detail();','return listing ?']]){
    const part=local.slice(local.indexOf(start),local.indexOf(end,local.indexOf(start)));
    assert.ok(part.length>60 && normalize(readPromotion.toString()).includes(normalize(part)),start);
  }
});
