import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';

const {JSDOM} = createRequire(new URL('../frontend/package.json', import.meta.url))('jsdom');
const script = readFileSync(new URL('./extension/pioneer.js', import.meta.url), 'utf8');
const shop = 'HCO微信小程序旗舰店';
const detail = '促销详情 有效日期：2026年 促销ID：P33659 展示标签：无 适用店铺 店铺范围：以下指定店铺' + shop + ' 可见范围';
const url = '/marketing/promotion/list';
function setup(t) {
  const dom = new JSDOM('<div class="unex-org-select"><span class="ant-select-selection-selected-value">' +
    shop + '</span><button role="combobox" aria-owns="stores">切换</button></div><main>' +
    '<form><div class="ant-form-item"><label>促销ID：</label><input></div>' +
    '<button type="button">查 询</button></form><table><tbody></tbody></table>' +
    '<div class="ant-pagination">共 2 条</div></main>', {url: 'https://pioneer.baozun.com' + url});
  const {window} = dom;
  t.after(() => window.close());
  const {document} = window;
  Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  window.HTMLElement.prototype.getClientRects = function(){return this.closest('[hidden]') ? [] : [1];};
  let handler, connect, now = 1;
  const runtime = {id:'test',onMessage:{addListener(fn){handler=fn;}},onConnect:{addListener(fn){connect=fn;}}};
  runInNewContext(script,{window,document,location:window.location,chrome:{runtime},Date:{now:()=>now},MutationObserver:window.MutationObserver,setTimeout,clearTimeout,AbortController,TextEncoder,getComputedStyle:window.getComputedStyle.bind(window)});
  const call = (opts={}, sender={id:'test'}) => {
    let value;
    handler({kind:'navigate',brand:'HCO',activityId:'P33659',allowSwitch:true,...opts},sender,v=>{value=v;});
    return value;
  };
  const get = x=>document.querySelector(x);
  const events=[];
  document.addEventListener('click',e=>events.push(e.target.textContent));
  document.addEventListener('input',e=>events.push(e.target.value));
  const collect = () => new Promise(resolve=>{
    let receive;
    connect({name:'anf-pioneer',sender:{id:'test'},onDisconnect:{addListener(){}},
      onMessage:{addListener(fn){receive=fn;}},postMessage(msg){if(msg.kind==='result')resolve(msg);}});
    receive({brand:'HCO',activityId:'P33659'});
  });
  return {window,call,get,events,collect,advance(){now+=15001;}};
}

test('仅允许扩展后台在明确委派的标签页进行操作', t=>{
  const {call,events}=setup(t);
  assert.equal(call({},{id:'test',tab:{id:1}}),undefined);
  assert.equal(call({},{id:'other'}),undefined);
  assert.equal(call({allowSwitch:null}),'error');
  assert.equal(call({activityId:'bad'}),'error');
  assert.equal(call({kind:'probe'}),'other');
  assert.deepEqual(events,[]);
});

test('登录、授权未确认时不发送查询，恢复后唯一查询，只打开对应行的查看', t=>{
  const {call,get,events,window}=setup(t);
  get('main').insertAdjacentHTML('beforeend','<div role="alert">登录失效</div>');
  assert.equal(call(),'login');
  get('[role="alert"]').textContent='暂无权限';
  assert.equal(call(),'denied');
  get('[role="alert"]').remove();
  get('main').className='ant-spin-spinning';
  assert.equal(call(),'loading');
  assert.deepEqual(events,[]);
  get('main').className='';
  assert.equal(call(),'loading');
  assert.deepEqual(events,['P33659']);
  assert.equal(call(),'loading');
  assert.equal(call(),'loading');
  get('tbody').innerHTML='<tr class="ant-table-row" data-row-key="P123"><td>P33659</td><td><a>查看</a><a>更多</a></td></tr>';
  get('.ant-pagination').textContent='共 1 条';
  assert.equal(call(),'loading');
  assert.deepEqual(events,['P33659','查 询']);
  get('tr').setAttribute('data-row-key','P33659');
  assert.equal(call(),'loading');
  assert.equal(call(),'loading');
  assert.deepEqual(events,['P33659','查 询','查看']);
  window.history.replaceState({},'', '/marketing/promotion/detail?id=P33659&isView=true');
  get('main').textContent=detail;
  assert.equal(call(),'matched');
  get('main').insertAdjacentHTML('beforeend','<input type=password>');
  assert.equal(call(),'login');
  assert.equal(call({kind:'probe'}),'login');
  get('input').remove();
  get('span').textContent='其他店';
  assert.notEqual(call(),'matched');
});

test('切换店铺仅一次，禁止在原列表继续操作',t=>{
  const {call,get,events}=setup(t);
  get('span').textContent='其他店';
  assert.equal(call(),'shop');
  assert.equal(call(),'shop');
  get('main').insertAdjacentHTML('afterend','<ul id="stores"><li role="option">'+shop+' 店铺</li></ul>');
  assert.equal(call(),'shop');
  assert.equal(call(),'shop');
  get('span').textContent=shop;
  assert.equal(call(),'other');
  assert.deepEqual(events,['切换',shop+' 店铺']);
});

test('没有目标店铺、名称仅部分匹配不切换',t=>{
  const {call,get,events}=setup(t);
  get('span').textContent='其他店';
  assert.equal(call(),'shop');
  get('main').insertAdjacentHTML('afterend','<ul id="stores"><li role="option">'+shop+'测试店</li></ul>');
  assert.equal(call(),'denied');
  assert.deepEqual(events,['切换']);
});

test('详情地址、页面和店铺须同时一致',t=>{
  const {window,call,get}=setup(t);
  get('main').textContent=detail;
  window.history.replaceState({},'', '/marketing/promotion/detail?id=P123&isView=true');
  assert.equal(call(),'error');
  window.history.replaceState({},'', '/marketing/promotion/detail?id=P33659&isView=false');
  assert.equal(call(),'error');
  window.history.replaceState({},'', '/marketing/promotion/detail?id=P33659&isView=true');
  assert.equal(call(),'matched');
  get('main').textContent=detail.replace(shop,'其他店');
  assert.equal(call(),'denied');
});

test('多标签页禁切店时既不展开也不选择，已选店一致时可以查询', t=>{
  const {call,get,events}=setup(t);
  get('span').textContent='其他店';
  assert.equal(call({allowSwitch:false}),'shop');
  assert.deepEqual(events,[]);
  get('span').textContent=shop;
  assert.equal(call({allowSwitch:false}),'loading');
  assert.deepEqual(events,['P33659']);
});
test('打开切店下拉时出现其他标签页立即停止切换', t=>{
  const {call,get,events}=setup(t);
  get('span').textContent='其他店';
  assert.equal(call(),'shop');
  get('main').insertAdjacentHTML('afterend','<ul id="stores"><li role="option">'+shop+' 店铺</li></ul>');
  assert.equal(call({allowSwitch:false}),'shop');
  assert.deepEqual(events,['切换']);
});
test('查询长时间未返回匹配项仅允许重查一次', t=>{
  const {call,advance,events}=setup(t);
  call();
  call();
  advance();
  assert.equal(call(),'loading');
  advance();
  assert.equal(call(),'error');
  assert.equal(call(),'error');
  assert.deepEqual(events,['P33659','查 询','查 询']);
});
test('采集中的登录失效可以识别，拒绝回传部分商品，恢复后从头查询', async t=>{
  const {get,collect,call,events}=setup(t);
  get('main').insertAdjacentHTML('beforeend','<div id="details">'+detail+'<button type="button">查看已选分类</button></div>');
  get('#details button').onclick=()=>get('main').insertAdjacentHTML('afterend','<div role="alert">登录失效</div>');
  const result = await collect();
  assert.equal(result.ok,false);
  assert.equal(result.reason,'login');
  assert.equal(result.capture,undefined);
  assert.equal(call(),'login');
  get('[role=alert]').remove();
  get('#details').remove();
  assert.equal(call(),'loading');
  assert.deepEqual(events,['查看已选分类','P33659']);
});
