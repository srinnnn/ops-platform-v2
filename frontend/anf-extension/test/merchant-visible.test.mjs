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

test('切换登记会清空弹窗，不让原用户的延迟回执覆盖新选择',async t=>{
  const html=readFileSync(new URL('../extension/popup.html',import.meta.url),'utf8');
  const {window}=new JSDOM(html);
  const {document,Option}=window;
  const get=id=>document.getElementById(id);
  const select=get('channel');
  const first=Promise.withResolvers(), second=Promise.withResolvers();
  const tab={id:11,url:qn,status:'complete'};
  let calls=0;
  const chrome={
    permissions:{request:async()=>true,contains:async()=>true},
    tabs:{query:async()=>[tab]},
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
