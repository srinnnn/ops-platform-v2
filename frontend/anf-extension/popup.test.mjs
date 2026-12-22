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
  let current=initial,tick,signal;
  const calls=[];
  window.setInterval=(fn,ms)=>{assert.equal(ms,1000);tick=fn;return 1;};
  window.clearInterval=id=>{assert.equal(id,1);tick=undefined;};
  const views=[];
  window.chrome={extension:{getViews:()=>views},runtime:{id:'fixture',getURL:path=>'chrome-extension://fixture/'+path,onMessage:{addListener:fn=>{signal=fn;}},sendMessage:async message=>{
    calls.push(structuredClone(message));
    if (!current) throw Error('offline');
    return current;
  }}};
  window.eval(source('popup.js'));
  await settle();
  t.after(()=>{
    window.dispatchEvent(new window.Event('pagehide'));
    assert.equal(tick,undefined);
    assert.deepEqual(calls,calls.map(()=>({kind:'status'})));
    assert.equal(document.querySelector('iframe,form,nav,a,dialog,select,progress,#activity,#device,#merchant'),null);
    assert.doesNotMatch(document.body.textContent,/ANF|AF |HCO|P123|7,600|8,137|任务|执行记录|Rapido|商家网站|复查/);
    window.close();
  });
  const rows=()=>[...document.querySelectorAll('#connections .row')].map(row=>[
    row.querySelector('dt').textContent,row.querySelector('dd').textContent,row.querySelector('dd').dataset.tone]);
  return {document,rows,signal,views,show:value=>{current=value;return tick();},set:value=>{current=value;}};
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
  for(const [state,text,tone] of [['waiting','登录待核实','warn'],['signedOut','请登录','warn'],
    ['connected','已连接','ok'],['offline','未连接','warn'],['unknown','待核实','neutral'],
    ['reachable','待核实','neutral'],['constructor','待核实','neutral']]) {
    await p.show({...running,platforms:[{name:'微盟',state}]});
    assert.deepEqual(p.rows(),[['中台工作台','可访问','ok'],['微盟',text,tone]]);
  }
});

test('多平台按来源显示，重复行合并，冲突和断连时不沿用原登录',async t=>{
  const first={name:'智慧商城',state:'connected'};
  const p=await popup(t,{deskOnline:true,platforms:[first,{name:'千牛',state:'signedOut'},first]});
  assert.deepEqual(p.rows(),[['中台工作台','可访问','ok'],['智慧商城','已连接','ok'],['千牛','请登录','warn']]);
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

test('沿用工作站浅色主题，标题、环境与折叠的版本区仅保留检查更新操作',async t=>{
  const {document}=await popup(t,running);
  const css=source('popup.css');
  const desktop=readFileSync(new URL('../frontend/src/layout/digital-workspace.css',import.meta.url),'utf8');
  assert.match(css,/color-scheme: light;/);
  assert.doesNotMatch(css,/prefers-color-scheme/);
  for (const token of css.match(/--dw-[\w-]+: #[\da-f]+;/g)) assert.ok(desktop.includes(token),token);
  assert.equal(document.title,manifest.name);
  assert.equal(document.querySelector('h1').textContent,manifest.name);
  assert.equal(document.querySelector('.environment').textContent,'上海测试环境');
  assert.equal(document.querySelector('details').open,false);
  assert.equal(document.querySelectorAll('button').length,1);
  assert.equal(document.querySelector('details button').textContent,'检查更新');
  assert.equal(document.querySelector('output').textContent,'尚未检查更新');
  assert.deepEqual([...document.scripts].map(s=>s.getAttribute('src')),['popup.js','release.mjs']);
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
