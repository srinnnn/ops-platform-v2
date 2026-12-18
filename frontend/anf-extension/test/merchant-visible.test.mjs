import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {channels,inspectCurrent} from '../extension/merchant-access.mjs';

const {JSDOM} = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');
const qn='https://qn.taobao.com/home.htm/coupon';
const oms='https://oms4.baozun.com/promotion/promotion-gift-list';
const wechat='https://store.weixin.qq.com/shop/goods/list';
const work='https://work.taobao.com/';
const seller='<header><span data-current-shop>碧柔官方旗舰店</span></header>';
const giftShop='<header><span data-current-shop>碧柔天猫官方旗舰店（新）</span></header>';
const shop='<header data-shop-id="928"></header>';
const grid=(headers,rows)=>'<table><thead><tr>'+headers.map(h=>'<th>'+h+'</th>').join('')+
  '</tr></thead><tbody>'+rows.map(cells=>'<tr>'+cells.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</tbody></table>';
const incomplete={status:'incomplete'};

// Exercise the actual two-stage popup path. Each injected function must run by value,
// without network access, extension storage, merchant credentials or navigation.
async function inspect(url,html,fault) {
  const {window}=new JSDOM(html,{url,pretendToBeVisual:true});
  const {location,document,HTMLElement}=window;
  try {
    const channel=channels.find(c=>c.origin===location.origin);
    const forbid=()=>assert.fail('不允许请求、读取登录信息或操作页面');
    Object.defineProperty(document,'cookie',{get:forbid});
    Object.defineProperty(HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
    HTMLElement.prototype.checkVisibility=function(){return !this.closest('[style="display:none"]');};
    HTMLElement.prototype.click=forbid;
    const before=document.body.innerHTML;
    let reads=0;
    const browser={
      permissions:{request:async grant=>{
        assert.deepEqual(grant,{permissions:['scripting'],origins:[location.origin+'/*']});
        return true;
      },contains:async()=>!(fault==='revoke'&&reads===2)},
      tabs:{query:async()=>[{url,id:10,status:'complete'}]},
      scripting:{executeScript:async({target,world,func,args=[]})=>{
        ++reads;
        assert.equal(world,'ISOLATED');
        assert.deepEqual(target,reads===1?{tabId:10,frameIds:[0]}:{tabId:10,documentIds:['one']});
        if (reads===2 && fault==='shop') document.querySelector('header').dataset.shopId='929';
        const result=structuredClone(runInNewContext('('+func.toString()+')(...args)',{
          args,window,document,location,URLSearchParams,fetch:forbid
        }));
        if (reads===2 && fault==='shop') document.querySelector('header').dataset.shopId='928';
        return [{documentId:fault==='document'&&reads===2?'two':'one',frameId:0,result}];
      }}
    };
    const result=await inspectCurrent(browser,channel);
    assert.equal(document.body.innerHTML,before);
    assert.equal(location.href,url);
    return result;
  } finally {window.close();}
}

const coupons=seller+'<section role="tabpanel"><input placeholder="商品ID" value="12345678">'+
  grid([], [['','示例 券ID 1234599','商品券','满100减10','已领 总数 7 10','领取中',
    '领 2026-10-13 00:00:00 ~ 2026-10-21 09:00:00 用 2026-10-13 00:00:00 ~ 2026-10-22 12:00:00']])+
  '<button aria-label="下一页 当前第1页"></button> 共 3 项数据</section>';
test('碧柔仅核对当前店铺可见的商品券，券时段、金额、券量、商品或页码不明时不采信',async()=>{
  assert.deepEqual(await inspect(qn,coupons),{status:'preview',kind:'seller-coupons',count:1,total:3,complete:false});
  for (const bad of ['商品券','券ID','满100减10','7 10','用 2026-10-13','12345678','当前第1页','共 3 项数据'])
    assert.deepEqual(await inspect(qn,coupons.replace(bad,'')),incomplete);
  assert.deepEqual(await inspect(qn,coupons.replace('7 10','11 10')),incomplete);
  assert.deepEqual(await inspect(qn,coupons.replace('碧柔官方旗舰店','其他店')),{status:'wrong'});
});
test('OMS 只显示不重复的促销单号数量，不能据此证明加赠',async()=>{
  const body=giftShop+'<main><button>搜索</button> PM12345678 PM12345678 PM23456789 </main>';
  assert.deepEqual(await inspect(oms,body),{status:'preview',kind:'oms-references',count:2,complete:false});
  assert.deepEqual(await inspect(oms,body.replaceAll('PM','订单')),incomplete);
  assert.deepEqual(await inspect(oms,body.replace('搜索','保存')),incomplete);
});
const selected='<div aria-selected="true">商品 ID 123456 营销 ID 109876</div>';
const prices=shop+selected+grid(['规格','预估闪降到手价','闪降活动价'],
  [['黑','0.01','<input value="99.99" placeholder="88">'],['白','0.02','￥100']]);
test('雀巢只读取已选商品的闪降活动价，忽略预估价与输入提示，缺项或歧义不报数',async()=>{
  assert.deepEqual(await inspect(work,prices),{status:'preview',kind:'flash-prices',count:2,low:'99.99',high:'100',complete:false});
  for(const bad of [prices.replace('99.99',''),prices.replace('白','黑'),prices.replace('￥100','100-110'),
    prices.replace('预估闪降到手价','闪降活动价'),prices.replace('table','table aria-rowcount="4"'),
    prices.replace('123456',''),prices+selected.replace('109876','109877'),prices.replace('闪降活动价','参考价'),
    prices+'<div role="dialog"></div>',prices.replace('value=', 'type="password" value=')])
    assert.ok(['incomplete','wrong'].includes((await inspect(work,bad)).status));
});
test('雀巢直播行绑定营销与商品编号，跳过其他渠道，拒绝相同报名、缺状态和重复编号',async()=>{
  const row=['商品 ID 1234','淘宝直播\n活动名称：示例','营销 ID 5678','','活动中','<button>查看商品</button>'];
  const body=shop+grid([], [row,row.map(v=>v.replace('淘宝直播','其他活动'))]);
  assert.deepEqual(await inspect(work,body),{status:'preview',kind:'live-entries',count:1,complete:false});
  for (const bad of [shop+grid([], [row,row]),body.replace('活动中','待确认'),body.replace('营销 ID 5678',''),
    body.replace('商品 ID 1234','商品 ID 1234 商品 ID 5678')]) assert.deepEqual(await inspect(work,bad),incomplete);
});
test('读取时换店、撤权或同网址替换文档，丢弃已读数据',async()=>{
  for (const fault of ['shop','revoke','document']) assert.deepEqual(await inspect(work,prices,fault),{status:'changed'});
});
test('微信小店编辑控件和标题不能证明已上架价格或目标店铺',async()=>{
  assert.deepEqual(await inspect(wechat,shop+'<input placeholder="输入售卖价格" value="0.01">'),{status:'page'});
});
test('微盟页面检查与实际任务列表读取联通，未核店铺时只回本页摘要',async()=>{
  const content='<div class="klein-table-wrapper">'+grid(['状态','操作','任务名称'],[['生效中','详情','示例']])+
    '<ul class="klein-pagination"><li>共 3 条</li></ul></div>';
  assert.deepEqual(await inspect('https://master.weimob.com/',content),
    {status:'preview',kind:'web-tasks',count:1,total:3,complete:false});
});
test('微盟仅检查只读预览，拒绝混合话术，不回传名称、日期和正文',async()=>{
  const url='https://master.weimob.com/?id=1&preview=true';
  const content='<input id="klein-form_title" value="样例"><div id="klein-form_chatMsg"><div contenteditable="true">示例话术</div></div>'+
    '<div id="klein-form_taskTime"><input placeholder="开始时间" value="2026-12-08"><input placeholder="结束时间" value="2026-12-09"></div>';
  assert.deepEqual(await inspect(url,content),{status:'preview',kind:'web-detail',count:1,complete:false});
  for (const addr of [url.replace('true','false'),url+'&id=2',url.replace('id=1','id=')])
    assert.deepEqual(await inspect(addr,content),{status:'wrong'});
  for (const bad of [content.replace('示例话术','图文<img>'),content.replace('2026-12-08',''),content.replace('结束时间','开始时间')])
    assert.deepEqual(await inspect(url,bad),incomplete);
});

// Run the serialized code against one isolated document. Only the original pager may be clicked.
function paginated(t, kind, fault='') {
  const sellerList=kind==='seller-coupons';
  const url=sellerList?qn:'https://master.weimob.com/bos/products/home/';
  const channel=channels.find(c=>c.origin===new URL(url).origin);
  const {window}=new JSDOM('',{url,pretendToBeVisual:true});
  const {document,location,HTMLElement}=window;
  t.after(()=>window.close());
  Object.defineProperty(HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  HTMLElement.prototype.checkVisibility=()=>true;
  const forbid=()=>assert.fail('预览不得读取登录信息、上传、触发页面其他按钮');
  Object.defineProperty(document,'cookie',{get:forbid});
  let clicks=0, preview, revoked=false, injections=0;
  const run=new AbortController();
  const render=page=>{
    const changed=page>1;
    const current=changed && fault==='skip'?page+1:page;
    const total=fault==='partial'?5:changed && fault==='total'?4:3;
    const disabled=(page===3 && fault!=='late') || (page===2 && fault==='early');
    const id=changed && fault==='repeat'?1:page;
    if (sellerList) {
      document.body.innerHTML=coupons.replace('1234599','123459'+id)
        .replace('共 3 项','共 '+total+' 项').replace('当前第1页','当前第'+current+'页')
        .replace('<button ',disabled?'<button disabled ':'<button ')
        .replace('12345678',changed && fault==='query'?'12345679':'12345678')
        .replace('碧柔官方旗舰店',changed && fault==='shop'?'其他店':'碧柔官方旗舰店');
    } else {
      const [cols,cells]={
        'coupon':[['优惠券名称','优惠券ID','操作'],['示例',String(id),'<button>查看</button>']],
        'web-tasks':[['任务名称','状态','操作'],['示例'+id,'生效中','<button>编辑</button>']],
        'coupon-products':[['已选商品','价格'],['示例', '1.23']]
      }[kind];
      const table=grid(cols,[cells]).replace('<tbody><tr>','<tbody><tr data-row-key="'+id+'">');
      const pager='<ul class="klein-pagination"><li>共 '+total+' 条</li>'+
        [1,2,3].map(n=>'<li title="'+n+'" class="'+(n===current?'klein-pagination-item-active':'')+'">'+n+'</li>').join('')+
        '<li title="下一页" aria-disabled="'+disabled+'"><button type="button">下一页</button></li></ul>';
      document.body.innerHTML='<header>'+(changed && fault==='shop'?'乙':'甲')+'</header>'+
        '<input type="search" value="'+(changed && fault==='query'?'B':'A')+'">'+
        '<section class="klein-form-item"><label>适用商品</label><label class="klein-radio-wrapper">'+
        '<input type="radio" checked>指定商品</label><div class="klein-table-wrapper">'+table+pager+'</div></section>';
    }
    const header=document.querySelector('header');
    header.dataset.currentShopId=changed && fault==='shop-id'?'店铺乙':'店铺甲';
    header.dataset.operatorId=changed && fault==='operator-id'?'员工乙':'员工甲';
    header.insertAdjacentHTML('beforeend','<span>'+(changed && fault==='operator'?'操作人乙':'操作人甲')+'</span>');
    if(fault==='row-reused') document.querySelector('tbody tr').dataset.rowKey='1';
    if(fault==='row-lost' && changed) document.querySelector('tbody tr').removeAttribute('data-row-key');
    if(fault==='name-reused') document.querySelector('tbody tr td').textContent='示例1';
    if (fault==='partial' && page<3) {
      const row=document.querySelector('tbody tr');
      const copy=row.cloneNode(true);
      if(sellerList) copy.cells[1].textContent='示例 券ID 123457'+id;
      else copy.cells[1].textContent=copy.dataset.rowKey=String(10+id);
      row.after(copy);
    }
    const next=document.querySelector(sellerList?'button':'li[title="下一页"]');
    if (fault==='unsafe') next.innerHTML='提交';
    if (fault==='login' && changed) document.body.insertAdjacentHTML('beforeend','<input type="password">');
    if (fault==='busy' && page===2) {
      document.body.setAttribute('aria-busy','true');
      window.setTimeout(()=>document.body.removeAttribute('aria-busy'),230);
    }
    HTMLElement.prototype.click=function(){
      if(this!==next || disabled || page===3) return forbid();
      ++clicks;
      if(fault==='cancel') run.abort();
      if(fault==='revoke') revoked=true;
      render(page+1);
    };
  };
  render(1);
  const browser={
    permissions:{request:async()=>true,contains:async()=>!revoked},
    windows:{get:async()=>({state:'normal'})},
    tabs:{getCurrent:async()=>({windowId:1}),query:async()=>[{id:clicks && fault==='tab'?81:80,windowId:2,active:true,status:'complete',url}]},
    scripting:{executeScript:async({func,args=[],world,target})=>{
      ++injections;
      assert.equal(world,'ISOLATED');
      assert.deepEqual(target,func.name==='readMerchantContext'?{tabId:80,frameIds:[0]}:{tabId:80,documentIds:['one']});
      const result=structuredClone(runInNewContext('('+func.toString()+')(...args)',{document,window,location,args,fetch:forbid}));
      assert.doesNotMatch(JSON.stringify(result??{}),/示例|123459|12345678|操作人[甲乙]|店铺[甲乙]|员工[甲乙]/);
      return [{frameId:0,documentId:clicks && fault==='document'?'other':'one',result}];
    }}
  };
  return {window,browser,run,clicks:()=>clicks,injections:()=>injections,
    inspect:()=>inspectCurrent(browser,channel,undefined,read=>{preview=read;}),
    read:()=>preview?.(run.signal),channel};
}

for (const kind of ['seller-coupons','coupon','coupon-products','web-tasks'])
  test('只有明确预览后才逐页读取，核实末页并只返回汇总 '+kind,async t=>{
    const list=paginated(t,kind,'busy');
    assert.equal((await list.inspect()).status,'preview');
    assert.equal(list.clicks(),0);
    assert.deepEqual(await list.read(),{kind,pages:3,count:3,complete:false});
    assert.equal(list.clicks(),2);
  });

for(const [kind,fault] of [
  ['web-tasks','row-reused'],['web-tasks','row-lost'],['web-tasks','name-reused'],
  ['seller-coupons','row-reused'],['coupon','shop-id'],['seller-coupons','operator'],
  ['coupon-products','operator-id'],['web-tasks','operator-id'],['seller-coupons','shop-id']
])test('行号重复、标识缺失或人员店铺变化即停止 '+kind+' '+fault,async t=>{
  const list=paginated(t,kind,fault);
  assert.equal((await list.inspect()).status,'preview');
  await assert.rejects(list.read());
  assert.equal(list.clicks(),1);
});

test('同页生效中任务行号重复，即使名称不同也不计数',async t=>{
  const list=paginated(t,'web-tasks');
  const row=list.window.document.querySelector('tbody tr');
  const other=row.cloneNode(true);
  other.cells[0].textContent='其他任务';
  row.after(other);
  assert.deepEqual(await list.inspect(),{status:'incomplete'});
  assert.equal(list.clicks(),0);
});

test('可见店铺或操作人标识相互矛盾、任务缺少稳定行号时仅保留本页预览',async t=>{
  for(const marker of ['data-operator-id','data-shop-id',null]) {
    const list=paginated(t,'web-tasks');
    const doc=list.window.document;
    if(marker) doc.querySelector('header span').setAttribute(marker,'其他编号');
    else doc.querySelector('tbody tr').removeAttribute('data-row-key');
    assert.deepEqual(await list.inspect(),{kind:'web-tasks',count:1,total:3,status:'preview',complete:false});
    assert.equal(list.read(),undefined);
    assert.equal(list.clicks(),0);
  }
});

test('原页检查后顶栏操作人变化，点击下一页之前停止',async t=>{
  const list=paginated(t,'seller-coupons');
  await list.inspect();
  list.window.document.querySelector('header').dataset.operatorId='员工乙';
  await assert.rejects(list.read());
  assert.equal(list.clicks(),0);
});

for (const kind of ['seller-coupons','coupon'])
  test('停止、换店、撤权、文档或列表变化不能继续或返回半份结果 '+kind,async t=>{
    for (const fault of ['cancel','revoke','document','tab','shop','login','query','early','late','repeat','total','skip','unsafe']) {
      const list=paginated(t,kind,fault);
      await list.inspect();
      if (fault==='unsafe') assert.equal(list.read(),undefined);
      else await assert.rejects(list.read(),undefined,fault);
      assert.equal(list.clicks(),fault==='unsafe'?0:fault==='late'?2:1,fault);
      if(['cancel','revoke','tab','document'].includes(fault))assert.equal(list.injections(),5);
    }
  });

test('最后一页可以少于第一页，所有页合计必须与总数一致',async t=>{
  await Promise.all(['seller-coupons','coupon'].map(async kind=>{
    const list=paginated(t,kind,'partial');
    await list.inspect();
    assert.deepEqual(await list.read(),{kind,pages:3,count:5,complete:false});
    assert.equal(list.clicks(),2);
  }));
});

test('撤权后不读取，检查与翻页之间换行不继续',async t=>{
  const list=paginated(t,'coupon');
  list.browser.permissions.contains=async()=>false;
  assert.deepEqual(await list.inspect(),{status:'changed'});
  assert.equal(list.injections(),0);
  list.browser.permissions.contains=async()=>true;
  await list.inspect();
  const execute=list.browser.scripting.executeScript;
  list.browser.scripting.executeScript=async args=>{
    const frames=await execute(args);
    if (args.args[0]?.action==='read') {
      const row=list.window.document.querySelector('tbody tr');
      row.cells[1].textContent=row.dataset.rowKey='100';
    }
    return frames;
  };
  await assert.rejects(list.read());
  assert.equal(list.clicks(),0);
});

test('检查后换商品或翻页前停止时，不会继续点击',async t=>{
  const list=paginated(t,'seller-coupons');
  await list.inspect();
  list.window.document.querySelector('input').value='987654321';
  await assert.rejects(list.read());
  assert.equal(list.clicks(),0);
  await list.inspect();
  const reads=list.injections();
  list.run.abort();
  await assert.rejects(list.read());
  assert.equal(list.injections(),reads);
});

test('分页信息不唯一、页码与总数矛盾、非第一页均不提供逐页操作',async t=>{
  for(const change of [
    doc=>doc.querySelector('li[title="1"]').removeAttribute('class'),
    doc=>doc.querySelector('li[title="2"]').className='klein-pagination-item-active',
    doc=>doc.querySelector('li[title="3"]').remove(),
    doc=>doc.querySelector('li[title="下一页"]').insertAdjacentHTML('afterend','<li title="下一页"></li>'),
    doc=>doc.querySelector('li[title="下一页"] button').type='submit',
    doc=>doc.querySelector('li[title="下一页"]').setAttribute('aria-disabled','true')
  ]) {
    const list=paginated(t,'coupon');
    change(list.window.document);
    await list.inspect();
    assert.equal(list.read(),undefined);
    assert.equal(list.clicks(),0);
  }
  const list=paginated(t,'seller-coupons');
  list.window.document.querySelector('button').setAttribute('aria-label','下一页 当前第2页');
  await list.inspect();
  assert.equal(list.read(),undefined);
});

test('使用扩展选项逐页预览，停止和换人后不再读取，保留人工核对提示',async t=>{
  const list=paginated(t,'seller-coupons');
  const {window}=new JSDOM(readFileSync(new URL('../extension/options.html',import.meta.url),'utf8'));
  const {document,Option}=window;
  for (const [key,value] of Object.entries({window,document,Option,chrome:list.browser})) {
    const previous=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  t.after(()=>window.close());
  await import('../extension/merchant-popup.mjs?list-preview');
  const get=id=>document.getElementById(id);
  async function start() {
    get('channel').selectedIndex=channels.indexOf(list.channel);
    get('channel').dispatchEvent(new window.Event('change'));
    await get('inspect').onclick();
    assert.equal(get('preview').hidden,false);
    assert.equal(get('preview').textContent,'逐页预览当前列表');
    assert.equal(list.clicks(),0);
  }
  await start();
  const stopping=get('preview').onclick();
  assert.equal(get('stop-preview').hidden,false);
  get('stop-preview').click();
  await stopping;
  assert.match(get('feedback').textContent,/已停止预览，未上传/);
  assert.equal(get('preview').hidden,true);
  await start();
  const changing=get('preview').onclick();
  window.dispatchEvent(new window.Event('workstation-device-changed'));
  await changing;
  assert.equal(get('feedback').textContent,'');
  assert.equal(get('channel').selectedIndex,-1);
  await start();
  await get('preview').onclick();
  assert.equal(list.clicks(),2);
  assert.equal(get('stop-preview').hidden,true);
  assert.match(get('feedback').textContent,/3 页，共 3 张商品券.*人工确认.*未上传/);
});

test('切换登记会清空选项页，不让原用户的延迟回执覆盖新选择',async t=>{
  const html=readFileSync(new URL('../extension/options.html',import.meta.url),'utf8');
  const {window}=new JSDOM(html);
  const {document,Option}=window;
  const get=id=>document.getElementById(id);
  const select=get('channel');
  const first=Promise.withResolvers(), second=Promise.withResolvers();
  const tab={id:11,windowId:2,active:true,url:qn,status:'complete'};
  let calls=0;
  const chrome={
    permissions:{request:async()=>true,contains:async()=>true},
    windows:{get:async()=>({state:'normal'})},
    tabs:{getCurrent:async()=>({windowId:1}),query:async()=>[tab]},
    scripting:{executeScript:async()=>{
      ++calls;
      if (calls===1) {
        first.resolve();
        await second.promise;
      }
      return [{frameId:0,documentId:'one',result:{status:'identified',identity:'碧柔官方旗舰店'}}];
    }}
  };
  for (const [key,value] of Object.entries({window,document,Option,chrome})) {
    const previous=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  t.after(()=>window.close());
  await import('../extension/merchant-popup.mjs?device-change');
  const choose=host=>{
    select.selectedIndex=channels.findIndex(c=>c.host===host);
    select.dispatchEvent(new window.Event('change'));
  };
  choose('qn.taobao.com');
  const pending=get('inspect').onclick();
  await first.promise;
  window.dispatchEvent(new window.Event('workstation-device-changed'));
  assert.equal(select.selectedIndex,-1);
  assert.ok(get('inspect').disabled && get('preview').hidden && get('forget').hidden);
  choose('store.weixin.qq.com');
  second.resolve();
  await pending;
  assert.equal(calls,1);
  assert.equal(get('feedback').textContent,'');
  assert.match(get('domain').textContent,/微信小店/);
  assert.equal(get('preview').hidden,true);
  tab.url=wechat;
  chrome.scripting.executeScript=async()=>[{frameId:0,documentId:'two',result:{status:'page'}}];
  await get('inspect').onclick();
  assert.match(get('feedback').textContent,/尚无法核实当前店铺、已上架规格和售价/);
  window.dispatchEvent(new window.Event('workstation-device-changed'));
  assert.equal(get('feedback').textContent,'');
});
