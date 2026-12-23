import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {setImmediate as settle} from 'node:timers/promises';

const {JSDOM} = createRequire(new URL('../frontend/package.json',import.meta.url))('jsdom');
const source = file=>readFileSync(new URL('./extension/'+file,import.meta.url),'utf8');
const manifest = JSON.parse(source('manifest.json'));
const running = {stage:'READ',brand:'ANF',activityId:'P123',read:7600,total:8137,deskOnline:true,pioneerOpen:true};
async function popup(t,initial) {
  const {window}=new JSDOM(source(manifest.action.default_popup),{runScripts:'outside-only'});
  const {document}=window;
  let current=initial,signal;
  const calls=[];
  const intervals=new Map(), deadlines=new Set();
  window.setInterval=(fn,ms)=>{intervals.set(ms,fn);return ms;};
  window.clearInterval=id=>intervals.delete(id);
  window.setTimeout=(fn,ms)=>{assert.equal(ms,8000);const expire=()=>{deadlines.delete(expire);fn();};deadlines.add(expire);return expire;};
  window.clearTimeout=fn=>deadlines.delete(fn);
  const listeners=new Map();
  const event=name=>({
    addListener:fn=>listeners.set(name,fn),
    removeListener:fn=>{assert.equal(listeners.get(name),fn);listeners.delete(name);}
  });
  const views=[];
  window.chrome={extension:{getViews:()=>views},permissions:{onAdded:event('grant'),onRemoved:event('revoke')},
    runtime:{id:'fixture',getURL:path=>'chrome-extension://fixture/'+path,onMessage:{addListener:fn=>{signal=fn;},removeListener:fn=>{assert.equal(signal,fn);signal=undefined;}},sendMessage:async message=>{
    calls.push(structuredClone(message));
    if (!current) throw Error('offline');
    return current;
  }}};
  window.eval(source('popup.js'));
  await settle();
  assert.deepEqual([...intervals.keys()],[1000]);
  assert.deepEqual(calls,[{kind:'status'}]);
  t.after(()=>{
    window.dispatchEvent(new window.Event('pagehide'));
    assert.equal(intervals.size,0);
    assert.equal(listeners.size,0);
    assert.deepEqual(calls,calls.map(()=>({kind:'status'})));
    assert.equal(document.querySelector('iframe,form,nav,a,dialog,select,progress,button,details,summary,input,[role=button],#activity,#device,#merchant,#version,#bape-setup'),null);
    assert.doesNotMatch(document.body.textContent,/ANF|AF |HCO|P123|7,600|8,137|执行记录|Rapido|任务|商家网站|复查|登记|接单|核价|版本|更新|选项|授权/);
    assert.equal(deadlines.size,0);
    window.close();
  });
  const rows=()=>[...document.querySelectorAll('#connections .row')].map(row=>[
    row.querySelector('dt').textContent,row.querySelector('dd').textContent,row.querySelector('dd').dataset.tone]);
  return {document,rows,signal,views,calls,deadlines,
    show:value=>{current=value;return intervals.get(1000)();},set:value=>{current=value;},
    change:name=>listeners.get(name)()};
}

test('空闲仅显示工作台，打开页面或任务字段都不能证明平台连接',async t=>{
  const p=await popup(t,{stage:'IDLE',pioneerOpen:true,deskOnline:false});
  assert.deepEqual(p.rows(),[['中台工作台','未连接','warn']]);
  await p.show(running);
  assert.deepEqual(p.rows(),[['中台工作台','可访问','ok']]);
  for(const stage of ['CHECK_LOGIN','ACTIVITY','READ','VERIFY','UPLOAD','COMPLETED','FAILED','CANCELLED','UNCONFIRMED']) {
    await p.show({...running,stage,brand:'HCO',read:8137,peers:0});
    assert.deepEqual(p.rows(),[['中台工作台','可访问','ok']]);
  }
});

test('单平台按登录核验结果变化，未核实和未知状态不能误显绿色',async t=>{
  const p=await popup(t,running);
  for(const [state,text,tone] of [['waiting','登录待核实','warn'],['signedOut','未登录','warn'],
    ['connected','已连接','ok'],['offline','未连接','warn'],['unknown','待核实','neutral'],
    ['reachable','待核实','neutral'],['constructor','待核实','neutral']]) {
    await p.show({...running,platforms:[{name:'微盟',state}]});
    assert.deepEqual(p.rows(),[['中台工作台','可访问','ok'],['微盟',text,tone]]);
  }
});

test('多平台按来源显示，重复行合并，冲突和断连时不沿用原登录',async t=>{
  const first={name:'智慧商城',state:'connected'};
  const p=await popup(t,{deskOnline:true,platforms:[first,{name:'千牛',state:'signedOut'},first]});
  assert.deepEqual(p.rows(),[['中台工作台','可访问','ok'],['智慧商城','已连接','ok'],['千牛','未登录','warn']]);
  await p.show({platforms:[first,{...first,state:'offline'},null,{name:'中台工作台',state:'connected'}]});
  assert.deepEqual(p.rows(),[['中台工作台','待核实','neutral'],['智慧商城','待核实','neutral']]);
  await p.show(null);
  assert.deepEqual(p.rows(),[['中台工作台','待核实','neutral']]);
  await p.show({deskOnline:false,platforms:[]});
  assert.deepEqual(p.rows(),[['中台工作台','未连接','warn']]);
});

test('换人立即清空登录，旧任务回执和不可信通知不能覆盖新状态',async t=>{
  const active={...running,platforms:[{name:'Pioneer',state:'connected'}]};
  const p=await popup(t,active);
  const message={kind:'workstation-device-changed'};
  const late=Promise.withResolvers();
  const request=p.show(late.promise);
  for(const sender of [{id:'other'},{id:'fixture',tab:{id:1}}])p.signal(message,sender);
  assert.equal(p.rows().length,2);
  p.set({deskOnline:false});
  p.signal(message,{id:'fixture'});
  assert.deepEqual(p.rows(),[['中台工作台','待核实','neutral']]);
  late.resolve(active);
  await request;
  await settle();
  assert.deepEqual(p.rows(),[['中台工作台','未连接','warn']]);
});

test('沿用工作站主题，整个弹窗仅有标题和连接状态',async t=>{
  const {document}=await popup(t,running);
  const css=source('popup.css');
  const desktop=readFileSync(new URL('../frontend/src/layout/digital-workspace.css',import.meta.url),'utf8');
  assert.match(css,/color-scheme: light;/);
  assert.doesNotMatch(css,/prefers-color-scheme/);
  for (const token of css.match(/--dw-[\w-]+: #[\da-f]+;/g)) assert.ok(desktop.includes(token),token);
  assert.equal(document.title,manifest.name);
  assert.equal(document.querySelector('h1').textContent,manifest.name);
  assert.deepEqual([...document.body.children].map(el=>el.tagName),['H1','DL']);
  assert.equal(document.querySelector('dl').getAttribute('aria-label'),'连接状态');
  assert.deepEqual([...document.scripts].map(s=>s.getAttribute('src')),['popup.js']);
});

test('只在可信扩展选项执行商家检查期间补充平台，不将检查行为当登录',async t=>{
  const p=await popup(t,{deskOnline:true,platforms:[]});
  const dataset={activePlatform:'微盟'};
  const view={location:{href:'chrome-extension://fixture/options.html'},document:{getElementById:()=>({dataset})}};
  p.views.push({...view,location:{href:'chrome-extension://fixture/options.html#other'}});
  await p.show({deskOnline:true,platforms:[]});
  assert.equal(p.rows().length,1);
  p.views.push(view);
  await p.show({deskOnline:true,platforms:[{name:'Pioneer',state:'connected'}]});
  assert.deepEqual(p.rows(),[['中台工作台','可访问','ok'],['Pioneer','已连接','ok'],['微盟','登录待核实','warn']]);
  delete dataset.activePlatform;
  await p.show({deskOnline:true,platforms:[]});
  assert.equal(p.rows().length,1);
});

test('接单资格不能作为商城登录凭据，撤权时立即清除旧状态，恢复后自动刷新',async t=>{
  const desk={deskOnline:true,platforms:[],state:'ready',permission:true};
  const active={...desk,platforms:[{name:'BAPE 智慧商城',state:'connected'}]};
  const p=await popup(t,desk);
  assert.deepEqual(p.rows(),[['中台工作台','可访问','ok']]);
  await p.show(active);
  assert.deepEqual(p.rows()[1],['BAPE 智慧商城','已连接','ok']);
  const delayed=Promise.withResolvers();
  const pending=p.show(delayed.promise);
  p.set(desk);
  p.change('revoke');
  assert.deepEqual(p.rows(),[['中台工作台','待核实','neutral']]);
  await settle();
  delayed.resolve(active);
  await pending;
  assert.deepEqual(p.rows(),[['中台工作台','可访问','ok']]);
  p.set(active);
  p.change('grant');
  await settle();
  assert.deepEqual(p.rows()[1],['BAPE 智慧商城','已连接','ok']);
  await p.show(desk);
  assert.deepEqual(p.rows(),[['中台工作台','可访问','ok']]);
});

test('查询失去响应不保留绿色，超时后能自动恢复且忽略旧回执',async t=>{
  const active={deskOnline:true,platforms:[{name:'BAPE 智慧商城',state:'connected'}]};
  const p=await popup(t,active);
  const slow=Promise.withResolvers();
  const pending=p.show(slow.promise);
  assert.equal(p.deadlines.size,1);
  for (const expire of p.deadlines) expire();
  assert.deepEqual(p.rows(),[['中台工作台','待核实','neutral']]);
  await p.show({deskOnline:false,platforms:[]});
  slow.resolve(active);
  await pending;
  assert.deepEqual(p.rows(),[['中台工作台','未连接','warn']]);
  await p.show(active);
  assert.deepEqual(p.rows()[1],['BAPE 智慧商城','已连接','ok']);
});
