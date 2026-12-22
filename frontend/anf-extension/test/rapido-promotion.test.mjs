import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readPromotion} from '../extension/rapido-promotion.mjs';
import {create as bridge,desk,shop,path,brand,task_id,claim_id,employee_id,message,subject} from '../fixtures/rapido-promotion-bridge.mjs';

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

function create(t,options={}) {
  options.responses=[subject+html(1),options.pageTwo??catalog,detail,product,subject,options.after??detail];
  return bridge(t,options);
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
