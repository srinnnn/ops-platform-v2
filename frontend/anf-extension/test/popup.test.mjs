import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {setImmediate as settled} from 'node:timers/promises';
import {runInNewContext} from 'node:vm';
import {channels} from '../extension/merchant-access.mjs';
import {readMerchantContext} from '../extension/merchant-context.mjs';
import {bapeSite} from '../extension/bape-page.mjs';

const {JSDOM} = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');
const root = new URL('../extension/', import.meta.url);
const source = file => readFileSync(new URL(file, root), 'utf8');
const manifest = JSON.parse(source('manifest.json'));
const getURL = path => 'chrome-extension://fixture/' + path;
const bapePermission=manifest.options_ui.page+'#bape';
let instance = 0;

async function openMerchant(panel) {
  const opened = new Promise(resolve => panel.addEventListener('toggle',resolve,{once:true}));
  panel.querySelector('summary').click();
  await opened;
  await settled();
}

async function openPage(t, tab={}, granted=true, page=manifest.options_ui.page) {
  const {window} = new JSDOM(source(page.split('#')[0]), {url: getURL(page)});
  const {document, Option} = window;
  const get = id => document.getElementById(id);
  const actions = () => [...get('actions').querySelectorAll('button')].filter(b => !b.hidden && !b.disabled);
  const state = {
    view: {state: 'connected', mode: 'active', name: '模拟设备', handle: 'device-1'},
    activity: {stage:'IDLE',deskOnline:true,pioneerOpen:false}, activityCalls: [],
    messages: [], requests: [], scripts: [], grants: [], granted
  };
  const chrome = {
    extension:{getViews:()=>[]},
    runtime: {
      id:'fixture',onMessage:{addListener:fn=>{state.deviceSignal=fn;},removeListener(){}},
      getManifest: () => manifest, getURL,
      async sendMessage({action, handle, kind}) {
        if(kind) {
          state.activityCalls.push(kind);
          if(kind==='bape-connect'&&state.connect)return state.connect();
          return structuredClone(kind==='status'?state.activity:{ok:true});
        }
        state.messages.push({action, handle});
        if(state.delay)return state.delay.promise;
        return structuredClone(state.view);
      }
    },
    permissions: {
      async request(scope){state.grants.push(scope);return state.granted;},
      async contains(){return state.granted;},
      async remove(scope){state.removed=scope;state.granted=false;return true;}
    },
    windows:{get:async()=>({state:state.minimized?'minimized':'normal'})},
    tabs: {getCurrent:async()=>({windowId:1}), async query(filter) {
      assert.deepEqual(filter,{active:true,windowType:'normal'});
      return [{id:1,windowId:1,active:true,status:'complete',url:getURL(page)},
        {id:11,windowId:2,active:true,status:'complete',url:'https://weisas-admin.baozun.com/newframe/#/commodity/price',...tab},
        ...state.extraTabs??[]];
    }},
    scripting: {async executeScript({func, args, world, target}) {
      assert.equal(world, 'ISOLATED');
      assert.equal(target.tabId, 11);
      state.scripts.push(func);
      const records = ['99.05', '101'].map((sale_price, i) =>
        ({item_code: 'A', item_id: '1', sku_code: 'A0' + i, sku_id: String(i + 1), sale_price}));
      const result = func.name==='readColumbiaList' ? {status:'preview',count:3,total:9}
        : func === readMerchantContext && args[0]==='columbia' ? {status:'page'}
        : func === readMerchantContext ? {status: 'identified', identity: args[0].toUpperCase() + '旗舰店'}
        : args.at(-1) ? {confirmed: true} : {total: 2, records, more: false, observed: null};
      return [{frameId: 0, documentId: 'merchant', result}];
    }}
  };
  const fetch = async url => {
    state.requests.push(url);
    throw Error('unexpected fetch');
  };
  // JSDOM does not load extension modules. Use the entry points referenced by
  // the real page and give each open a fresh module scope and Chrome fixture.
  for (const [key, value] of Object.entries({window, document, Option, chrome, fetch})) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable: true, value});
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
  }
  t.after(() => window.close());
  for (const script of document.scripts) {
    const file = script.getAttribute('src');
    if (script.type === 'module') await import(new URL(file + '?open=' + ++instance, root));
    else runInNewContext(source(file), {document, window, chrome, clearInterval, setInterval(fn,delay) {
      if(delay===1000)state.activityTick=fn;
      else if(delay===15000)state.setupTick=fn;
      else {assert.equal(delay,3000);state.tick=fn;}
    }});
  }
  await settled();
  return {window, get, actions, state};
}

test('弹窗只有连接状态，不含选项、业务、版本或更新操作', async t => {
  const {window,get, state} = await openPage(t,{},true,manifest.action.default_popup);
  assert.match(get('connections').textContent,/中台工作台/);
  assert.equal(window.document.querySelector('button,details,select,form,a,#version,#bape-setup'),null);
  assert.doesNotMatch(window.document.body.textContent,/登记|授权|核价|检查|任务|版本|更新/);
  assert.deepEqual(state.messages,[]);
  assert.deepEqual(state.activityCalls,['status']);
  assert.deepEqual(state.requests, []);
});

test('常规选项保留 Rapido 连接，不要求 BAPE 手动登记或检查', async t=>{
  const {get,state,actions}=await openPage(t,{},false);
  assert.match(get('detail').textContent,/暂停连接.*Rapido/);
  assert.doesNotMatch(get('detail').textContent,/授权与检查|选择|登记本机/);
  state.view={state:'empty',mode:'empty'};
  state.tick();
  await settled();
  assert.match(get('detail').textContent,/BAPE 核价请直接在中台开始/);
  assert.deepEqual(actions().map(button=>button.textContent),['登记本机接收复查任务']);
  assert.deepEqual(state.messages.map(message=>message.action),['view','view']);
  assert.equal(get('merchant').open,false);
  assert.equal(get('channel').selectedIndex,-1);
  assert.deepEqual(state.scripts,[]);
  assert.deepEqual(state.requests,[]);
});

test('从中台打开本人授权，只在点击时请求智慧商城并继续连接，无商家检查和登记操作',async t=>{
  const {window,get,state}=await openPage(t,{},true,bapePermission);
  const {document}=window;
  assert.equal(document.querySelector('main').hidden,false);
  assert.equal(document.querySelector('select,details,dialog,#device,#actions'),null);
  assert.equal(document.querySelectorAll('button').length,1);
  assert.doesNotMatch(document.body.textContent,/登记|选择|前台|检查商家|Rapido/);
  assert.match(get('detail').textContent,/已授权访问智慧商城.*店铺 22.*中台确认导出/);
  assert.equal(get('inspect').textContent,'确认连接中台');
  assert.deepEqual(state.grants,[]);
  assert.deepEqual(state.activityCalls,[]);
  assert.equal(state.tick,undefined);
  get('inspect').click();
  get('inspect').click();
  await settled();
  assert.deepEqual(state.grants,[bapeSite]);
  assert.deepEqual(state.activityCalls,['bape-connect']);
  assert.deepEqual(state.messages,[]);
  assert.deepEqual(state.scripts,[]);
  assert.equal(get('inspect').hidden,true);
  assert.match(get('feedback').textContent,/返回中台继续核价/);
});

test('本人拒绝授权不发连接请求，再次允许后只发一次',async t=>{
  const {get,state}=await openPage(t,{},false,bapePermission);
  assert.equal(get('inspect').textContent,'允许访问智慧商城');
  await get('inspect').onclick();
  assert.deepEqual(state.activityCalls,[]);
  assert.match(get('feedback').textContent,/未获得访问权限.*重新授权/);
  assert.equal(get('inspect').disabled,false);
  state.granted=true;
  await get('inspect').onclick();
  assert.deepEqual(state.activityCalls,['bape-connect']);
});

test('常规选项仍可仅撤销智慧商城授权，不发起商家检查或连接',async t=>{
  const {get,state}=await openPage(t,{title:'BAPE旗舰店-智慧商城'});
  await openMerchant(get('merchant'));
  assert.equal(get('forget').hidden,false);
  await get('forget').onclick();
  assert.deepEqual(state.removed,{origins:bapeSite.origins});
  assert.equal(get('forget').hidden,true);
  assert.match(get('feedback').textContent,/已撤销.*其他品牌/);
  assert.deepEqual(state.activityCalls,[]);
  assert.deepEqual(state.scripts,[]);
  assert.deepEqual(state.grants,[]);
});

test('未收到连接回执回中台核对，不重复申请或报告已连接',async t=>{
  const {get,state}=await openPage(t,{},true,bapePermission);
  state.connect=async()=>{throw Error('closed');};
  await get('inspect').onclick();
  get('inspect').click();
  assert.deepEqual(state.activityCalls,['bape-connect']);
  assert.match(get('feedback').textContent,/连接结果待确认.*返回中台/);
  assert.doesNotMatch(get('feedback').textContent,/已连接|继续核价/);
});

test('本人授权过程中切换使用人，迟到的结果不得触发连接',async t=>{
  const {get,state}=await openPage(t,{},true,bapePermission);
  const pending=get('inspect').onclick();
  state.deviceSignal({kind:'workstation-device-changed'},{id:'fixture'});
  await pending;
  assert.deepEqual(state.activityCalls,[]);
  assert.match(get('feedback').textContent,/使用人已变更/);
});

test('切换品牌清除已核实的店铺与预览结果，重新检查后仅在本机展示销售价', async t => {
  const {window, get, state} = await openPage(t);
  await openMerchant(get('merchant'));
  const select = get('channel');
  assert.deepEqual([...select.options].map(option => option.text), channels.map(c => c.label));
  async function choose(brand) {
    select.selectedIndex = channels.findIndex(c => c.brand === brand);
    select.dispatchEvent(new window.Event('change'));
    await settled();
    assert.equal(get('preview').hidden, true);
    assert.equal(get('feedback').textContent, '');
  }
  await choose('bape');
  assert.match(get('domain').textContent,/核价请直接在中台开始.*预览/);
  get('inspect').click();
  await settled();
  assert.match(get('feedback').textContent, /BAPE旗舰店/);
  assert.match(get('feedback').textContent, /回中台逐单确认导出.*无需预览.*清空筛选/);
  assert.equal(get('preview').hidden, false);
  await choose('aape');
  assert.doesNotMatch(get('domain').textContent,/店铺 22|BAPE/);
  get('preview').click();
  await settled();
  assert.equal(state.scripts.length, 1);
  get('inspect').click();
  await settled();
  assert.doesNotMatch(get('feedback').textContent,/逐单确认导出/);
  assert.equal(get('preview').hidden, false);
  get('preview').click();
  assert.equal(select.disabled, true);
  assert.equal(get('stop-preview').hidden, false);
  await new Promise(resolve => {
    const observer = new window.MutationObserver(() => {
      if (!select.disabled) { observer.disconnect(); resolve(); }
    });
    observer.observe(select, {attributes: true, attributeFilter: ['disabled']});
  });
  assert.match(get('feedback').textContent, /AAPE旗舰店.*2 条.*99\.05 至 101\.00 元.*未上传/);
  assert.equal(get('preview').hidden, true);
  assert.equal(get('stop-preview').hidden, true);
  await choose('bape');
  assert.deepEqual(state.requests, []);
  assert.deepEqual(state.messages.map(m => m.action), ['view']);
});

test('停收未确认时只显示重新确认停收和解除登记，重试仍使用原登记', async t => {
  const {get, actions, state} = await openPage(t);
  const labels = () => actions().map(b => b.textContent);
  assert.match(get('title').textContent, /已连接/);
  Object.assign(state.view, {state: 'pauseUnconfirmed', mode: 'pauseUnconfirmed'});
  actions().find(b => b.textContent === '暂停连接').click();
  await settled();
  assert.match(get('detail').textContent, /未确认停止接单/);
  assert.deepEqual(labels(), ['重新确认停收', '解除登记']);
  Object.assign(state.view, {state: 'paused', mode: 'paused'});
  actions()[0].click();
  await settled();
  assert.deepEqual(state.messages.slice(1), Array(2).fill({action: 'pause', handle: 'device-1'}));
  assert.deepEqual(labels(), ['恢复连接', '解除登记']);
});

test('仅在连接有效且 Rapido 等待本人登录时展示登录入口，离线或转人工复核后隐藏', async t => {
  const {get, state} = await openPage(t);
  assert.equal(get('login').hidden, true);
  state.view.coupon = 'login';
  state.tick();
  await settled();
  assert.equal(get('login').hidden, false);
  assert.equal(get('login').href, 'https://innoadmin.innourl.cn/inno/bonus.php?from=pre');
  assert.match(get('title').textContent, /等待本人登录/);
  state.view.state = 'offline';
  state.tick();
  await settled();
  assert.equal(get('login').hidden, true);
  Object.assign(state.view, {state: 'connected', coupon: 'review', reviewed: {done: 2, total: 3}});
  state.tick();
  await settled();
  assert.equal(get('login').hidden, true);
  assert.match(get('detail').textContent, /已复核 2 \/ 3 张/);
  assert.deepEqual(state.messages.map(m => m.action), ['view', 'view', 'view', 'view']);
});

for(const [brand,tab,granted] of [
  ['rituals',{title:'RITUALS旗舰店-智慧商城'},true],
  ['columbia',{url:'https://master.weimob.com/'},true],
  ['biore',{url:'https://qn.taobao.com/home.htm/coupon'},false]
])test('打开检查面板时只推荐已授权业务，不自动读页面 '+brand,async t=>{
  const {window,get,state}=await openPage(t,tab,granted);
  const panel=get('merchant');
  await openMerchant(panel);
  assert.equal(state.scripts.length,0);
  assert.equal(get('inspect').disabled,!granted);
  assert.equal(get('channel').selectedIndex,granted?channels.findIndex(c=>c.brand===brand):-1);
  if(!granted)return;
  get('inspect').click();
  await settled();
  if(brand==='columbia') {
    assert.match(get('feedback').textContent,/本页已核对 3 张.*共 9 张.*尚未核实店铺/);
    assert.equal(get('preview').hidden,true);
  } else {
    assert.equal(get('preview').hidden,false);
    get('channel').selectedIndex=channels.findIndex(c=>c.host==='store.weixin.qq.com');
    get('channel').dispatchEvent(new window.Event('change'));
    await settled();
    get('inspect').click();
    await settled();
    assert.equal(get('preview').hidden,true);
  }
  assert.deepEqual(state.requests,[]);
});

test('扩展选项保留 Rapido 接单，不读活动任务，换人后不沿用账号、店铺和旧进度',async t=>{
  const {window,get,state}=await openPage(t);
  const ids=[...window.document.querySelectorAll('[id]')].map(node=>node.id);
  assert.equal(ids.length,new Set(ids).size);
  assert.deepEqual(manifest.options_ui,{page:'options.html',open_in_tab:true});
  assert.deepEqual(state.activityCalls,[]);
  assert.deepEqual(state.messages.map(m=>m.action),['view']);
  assert.equal(window.document.title,'员工数字工作站 · 扩展选项');
  assert.equal(window.document.querySelector('#activity,#desk,#pioneer,#version,iframe'),null);
  assert.equal(window.document.querySelectorAll('form').length,1);
  assert.equal(window.document.querySelector('form').method,'dialog');
  assert.ok([...window.document.querySelectorAll('a')].every(link=>
    link.origin==='https://innoadmin.innourl.cn' && link.target==='_blank' && link.rel==='noopener noreferrer'));
  state.activity={stage:'READ',brand:'ANF',activityId:'P110',read:100,total:117,deskOnline:true,pioneerOpen:true};
  state.view={...state.view,coupon:'review',reviewed:{done:2,total:4},taskTail:'Q1',deviceTail:'b374c2',expires:'2027-01-01T00:00:00Z'};
  assert.equal(state.activityTick,undefined);
  state.tick();
  await settled();
  assert.equal(get('scope'),null);
  assert.equal(get('task'),null);
  assert.equal(get('numbers'),null);
  assert.match(get('device-task').textContent,/Q1/);
  assert.match(get('name').textContent,/登记尾号 b374c2/);
  assert.match(get('detail').textContent,/2 \/ 4/);
  assert.equal(get('device-scope').textContent,'本次登录');
  assert.equal(get('device-info').hidden,false);
  let changed=0;
  window.addEventListener('workstation-device-changed',()=>changed++);
  state.tick();
  await settled();
  assert.equal(changed,0);
  state.activity={stage:'IDLE',deskOnline:true,pioneerOpen:true};
  state.view={mode:'empty',state:'revoked'};
  state.tick();
  await settled();
  assert.equal(changed,1);
  for(const id of ['device-task','name'])assert.equal(get(id).textContent,'');
  assert.equal(get('device-info').hidden,true);
  assert.doesNotMatch(window.document.body.textContent,/P110|Q1|b374c2|100 \/ 117/);
  assert.equal(get('stage'),null);
});

test('Rapido 接单权限被拒时说明保留连接与恢复入口，不自动发起授权',async t=>{
  const {get,state,actions}=await openPage(t);
  state.view.coupon='rapidoDenied';
  state.tick();
  await settled();
  assert.match(get('title').textContent,/Rapido.*未获授权/);
  assert.match(get('detail').textContent,/仍已连接.*核实状态/);
  assert.equal(get('login').hidden,true);
  assert.deepEqual(state.scripts,[]);
  assert.ok(state.messages.every(item=>item.action==='view'));
  actions().find(button=>button.textContent==='核实状态').click();
  await settled();
  assert.equal(state.messages.at(-1).action,'check');
});

test('换人通知马上清掉设备和商家预览，迟到的选项页回执无法恢复旧记录',async t=>{
  const {window,get,state,actions}=await openPage(t);
  await openMerchant(get('merchant'));
  const channel=get('channel');
  channel.selectedIndex=channels.findIndex(c=>c.brand==='bape');
  channel.dispatchEvent(new window.Event('change'));
  await settled();
  get('inspect').click();
  await settled();
  assert.match(get('feedback').textContent,/BAPE旗舰店/);
  state.activity={stage:'READ',brand:'ANF',activityId:'P110',read:100,total:117};
  state.view={...state.view,coupon:'review',reviewed:{done:2,total:4},taskTail:'Q1',deviceTail:'b374c2'};
  assert.equal(state.activityTick,undefined);state.tick();
  await settled();
  const previous=state.view;
  const signal={kind:'workstation-device-changed'};
  for(const sender of [{id:'other'},{id:'fixture',tab:{id:1}}])state.deviceSignal(signal,sender);
  assert.match(get('device-task').textContent,/Q1/);
  assert.equal(get('task'),null);
  const late=state.delay=Promise.withResolvers();
  state.tick();
  state.view={mode:'switched',state:'switched'};
  state.activity={stage:'IDLE'};
  state.deviceSignal(signal,{id:'fixture'});
  assert.match(get('title').textContent,/使用人已变更/);
  assert.equal(actions().length,0);
  assert.equal(get('feedback').textContent,'');
  assert.equal(get('device-info').hidden,true);
  late.resolve(previous);
  await settled();
  assert.doesNotMatch(window.document.body.textContent,/P110|Q1|b374c2|100 \/ 117|BAPE旗舰店/);
  assert.match(get('title').textContent,/使用人已变更/);
});

test('选项页仅允许检查另一个窗口唯一的前台商家页，预览必须沿用原页',async t=>{
  const tab={url:'https://weisas-admin.baozun.com/newframe/#/commodity/price',title:'BAPE旗舰店-智慧商城'};
  const {get,state}=await openPage(t,tab);
  await openMerchant(get('merchant'));
  for(const change of [{active:false},{discarded:true},{pendingUrl:'https://example.invalid/'},{windowId:1}]) {
    Object.assign(tab,change);
    await get('inspect').onclick();
    for(const key of Object.keys(change))delete tab[key];
  }
  state.minimized=true;
  await get('inspect').onclick();
  state.minimized=false;
  state.extraTabs=[{...tab,id:12,active:true,windowId:3,status:'complete'}];
  await get('inspect').onclick();
  assert.match(get('feedback').textContent,/只有一个窗口/);
  assert.deepEqual(state.scripts,[]);
  state.extraTabs=[];
  await get('inspect').onclick();
  assert.equal(get('preview').hidden,false);
  assert.equal(get('merchant').dataset.activePlatform,undefined);
  tab.id=12;
  await get('preview').onclick();
  assert.match(get('feedback').textContent,/未提交结果/);
  assert.equal(state.scripts.length,1);
});

test('定位唯一商家页后仅在本次读取中显示注册平台，结束后立即清空',async t=>{
  const {get,state}=await openPage(t,{title:'BAPE旗舰店-智慧商城'});
  await openMerchant(get('merchant'));
  const ack=Promise.withResolvers(),stop=Promise.withResolvers();
  const run=chrome.scripting.executeScript;
  chrome.scripting.executeScript=async args=>{
    ack.resolve();
    await stop.promise;
    return run(args);
  };
  const pending=get('inspect').onclick();
  await ack.promise;
  assert.equal(get('merchant').dataset.activePlatform,'智慧商城');
  stop.resolve();
  await pending;
  assert.equal(state.scripts.length,1);
  assert.equal(get('merchant').dataset.activePlatform,undefined);
});

test('扩展选项解除登记仍要求本人确认，取消不发送，确认只作用于当前登记',async t=>{
  const {window,state,actions}=await openPage(t);
  const dialog=window.document.querySelector('dialog');
  dialog.showModal=()=>{dialog.open=true;};
  const choose=value=>{
    actions().find(button=>button.textContent==='解除登记').click();
    assert.equal(dialog.open,true);
    assert.match(dialog.textContent,/模拟设备/);
    dialog.open=false;
    dialog.returnValue=value;
    dialog.onclose();
  };
  choose('cancel');
  assert.deepEqual(state.messages.map(m=>m.action),['view']);
  choose('confirm');
  await settled();
  assert.deepEqual(state.messages.slice(1),[{action:'revoke',handle:'device-1'}]);
});
