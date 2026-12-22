import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {webcrypto as crypto} from 'node:crypto';

const src = name => readFileSync(new URL('./extension/' + name, import.meta.url), 'utf8');
const origin = 'https://rscsiyu-sit.baozun.com';
const shop = 'https://weisas-admin.baozun.com';
const fixture = 'https://bape-merchant.test';
const brand = 'b3fcfcc319ba669fae2a92780cc62601';
const app = 'p3-bape-promotion-config';
const endpoint = origin + '/api/p3/v1/brands/' + brand + '/' + app;
const url = origin + '/workspace/create?brand_id=' + brand + '&module=P3&application_id=' + app;
const message = {type:'OPS_BAPE_COUPON_READ', id:'a'.repeat(32), task_id:'b'.repeat(64), revision:9, kind:'COUPON'};
const command = {task_id:message.task_id, action:'collect', environment:'readonly', kind:'COUPON', store_id:'123', codes:['0001']};
const ready = {state:'ready',store_id:'123',items:[{code:'0001',sale:1,warehouse:0}]};
const ticket = 'c'.repeat(32);
const pause = () => new Promise(resolve => setImmediate(resolve));

function desk(options = {}) {
  const location = new URL(url);
  const data = {calls:[], external:[], messages:[], results:[], location, dataset:{}};
  const window = {
    addEventListener(type, fn) { assert.equal(type, 'message'); data.receive = fn; },
    postMessage(value, to) { assert.equal(to, origin); data.results.push(structuredClone(value)); }
  };
  window.top = options.frame ? {} : window;
  const evidence = {revision:10, ticket, command:{...command, ...options.command}, ...options.receipt};
  async function fetch(to, config) {
    const body = JSON.parse(config.body);
    const response = value => ({ok:true, url:to, status:200, json:async () => value});
    assert.equal(config.redirect,'error');
    assert.equal(config.method,'POST');
    assert.equal(config.cache,'no-store');
    if (to === endpoint) {
      assert.equal(config.headers['X-CSRF-Token'], 'public-check');
      assert.equal(config.credentials, 'same-origin');
      data.calls.push(body);
      if (options.interrupt === body.operation) throw Error();
      return response(body.operation === 'claim' ? evidence : {});
    }
    assert.equal(to, fixture + '/bridge/' + evidence.command.action);
    assert.equal(config.credentials,'omit');
    assert.equal(config.headers['X-CSRF-Token'], undefined);
    data.external.push(body);
    if (options.interrupt === 'fixture') throw Error();
    return response(options.observation || ready);
  }
  const cookieStore = {get:async key => {
    assert.equal(key,'__Host-ops-core-csrf');
    return options.unauthorized ? undefined : {value:'public-check'};
  }};
  const runtime = {
    getManifest:() => ({host_permissions:options.isolated ? [fixture + '/*'] : []}),
    sendMessage:async m => { data.messages.push(structuredClone(m)); return options.observation || ready; }
  };
  runInNewContext(src('bape-desk.js'), {window, document:{documentElement:{dataset:data.dataset}},
    location, chrome:{runtime}, fetch, cookieStore, AbortSignal, URLSearchParams});
  data.post = (changes={},event={}) => data.receive({source:window,origin,data:{...message,...changes}, ...event});
  return data;
}

test('P3 只允许本人页面同窗口、同源、单一作用域发起，拒绝传业务参数、指令、地址', async () => {
  assert.equal(desk({frame:true}).receive, undefined);
  const d = desk();
  assert.equal(d.dataset.bapeCouponReader, '1');
  await d.post({}, {source:{}});
  await d.post({}, {origin:shop});
  for (const invalid of [{kind:'AAPE'}, {revision:0}, {revision:1.1}, {task_id:'x'}, {id:'invalid'},
    {codes:['x']}, {command}, {url:shop}, {operation:'apply'}]) await d.post(invalid);
  for (const invalid of [url.replace('P3','P4'),url.replace(brand,'fake'),url.replace(app,'other'),
    url.replace('create','home'),url + '&module=P3']) {
    d.location.href = invalid;
    await d.post();
  }
  assert.deepEqual([d.calls,d.external,d.messages,d.results],[[],[],[],[]]);
  const denied = desk({unauthorized:true});
  await denied.post();
  assert.deepEqual(denied.calls,[]);
});

test('只读取当前任务服务端授权批次，回执直接回中台，不通过页面传输商品或凭据', async () => {
  const d = desk();
  await Promise.all([d.post(), d.post()]);
  assert.deepEqual(d.calls,[{kind:'COUPON', task_id:message.task_id, operation:'claim', revision:9},
    {kind:'COUPON', task_id:message.task_id, operation:'report', revision:10, ticket, observation:ready}]);
  assert.deepEqual(d.messages,[{kind:'bape-collect',store_id:'123',codes:['0001']}]);
  assert.deepEqual(d.results,[{type:'OPS_BAPE_COUPON_RESULT',id:message.id,report:{state:'saved'}}]);
  assert.deepEqual(d.external,[]);
});

test('真实域不得写，无测试权限时隔离商家也不可达，陈旧及不完整回执拒绝执行', async () => {
  for (const config of [{command:{action:'apply'}}, {command:{environment:'isolated'}},
    {command:{environment:'real'}}, {command:{kind:'SALE'}}, {receipt:{ticket:null}},
    {receipt:{revision:8}}, {receipt:{revision:9}}, {receipt:{revision:11}},
    {command:{task_id:undefined}}, {command:{task_id:'d'.repeat(64)}}, {receipt:{task_id:'c'.repeat(64)}}]) {
    const d = desk(config);
    await d.post();
    assert.deepEqual(d.external,[]);
    assert.deepEqual(d.messages,[]);
    assert.equal(d.results[0].report.state,'failed');
  }
});

test('三类隔离任务按固定动作发送，空编码的执行、核实与复查不必重新领取商品列表', async () => {
  for (const kind of ['COUPON','LADDER','SALE']) {
    for (const action of ['collect','apply','verify','reconcile']) {
      const cmd = {...command, environment:'isolated', kind, action, codes:action === 'collect' ? ['0001'] : []};
      const d = desk({command:cmd, isolated:true});
      await d.post({kind});
      assert.deepEqual(d.external,[cmd]);
      assert.deepEqual(d.messages,[]);
      assert.equal(d.results[0].report.state,'saved');
    }
  }
});

test('登录中断、换店、执行结果不明都回传原任务，响应丢失绝不重放', async () => {
  for (const state of ['login','mismatch','unknown','failed']) {
    const d = desk({observation:{state}});
    await d.post();
    assert.deepEqual(d.calls[1].observation,{state});
    assert.equal(d.results[0].report.state,state);
  }
  for (const interrupt of ['claim','fixture','report']) {
    const d = desk({interrupt, isolated:true, command:{environment:'isolated',action:'apply'}});
    await d.post();
    assert.equal(d.external.length,interrupt === 'claim' ? 0 : 1);
    assert.equal(d.calls.length,interrupt === 'claim' ? 1 : 2);
    if (interrupt === 'fixture') assert.deepEqual(d.calls[1].observation,{state:'unknown'});
    assert.equal(d.results[0].report.state,'unknown');
  }
});

function browser({online=true,active=false}={}) {
  let listener;
  const runtime = {id:'ext',onMessage:{addListener(fn){listener=fn;}}};
  const sent=[],closed=[],created=[];
  const tabs = {onRemoved:{addListener(){}},
    async sendMessage(id,m) {
      sent.push([id,m.kind]);
      if (id===8) return m.kind==='bape-present' ? {online} : null;
      if (id===9 && m.kind==='bape-owned') return {owned:true};
      if (id===9 && m.kind==='bape-query') return ready;
    },
    async create(args){created.push(args);return {id:9};},
    async get(){return {active};},
    async remove(id){closed.push(id);}
  };
  runInNewContext(src('bape-browser.js'),{chrome:{runtime,tabs},crypto,setTimeout});
  listener({kind:'bape-shop'}, {id:'ext',frameId:0,origin:shop,url:shop+'/newframe/',tab:{id:8}},()=>{});
  return {sent,closed,created,send:(options={},sender={}) => new Promise(resolve => {
    const waiting = listener({...command,kind:'bape-collect',...options},
      {id:'ext',frameId:0,origin,url,tab:{id:7},...sender}, value => resolve(structuredClone(value)));
    if (!waiting) resolve(null);
  })};
}

test('只允许在插件专用的后台商品库中查询，保留用户原页和主动接管的页面', async () => {
  const b = browser();
  assert.equal(await b.send({}, {frameId:1}),null);
  assert.equal(await b.send({}, {origin:shop}),null);
  assert.equal((await b.send({codes:['1','1']})).state,'failed');
  assert.deepEqual(await b.send(),ready);
  assert.deepEqual(b.closed,[9]);
  assert.equal(b.created.length,1);
  assert.equal(b.created[0].active,false);
  assert.match(b.created[0].url,/^https:\/\/weisas-admin\.baozun\.com\/newframe\/\?opsBapeReader=[a-f0-9]{32}#\/commodity\/commoditylibrary$/);
  assert.deepEqual(b.sent.filter(([id])=>id===8),[[8,'bape-present']]);
  const offline = browser({online:false});
  assert.equal((await offline.send()).state,'login');
  assert.deepEqual(offline.created,[]);
  const user = browser({active:true});
  await user.send();
  assert.deepEqual(user.closed,[]);
});

test('正式包跨站点边界固定，商城脚本不读凭据、不生成主动商家请求', () => {
  for (const file of ['bape-browser.js','bape-desk.js','bape-shop.js','bape-observe.js']) {
    assert.doesNotMatch(src(file), /document\.cookie|sessionStorage|localStorage|Authorization|[gG]etRequestHeader|[gG]etResponseHeader|sendBeacon|WebSocket|eval\(|debugger|nativeMessaging/);
    if (file !== 'bape-desk.js') assert.doesNotMatch(src(file),/cookieStore|\.fetch\(|new XMLHttpRequest|https:\/\/bape-merchant\.test/);
  }
  assert.equal(JSON.stringify(JSON.parse(src('manifest.json'))).includes('bape-merchant.test'),false);
});

function catalogue(mode) {
  const marker = '1'.repeat(32);
  const base = shop + '/newframe/';
  const location = new URL(base + (mode === 'regular' ? '' : '?opsBapeReader=' + marker) + '#/commodity/commoditylibrary');
  const listeners = new Set();
  const requests = [], outputs = [];
  const detail = shop + '/api/admin/v1/store/detail';
  const items = shop + '/api/admin/v1/item/list';
  const load = path => ({statusCode:'100010',data:path === detail ?
    {id:mode === 'wrong' || (mode === 'switched' && requests.length > 1) ? 125 : 123, name:'Bape商城', private:'must-not-be-reported'} :
    {list:selected === '2' ? [{code:mode === 'another-code' ? '1' : input.value, arbitrary:'must-not-be-reported'}] : [],
      paginator:{page:1,limit:10,totalCount:Number(selected === '2'),totalPages:Number(selected === '2'),
        hasNextPage:mode === 'incomplete'}}});
  const window = {addEventListener(type,listener){listeners.add(listener);},
    removeEventListener(type,listener){listeners.delete(listener);},
    postMessage(data,to) {
      assert.equal(to,shop);
      outputs.push(structuredClone(data));
      queueMicrotask(()=>[...listeners].forEach(listener=>listener({data,origin:shop,source:window})));
    },
    async fetch(path,init) {
      requests.push({url:path,method:init?.method || 'GET'});
      return {url:path, status:200, clone:()=>({json:async()=>load(path)})};
    }
  };
  window.top = window;
  const original = window.fetch;
  class Request {
    open(method,url){this.method=method;this.responseURL=url;}
    send(){
      requests.push({url:this.responseURL,method:this.method});
      this.status=200;
      this.responseText=JSON.stringify(load(this.responseURL));
      if (mode === 'redirect') this.responseURL+='?redirected';
      queueMicrotask(()=>this.handler?.());
    }
    addEventListener(type,fn){assert.equal(type,'load');this.handler=fn;}
  }
  class Input {
    set value(code){this.code=code;}
    get value(){return this.code;}
    focus(){}
    getClientRects(){return [1];}
    dispatchEvent(e){assert.equal(e.type,'input');}
  }
  let selected = '2', listener;
  const input = new Input();
  const runtime = {id:'test',onMessage:{addListener(fn){listener=fn;}},sendMessage:async()=>({ok:true})};
  const tab = (status,label) => ({innerText:label,getClientRects:()=>[1],
    getAttribute:()=>String(selected === status), click(){selected=status;}});
  const button = {innerText:'查 询',isConnected:true,getClientRects:()=>[1],click(){
    const body = JSON.stringify({code:input.value, page:1,pageSize:10, listStatus:selected,
      ...(mode === 'extra-filter' ? {category:'1'} : {})});
    if (mode === 'fetch') window.fetch(items,{method:'POST',body});
    else {const xhr = new Request(); xhr.open('POST',items); xhr.send(body);}
    if (mode === 'switched') {
      const xhr = new Request(); xhr.open('GET',detail);xhr.send();
    }
  }};
  const document = {visibilityState:mode==='visible' ? 'visible' : 'hidden',addEventListener(){},
    querySelector:s => s === 'header' ? {innerText:'Bape商城 智慧商城'} : input,
    querySelectorAll:s => s === '[role=tab]' ? [tab('2','销售中商品'),tab('1','仓库中商品')] :
      s === 'button' ? [button] : s === 'input#code' ? [input] : []};
  const context = {window,document,location,URL,URLSearchParams,XMLHttpRequest:Request,HTMLInputElement:Input,
    chrome:{runtime},Event,crypto,setInterval(){},setTimeout:(fn,ms)=>setTimeout(fn,ms===8000?90:1),clearTimeout};
  runInNewContext(src('bape-observe.js'),context);
  if (mode === 'regular') assert.equal(window.fetch,original);
  else {
    if (mode === 'fetch') window.fetch(detail);
    else {const xhr = new Request(); xhr.open('GET',detail); xhr.send();}
  }
  runInNewContext(src('bape-shop.js'),context);
  const query = () => new Promise(resolve => {
    const waiting = listener({kind:'bape-query',marker,store_id:'123',codes:['0001']},
      {id:'test'},data=>resolve(structuredClone(data)));
    if (!waiting) resolve(null);
  });
  return {query,outputs,requests};
}

for (const mode of ['xhr','fetch']) test('商品库只读核对首尾店铺和两种状态的完整响应 '+mode, async () => {
  const c=catalogue(mode);
  await pause();
  assert.deepEqual(await c.query(),ready);
  assert.deepEqual(c.requests.map(r=>r.method),['GET','POST','POST']);
  assert.doesNotMatch(JSON.stringify(c.outputs),/must-not-be-reported/);
});

test('误入原标签页、收回控制、错店、重定向、分页、混用筛选和编码不一致均不回报成功', async () => {
  for (const mode of ['regular','visible','wrong','redirect','incomplete','extra-filter','another-code','switched']) {
    const c=catalogue(mode);
    await pause();
    const result=await c.query();
    assert.notEqual(result?.state,'ready',mode);
    if (mode==='wrong') assert.equal(result.state,'mismatch');
    if (['regular','visible','wrong','redirect'].includes(mode)) assert.ok(!c.requests.some(r=>r.method==='POST'));
  }
});
