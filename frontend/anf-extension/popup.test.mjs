import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {setImmediate as settle} from 'node:timers/promises';

const {JSDOM} = createRequire(new URL('../frontend/package.json',import.meta.url))('jsdom');
const source = file=>readFileSync(new URL('./extension/'+file,import.meta.url),'utf8');
const running = {stage:'READ',brand:'ANF',activityId:'P123',read:7600,total:8137,deskOnline:true,pioneerOpen:true};
async function popup(t,initial) {
  const dom=new JSDOM(source('popup.html'),{runScripts:'outside-only'});
  const {window}=dom;
  const calls=[];
  let current=initial, desk=false, tick;
  window.setInterval=(fn,ms)=>{assert.equal(ms,1000); tick=fn; return 1;};
  window.clearInterval=id=>{assert.equal(id,1);tick=undefined;};
  window.chrome={runtime:{sendMessage:async message=>{
    calls.push(structuredClone(message));
    if (message.kind==='show-desk') return {ok:desk};
    if (!current) throw Error('offline');
    return current;
  }}};
  window.eval(source('popup.js'));
  await settle();
  t.after(()=>{
    window.dispatchEvent(new window.Event('pagehide'));
    assert.equal(tick,undefined);
    assert.ok(calls.every(m=>Object.keys(m).length===1 && ['status','show-desk'].includes(m.kind)));
    assert.equal(window.document.querySelector('a,form,iframe'),null);
    window.close();
  });
  const get=id=>window.document.getElementById(id);
  return {calls,get,text:id=>get(id).textContent,show:async value=>{current=value;await tick();},
    click:async ok=>{desk=ok;get('history').click();await settle();}};
}

test('初始展示连接状态，先锋已打开不等于已登录',async t=>{
  const p=await popup(t,{stage:'IDLE',pioneerOpen:true,deskOnline:false});
  assert.equal(p.text('pioneer'),'已打开');
  assert.equal(p.text('desk'),'未连接');
  assert.ok(p.get('counts').hidden);
  assert.match(p.text('note'),/P4 复查工作台/);
  await p.show({...running,stage:'LOGIN_REQUIRED',read:undefined});
  assert.equal(p.text('stage'),'等待登录');
  assert.match(p.text('note'),/自动继续/);
  assert.ok(p.get('counts').hidden);
});

test('按真实条数更新，读取结束不提前显示任务完成',async t=>{
  const p=await popup(t,running);
  assert.equal(p.text('task'),'AF · P123');
  assert.equal(p.text('numbers'),'7,600 / 8,137 条');
  assert.equal(p.get('counts').hidden,false);
  assert.equal(p.get('bar').max,8137);
  assert.equal(p.get('bar').value,7600);
  for(const [stage,label] of Object.entries({CHECK_LOGIN:'正在检查登录',ACTIVITY:'正在核对活动',
    READ:'正在读取商品',VERIFY:'正在核验',UPLOAD:'正在回传结果',COMPLETED:'复查已完成'})) {
    await p.show({...running,brand:'HCO',read:8137,stage});
    assert.equal(p.text('task'),'HCO · P123');
    assert.equal(p.text('stage'),label);
    assert.equal(p.get('bar').value,8137);
  }
  assert.match(p.text('history'),/报告/);
  await p.show({...running,read:9000});
  assert.ok(p.get('counts').hidden);
});

test('失败、取消、结果待确认和连接中断分别提示，不沿用已完成状态',async t=>{
  const p=await popup(t,{...running,stage:'COMPLETED'});
  for(const [stage,label] of Object.entries({FAILED:'执行异常',CANCELLED:'已取消',UNCONFIRMED:'结果待确认'})) {
    await p.show({stage});
    assert.equal(p.text('stage'),label);
    assert.ok(p.get('counts').hidden);
    assert.notEqual(p.get('stage').dataset.tone,'ok');
  }
  assert.match(p.text('note'),/不要重复建单/);
  await p.show(null);
  assert.equal(p.text('stage'),'状态待确认');
  assert.equal(p.text('pioneer'),'待确认');
});

test('查看记录只请求激活已有中台，无法激活时显示路径',async t=>{
  const p=await popup(t,running);
  await p.click(false);
  assert.match(p.text('path'),/中台 → P4 复查工作台/);
  assert.equal(p.get('history').disabled,false);
  await p.click(true);
  assert.equal(p.text('path'),'');
  assert.deepEqual(p.calls,[{kind:'status'},{kind:'show-desk'},{kind:'show-desk'}]);
});
