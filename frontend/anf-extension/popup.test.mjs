import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {setImmediate as settle} from 'node:timers/promises';

const {JSDOM} = createRequire(new URL('../frontend/package.json',import.meta.url))('jsdom');
const source = file=>readFileSync(new URL('./extension/'+file,import.meta.url),'utf8');
const manifest = JSON.parse(source('manifest.json'));
const running = {stage:'READ',brand:'ANF',activityId:'P123',read:7600,total:8137,deskOnline:true,pioneerOpen:true};
async function popup(t,initial,setup) {
  const {window}=new JSDOM(source(manifest.action.default_popup),{runScripts:'outside-only'});
  const {document}=window;
  let current=initial,signal;
  const calls=[];
  const intervals=new Map(), deadlines=new Set();
  window.setInterval=(fn,ms)=>{intervals.set(ms,fn);return ms;};
  window.clearInterval=id=>intervals.delete(id);
  window.setTimeout=(fn,ms)=>{assert.equal(ms,8000);deadlines.add(fn);return fn;};
  window.clearTimeout=fn=>deadlines.delete(fn);
  const listeners=new Map();
  const event=name=>({
    addListener:fn=>listeners.set(name,fn),
    removeListener:fn=>{assert.equal(listeners.get(name),fn);listeners.delete(name);}
  });
  const views=[];
  window.chrome={extension:{getViews:()=>views},permissions:{onAdded:event('grant'),onRemoved:event('revoke')},
    runtime:{id:'fixture',getURL:path=>'chrome-extension://fixture/'+path,onMessage:{addListener:fn=>{signal=fn;}},sendMessage:async message=>{
    calls.push(structuredClone(message));
    if (message.kind==='bape-setup') {
      if (setup instanceof Error) throw setup;
      return setup;
    }
    if (!current) throw Error('offline');
    return current;
  }}};
  window.eval(source('popup.js'));
  await settle();
  assert.deepEqual([...intervals.keys()],[1000,15000]);
  assert.deepEqual(calls,[{kind:'status'},{kind:'bape-setup'}]);
  t.after(()=>{
    window.dispatchEvent(new window.Event('pagehide'));
    assert.equal(intervals.size,0);
    assert.equal(listeners.size,0);
    assert.deepEqual(calls,calls.map(({kind})=>({kind:kind==='bape-setup'?kind:'status'})));
    assert.equal(document.querySelector('iframe,form,nav,a,dialog,select,progress,#activity,#device,#merchant'),null);
    assert.doesNotMatch(document.body.textContent,/ANF|AF |HCO|P123|7,600|8,137|执行记录|Rapido/);
    assert.doesNotMatch(document.querySelector('#connections').textContent,/任务|商家网站|复查/);
    window.close();
  });
  const rows=()=>[...document.querySelectorAll('#connections .row')].map(row=>[
    row.querySelector('dt').textContent,row.querySelector('dd').textContent,row.querySelector('dd').dataset.tone]);
  const get=id=>document.getElementById(id);
  const state=()=>[get('bape-state').textContent,get('bape-state').dataset.tone];
  return {document,rows,signal,views,calls,get,state,deadlines,runtime:window.chrome.runtime,
    show:value=>{current=value;return intervals.get(1000)();},set:value=>{current=value;},
    check:value=>{setup=value;return intervals.get(15000)();},change:(value,name)=>{
      setup=value;
      if (name) listeners.get(name)();
    }};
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
  assert.deepEqual([...document.querySelectorAll('button')].map(button=>button.id),['open-options','check-version']);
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

test('工作台可访问仍须登记浏览器和授权智慧商城，入口只打开原扩展选项',async t=>{
  const p=await popup(t,running,{state:'unregistered',permission:false});
  assert.deepEqual(p.rows(),[['中台工作台','可访问','ok']]);
  assert.deepEqual(p.state(),['本机未登记','warn']);
  assert.match(p.get('bape-setup').textContent,/BAPE 店铺 22/);
  assert.match(p.get('bape-hint').textContent,/登记本机接收复查任务.*中台确认.*商家网站授权与检查.*BAPE 智慧商城.*授权并检查商家页/);
  const opened=[];
  p.runtime.openOptionsPage=async(...args)=>{opened.push(args);};
  p.get('open-options').click();
  await settle();
  assert.deepEqual(opened,[[]]);
  assert.equal(p.calls.length,2);
  p.runtime.openOptionsPage=async()=>{throw Error('private');};
  p.get('open-options').click();
  await settle();
  assert.match(p.get('options-error').textContent,/右键.*选项/);
  assert.doesNotMatch(p.document.body.textContent,/private/);
  assert.equal(p.get('open-options').disabled,false);
  await p.check({state:'unregistered',permission:true});
  assert.doesNotMatch(p.get('bape-hint').textContent,/授权/);
  await p.check({state:'unregistered'});
  assert.match(p.get('bape-hint').textContent,/核实.*授权/);
});

test('只在接单核实且商城权限有效时显示可接单，平台列表刷新不触发接单查询',async t=>{
  const ready={state:'ready',permission:true};
  const p=await popup(t,running,ready);
  assert.deepEqual(p.state(),['可接单','ok']);
  assert.match(p.get('bape-hint').textContent,/逐单确认/);
  for(let i=0;i<20;i++) await p.show(running);
  assert.equal(p.calls.filter(call=>call.kind==='bape-setup').length,1);
  await p.show({deskOnline:false});
  assert.deepEqual(p.state(),['接单待核实','neutral']);
  await p.show(running);
  assert.deepEqual(p.state(),['接单待核实','neutral']);
  for(const [state,label,action] of [
    ['approval','等待本人确认','确认页'],['permission','商城未授权','BAPE 智慧商城'],
    ['offline','暂时无法接单','登录中台'],['paused','已暂停接单','恢复连接'],
    ['pauseUnconfirmed','停收待确认','重新确认停收'],['revoking','解除登记待确认','核实状态'],
    ['switched','使用人已变更','原使用人'],['expired','登记已过期','重新登记'],
    ['busy','本机正忙','核实原单'],['denied','接单受限','核价权限'],
    ['upgrade','登记需要更新','核实原单']
  ]) {
    await p.check({state,permission:state!=='permission'});
    assert.deepEqual(p.state(),[label,'warn']);
    assert.ok(p.get('bape-hint').textContent.includes(action),state);
  }
  for(const result of [undefined,null,false,'',{state:'unknown'},new Error('offline'),{state:'constructor'},
    {state:'ready'},{state:'ready',permission:'true'},{state:'ready',permission:false}]) {
    await p.check(ready);
    assert.deepEqual(p.state(),['可接单','ok']);
    await p.check(result);
    assert.deepEqual(p.state(),['接单待核实','neutral']);
  }
  p.change(ready,'grant');
  await settle();
  assert.deepEqual(p.state(),['可接单','ok']);
  p.change({state:'permission',permission:false},'revoke');
  assert.notEqual(p.state()[1],'ok');
  await settle();
  assert.deepEqual(p.state(),['商城未授权','warn']);
});

test('换人或核实超时后，旧的可接单回执不能覆盖新状态',async t=>{
  const ready={state:'ready',permission:true};
  const p=await popup(t,running,ready);
  const old=Promise.withResolvers();
  const lookup=p.check(old.promise);
  const changed={kind:'workstation-device-changed'};
  p.change({state:'switched'});
  for(const sender of [{id:'another'},{id:'fixture',tab:{id:1}}])p.signal(changed,sender);
  assert.equal(p.calls.length,3);
  p.signal(changed,{id:'fixture'});
  assert.notEqual(p.state()[1],'ok');
  await settle();
  old.resolve(ready);
  await lookup;
  assert.deepEqual(p.state(),['使用人已变更','warn']);
  const stale=Promise.withResolvers();
  const lost=p.check(stale.promise);
  await p.show(null);
  await p.show(running);
  stale.resolve(ready);
  await lost;
  assert.deepEqual(p.state(),['接单待核实','neutral']);
  const slow=Promise.withResolvers();
  const request=p.check(slow.promise);
  assert.equal(p.deadlines.size,1);
  for(const expire of p.deadlines)expire();
  assert.deepEqual(p.state(),['接单待核实','neutral']);
  await p.check({state:'paused'});
  slow.resolve(ready);
  await request;
  assert.deepEqual(p.state(),['已暂停接单','warn']);
});
