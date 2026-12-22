import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {capturePromotion} from '../../../functions/p4/tools/rapido/promotion/readonly.mjs';
import {connectReader} from '../../../functions/p4/tools/rapido/promotion/review.mjs';

const {JSDOM}=createRequire(new URL('../../frontend/package.json',import.meta.url))('jsdom');
const origin='https://innoadmin.innourl.cn';
const path='/inno/promotion_rule.php';
const subject='<span class="login_brand">三星法绅</span>';
const amount={rule_id:'11',name:'同名演练',kind:'AMOUNT_OFF',starts_at:'2040-12-01 00:00:00',ends_at:'2040-12-04 23:59:59'};
const quantity={...amount,rule_id:'13',kind:'QUANTITY_DISCOUNT'};
const other={...amount,rule_id:'14',starts_at:'2040-12-01 00:01:00'};
const last={...quantity,rule_id:'15',name:'末页演练'};
const pages=[
  [amount,{...amount,rule_id:'12',name:'其他优惠',kind:'OTHER'}],
  [quantity,other],
  [last],
];

function html(page,rows=pages[page-1]){
  const labels={AMOUNT_OFF:'商品金额',QUANTITY_DISCOUNT:'商品数量',OTHER:'其他方式'};
  return `<div id="listDiv"><table><tbody>${rows.map(r=>`<tr>
    <td> ${r.name} </td><td>${labels[r.kind]}</td><td>开启</td>
    <td>${r.starts_at}</td><td>${r.ends_at}</td>
    <td><a href="?act=edit&amp;rule_id=${r.rule_id}">编辑</a></td>
  </tr>`).join('')}</tbody></table>
  <span id="totalRecords">5</span><input id="pageSize" value="2">
  <span id="pageCurrent">${page}</span><span id="totalPages">3</span></div>`;
}
function ajax(page,rows){
  return {error:0,content:html(page,rows),page_count:3,
    filter:{page,page_size:2,page_count:3,start:(page-1)*2,record_count:'5',start_date:'',end_date:''}};
}

function browser(t,{header=subject,responses=[subject+html(1),ajax(2),ajax(3)],response={},afterList=[]}={}){
  // Only the initial document is active. No scripts or external resources are enabled.
  const {window}=new JSDOM(header,{url:origin+path});
  const expected=responses.map((data,index)=>index===0?[path,null,data]:[path+'?is_ajax=1',
    {act:'query',start_date:'',end_date:'',record_count:5,page_size:2,page:index+1,page_count:3,start:(index-1)*2,init:1},
    data]).concat(afterList);
  const calls=[];
  const previous=new Map();
  for(const key of ['window','document','location']){
    previous.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{configurable:true,value:window[key]});
  }
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const payload=expected[calls.length]?.[2];
    calls.push({url,init});
    return {status:200,url:origin+url,redirected:false,text:async()=>payload,json:async()=>payload,...response};
  });
  t.after(()=>{
    for(const [key,descriptor] of previous){
      if(descriptor)Object.defineProperty(globalThis,key,descriptor);
      else delete globalThis[key];
    }
    window.close();
    assert.deepEqual(calls.map(c=>c.url),expected.map(([url])=>url),'必须逐页查询，且不得额外查询商品或写入');
    for(const [index,{url,init}] of calls.entries()){
      const [expectedURL,body]=expected[index];
      assert.equal(url,expectedURL);
      assert.equal(init.method,body?'POST':'GET');
      assert.equal(init.mode,'same-origin');
      assert.equal(init.credentials,'same-origin');
      assert.equal(init.redirect,'error');
      assert.equal(init.cache,'no-store');
      assert.equal(init.referrerPolicy,'no-referrer');
      if(!body)assert.equal(init.body,undefined);
      else {
        assert.ok(init.body instanceof URLSearchParams);
        assert.deepEqual([...init.body],[...new URLSearchParams(body)]);
      }
    }
  });
}

test('完整读取三页后按指定顺序返回活动，重名用编号或唯一优惠方式区分，保留实际档期',async t=>{
  browser(t);
  const result=await capturePromotion({discover:[
    {name:last.name,kind:last.kind},{rule_id:other.rule_id},{name:quantity.name,kind:quantity.kind},{rule_id:amount.rule_id},
  ]});
  assert.deepEqual(result,{activities:[last,other,quantity,amount],listing:{total:5,pages:3}});
});

for(const [reason,discover] of [
  ['同名同类跨页且档期相近',[{name:amount.name,kind:amount.kind}]],
  ['编号对应的名称变更',[{rule_id:amount.rule_id,name:last.name}]],
  ['编号对应的优惠方式变更',[{rule_id:amount.rule_id,kind:quantity.kind}]],
  ['非满减或满件折',[{rule_id:'12'}]],
  ['同一活动被重复指定',[{rule_id:last.rule_id},{name:last.name,kind:last.kind}]],
]){
  test('不猜选活动 · '+reason,async t=>{
    browser(t);
    await assert.rejects(capturePromotion({discover}),/活动不唯一或已变更|活动范围不符/);
  });
}

for(const [reason,page] of [
  ['跨页重复编号',ajax(2,[quantity,amount])],
  ['缺少一行',ajax(2,[quantity])],
  ['页码回退',ajax(1)],
  ['页面与筛选页码不一致',{...ajax(2),content:html(1)}],
  ['页数变化',{...ajax(2),page_count:4}],
  ['查询返回错误',{...ajax(2),error:1}],
  ['筛选缩小范围',{...ajax(2),filter:{...ajax(2).filter,start_date:'2040-12-01'}}],
  ['总记录数变化',{...ajax(2),filter:{...ajax(2).filter,record_count:'6'}}],
  ['起始行不符',{...ajax(2),filter:{...ajax(2).filter,start:0}}],
]){
  test('即使首页已找到目标也要停止 · '+reason,async t=>{
    browser(t,{responses:[subject+html(1),page]});
    await assert.rejects(capturePromotion({discover:[{rule_id:'11'}]}),/活动范围不符/);
  });
}

for(const [reason,options] of [
  ['当前页面已退出登录',{header:'<form>请登录</form>',responses:[]}],
  ['原页面仍在，重新读取已跳转登录',{responses:[''],response:{redirected:true,url:origin+'/login'}}],
  ['登录过期',{responses:[''],response:{status:401}}],
  ['登录页返回成功状态',{responses:['<form>请登录</form>']}],
  ['商家主体变化',{responses:['<span class="login_brand">其他主体</span>'+html(1)]}],
]){
  test('不使用旧页面代替有效登录 · '+reason,async t=>{
    browser(t,options);
    await assert.rejects(capturePromotion({discover:[{rule_id:'11'}]}),/商家主体|登录状态/);
  });
}

test('刷新列表立即断开取数，原连接页重新配对后才能发起新查询',async t=>{
  const local='http://127.0.0.1:21784';
  const support=new JSDOM('<body></body>',{url:local+'/__rapido/start',runScripts:'outside-only'}).window;
  t.after(()=>support.close());
  let stream,received;
  const reply=new Promise(resolve=>{received=resolve;});
  Object.assign(support,{AbortController,TextDecoderStream,BroadcastChannel,fetch:async (url,options)=>{
    if(url==='/__rapido/listen')return new Response(new ReadableStream({start(c){
      stream=c;
      options.signal.addEventListener('abort',()=>c.error(Error('disconnected')));
    }}));
    assert.equal(url,'/__rapido/result');
    received(JSON.parse(options.body));
    return new Response(null,{status:204});
  }});
  function status(title){
    return new Promise(resolve=>{
      const watch=new support.MutationObserver(()=>{
        if(support.document.title===title){watch.disconnect();resolve();}
      });
      watch.observe(support.document,{subtree:true,childList:true});
    });
  }
  const activities=[amount];
  support.eval('('+connectReader.toString()+')')({origin:local,merchant:origin+path,key:'example',challenge:'first',activities});
  browser(t,{responses:[]});
  async function pair(challenge){
    const ready=status('复查工作台已连接');
    window.opener={postMessage:(data,target,ports)=>{
      assert.equal(target,local);
      support.dispatchEvent(new support.MessageEvent('message',{data,origin,ports}));
    }};
    await capturePromotion({connect:local,challenge,activities});
    await ready;
    assert.equal(window.opener,null);
  }
  await pair('first');
  const offline=status('复查连接已中断');
  window.dispatchEvent(new window.Event('pagehide'));
  await offline;
  assert.deepEqual(support.prepareRapidoReader('new'),activities);
  await pair('new');
  assert.throws(()=>support.prepareRapidoReader('another'));
  // This ID was never registered. A rejection must come back without a merchant query.
  stream.enqueue(new TextEncoder().encode('{"id":"99","run":"second"}\n'));
  assert.deepEqual(await reply,{id:'99',run:'second',failed:true});
  const end=status('复查连接已中断');
  window.dispatchEvent(new window.Event('pagehide'));
  await end;
});

const goodsIDs='{"7":"7","19":"19"}';
const detail=subject+`<form id="rule_form">
  <input name="act" value="update"><input name="rule_type" value="0">
  <input name="rule_id" value="${amount.rule_id}"><input name="rule_name" value="${amount.name}">
  <input name="start_time" value="${amount.starts_at}"><input name="end_time" value="${amount.ends_at}">
  <input name="condition_type" value="1"><input name="condition_number[99]" value="100">
  <input name="gift_type[53][99][8]" type="checkbox" value="8" checked><input name="gift_val[53][99][8]" value="20">
  <input name="is_all_goods" type="radio" value="0" checked><input name="is_all_goods" type="radio" value="1">
  <input name="goods_ids" value='${goodsIDs}'>
</form>`;
const firstGood={id:'19',code:'0019',checked:true};
const secondGood={id:'7',code:'CaseX',checked:true};
const outside={id:'23',code:'X023',checked:true};

async function captureSelection(t,{count=2,goods_obj='{"19":"19","7":"7"}',rows=[firstGood,secondGood]}={},readBrands=false){
  const content=rows.map(({id,code,checked})=>`<li>
    <input name="rule_goods_id" type="checkbox" value="${id}" goods_id="${id}" ${checked?'checked':''}>
    <div class="cont">RAPIDO 演练商品</div><p>货号：${code}</p>
  </li>`).join('');
  const edit=[path+'?act=edit&rule_id='+amount.rule_id,null,detail];
  const query=[path+'?act=goods_query',{goods_ids:goodsIDs,keyword:'',show_select:'1'},{error:0,count,goods_obj,content}];
  const brands=['/inno/goods.php?act=list',null,subject+'<script>var optionsListJSON = `[]`;</script>'];
  browser(t,{afterList:readBrands?[edit,query,brands,edit]:[edit,query,edit]});
  const {scope,packet,evidence}=await capturePromotion({current:amount});
  assert.deepEqual(scope,amount);
  assert.deepEqual(packet.before,packet.after);
  assert.deepEqual(packet.selection,{error:0,count,goods_obj,rows,rapido_titles:rows.length,beanpole_titles:0});
  assert.equal(evidence,null);
}

test('选品编号集相同即使顺序不同也可查看品牌选项，选项为空时保留待核',async t=>{
  await captureSelection(t,{},true);
});

for(const [reason,changes] of [
  ['返回数量与详情不符',{count:3}],
  ['编号映射等量替换',{goods_obj:'{"7":"7","23":"23"}'}],
  ['编号映射的值不匹配',{goods_obj:'{"7":"7","19":"23"}'}],
  ['编号映射重复',{goods_obj:'{"7":"7","19":"19","7":"7"}'}],
  ['编号映射无法解析',{goods_obj:'{'}],
  ['只返回一行',{rows:[firstGood]}],
  ['行编号等量替换',{rows:[outside,secondGood]}],
  ['行与映射一起换成详情以外的商品',{goods_obj:'{"7":"7","23":"23"}',rows:[outside,secondGood]}],
  ['行编号重复',{rows:[firstGood,{...secondGood,id:firstGood.id}]}],
  ['不同商品使用同一货号',{rows:[firstGood,{...secondGood,code:firstGood.code}]}],
  ['货号为空',{rows:[firstGood,{...secondGood,code:''}]}],
  ['商品未勾选',{rows:[firstGood,{...secondGood,checked:false}]}],
]){
  test('跳过品牌查询，仍重读详情并保留选品供核实 · '+reason,async t=>{
    await captureSelection(t,changes);
  });
}
