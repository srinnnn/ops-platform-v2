import {afterEach,expect,it,vi} from 'vitest';
import {captureBoth} from './protocol';

function storageArea(){const data:Record<string,unknown>={};return {get:async(key:string)=>({[key]:data[key]}),
  set:async(values:Record<string,unknown>)=>{Object.assign(data,values);},remove:async(key:string)=>{delete data[key];}};}

afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
it('isolates concurrent request subscriptions and removes them after success or failure',async()=>{
  const listeners=new Set<Function>(),requests:any[]=[],finish:Function[]=[];
  vi.stubGlobal('chrome',{runtime:{id:'extension',onMessage:{addListener:(f:Function)=>listeners.add(f),removeListener:(f:Function)=>listeners.delete(f)},
    sendMessage:(message:any)=>{requests.push(message);return new Promise(resolve=>finish.push(resolve));}}});
  const first=vi.fn(),second=vi.fn();const a=captureBoth(['1122506'],first),b=captureBoth(['1122511'],second);
  const message={type:'RITUALS_COLLECTION_PROGRESS',requestId:requests[0].requestId,progress:{channel:'mini_program',phase:'details',completed:1,total:1}};
  listeners.forEach(f=>f(message,{id:'other'}));expect(first).not.toHaveBeenCalled();
  listeners.forEach(f=>f(message,{id:'extension'}));expect(first).toHaveBeenCalledTimes(1);expect(second).not.toHaveBeenCalled();
  finish[0]({ok:true,result:[]});await a;expect(listeners.size).toBe(1);
  finish[1]({ok:false,error:'offline'});await expect(b).rejects.toThrow('offline');expect(listeners.size).toBe(0);
});

it('routes progress only from the selected channel tab and ignores late messages after timeout',async()=>{
  vi.useFakeTimers();vi.resetModules();
  let handler:Function=()=>{};const deliveries:any[]=[];let token='';
  const extensionId='a'.repeat(32);
  const sender=(id:number)=>({id:extensionId,frameId:0,url:'https://weisas-admin.baozun.com/newframe/',tab:{id}});
  vi.stubGlobal('chrome',{storage:{session:storageArea(),local:storageArea()},runtime:{id:extensionId,onMessage:{addListener:(f:Function)=>{handler=f;}},sendMessage:vi.fn()},
    tabs:{query:async()=>[{id:10,url:'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary'}],
      sendMessage:vi.fn((id:number,message:any)=>{
        if(message.type==='RITUALS_CAPTURE_BATCH'){token=message.progressToken;return new Promise(()=>{});}
        deliveries.push({id,...message});return Promise.resolve();
      })},action:{onClicked:{addListener:vi.fn()}}});
  await import('./background');
  const reply=new Promise<any>(resolve=>handler({type:'RITUALS_COLLECT_BOTH',requestId:'request',codes:['1122506']},sender(10),resolve));
  for(let i=0;i<30&&!token;i++)await Promise.resolve();
  expect(token).not.toBe('');
  const progress={type:'RITUALS_CAPTURE_PROGRESS',token,step:{phase:'details',completed:2,total:3,unit:'code',authorization:'must never forward'}};
  const baseline=deliveries.length;
  handler(progress,sender(99),()=>{});expect(deliveries.length).toBe(baseline);
  handler(progress,sender(10),()=>{});expect(deliveries.at(-1)).toMatchObject({id:10,requestId:'request',progress:{channel:'mini_program',completed:2}});
  expect(JSON.stringify(deliveries)).not.toContain('must never forward');
  await vi.advanceTimersByTimeAsync(240000);
  expect((await reply).result.find((c:any)=>c.channel==='mini_program').complete).toBe(false);
  const ended=deliveries.length;handler(progress,sender(10),()=>{});expect(deliveries.length).toBe(ended);
});

it('rejects P4-bound collection before reading either channel when task context is unavailable',async()=>{
  vi.resetModules();let handler:Function=()=>{};
  const extensionId='a'.repeat(32),query=vi.fn(async()=>[]);
  vi.stubGlobal('chrome',{storage:{session:storageArea(),local:storageArea()},runtime:{id:extensionId,lastError:undefined,
    onMessage:{addListener:(f:Function)=>{handler=f;}},sendMessage:vi.fn(),
    sendNativeMessage:(_host:string,_message:any,cb:Function)=>cb({ok:false,error:'TASK_NOT_RUNNING'})},
    tabs:{query,sendMessage:vi.fn()},action:{onClicked:{addListener:vi.fn()}}});
  await import('./background');
  const sender={id:extensionId,frameId:0,url:'https://weisas-admin.baozun.com/?p4_task=task',tab:{id:10}};
  const reply=await new Promise<any>(resolve=>handler({type:'RITUALS_COLLECT_BOTH',requestId:'request',codes:['1122506']},sender,resolve));
  expect(reply.ok).toBe(false);expect(query).not.toHaveBeenCalled();
});

it('keeps the P4 task after the launch URL navigates away',async()=>{
  vi.resetModules();let handler:Function=()=>{},updated:Function=()=>{};
  const extensionId='a'.repeat(32),query=vi.fn(async()=>[]),native=vi.fn((_host:string,_message:any,cb:Function)=>cb({ok:false,error:'TASK_NOT_RUNNING'}));
  vi.stubGlobal('chrome',{storage:{session:storageArea(),local:storageArea()},runtime:{id:extensionId,lastError:undefined,
    onMessage:{addListener:(f:Function)=>{handler=f;}},sendMessage:vi.fn(),sendNativeMessage:native},
    tabs:{query,sendMessage:vi.fn(),onUpdated:{addListener:(f:Function)=>{updated=f;}},onRemoved:{addListener:vi.fn()}},
    action:{onClicked:{addListener:vi.fn()}}});
  await import('./background');
  updated(10,{url:'https://weisas-admin.baozun.com/?p4_task=task'});
  const sender={id:extensionId,frameId:0,url:'https://weisas-admin.baozun.com/newframe/',tab:{id:10,url:'https://weisas-admin.baozun.com/newframe/'}};
  const reply=await new Promise<any>(resolve=>handler({type:'RITUALS_COLLECT_BOTH',requestId:'request',codes:['1122506']},sender,resolve));
  expect(reply.ok).toBe(false);expect(native).toHaveBeenCalledTimes(1);
  expect(native.mock.calls[0][1]).toEqual({op:'context',task_id:'task'});
  expect(query).not.toHaveBeenCalled();
});

it('rechecks a P4 task before dispatching each channel after tabs are queried',async()=>{
  vi.resetModules();let handler:Function=()=>{},checks=0;
  const extensionId='a'.repeat(32),send=vi.fn(async()=>({}));
  vi.stubGlobal('chrome',{storage:{session:storageArea(),local:storageArea()},runtime:{id:extensionId,lastError:undefined,
    onMessage:{addListener:(f:Function)=>{handler=f;}},sendMessage:vi.fn(async()=>{}),
    sendNativeMessage:(_host:string,_message:any,cb:Function)=>cb(++checks===1
      ?{ok:true,result:{task_id:'task',tool:'rituals',standard_sha256:'a'.repeat(64)}}
      :{ok:false,error:'TASK_NOT_RUNNING'})},
    tabs:{query:async()=>[{id:10,url:'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary'},
      {id:11,url:'https://store.weixin.qq.com/shop/goods/list'}],sendMessage:send},action:{onClicked:{addListener:vi.fn()}}});
  await import('./background');
  const sender={id:extensionId,frameId:0,url:'https://weisas-admin.baozun.com/?p4_task=task',tab:{id:10}};
  const reply=await new Promise<any>(resolve=>handler({type:'RITUALS_COLLECT_BOTH',requestId:'request',codes:['1122506']},sender,resolve));
  expect(reply.ok).toBe(false);
  expect(send.mock.calls.filter((args:any[])=>args[1]?.type==='RITUALS_CAPTURE_BATCH')).toHaveLength(0);
});

it('rejects a finished capture when the task expires during collection',async()=>{
  vi.resetModules();let handler:Function=()=>{},checks=0;
  const extensionId='a'.repeat(32),capture=vi.fn(async(id:number,message:any)=>
    message.type==='RITUALS_CAPTURE_BATCH'?{channel:id===10?'mini_program':'wechat_shop',complete:true}:{});
  vi.stubGlobal('chrome',{storage:{session:storageArea(),local:storageArea()},runtime:{id:extensionId,lastError:undefined,
    onMessage:{addListener:(f:Function)=>{handler=f;}},sendMessage:vi.fn(async()=>{}),
    sendNativeMessage:(_host:string,_message:any,cb:Function)=>cb(++checks<=3
      ?{ok:true,result:{task_id:'task',tool:'rituals',standard_sha256:'a'.repeat(64)}}
      :{ok:false,error:'TASK_NOT_RUNNING'})},
    tabs:{query:async()=>[{id:10,url:'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary'},
      {id:11,url:'https://store.weixin.qq.com/shop/goods/list'}],sendMessage:capture},action:{onClicked:{addListener:vi.fn()}}});
  await import('./background');
  const sender={id:extensionId,frameId:0,url:'https://weisas-admin.baozun.com/?p4_task=task',tab:{id:10}};
  const reply=await new Promise<any>(resolve=>handler({type:'RITUALS_COLLECT_BOTH',requestId:'request',codes:['1122506']},sender,resolve));
  expect(capture.mock.calls.filter((args:any[])=>args[1]?.type==='RITUALS_CAPTURE_BATCH')).toHaveLength(2);
  expect(reply.ok).toBe(false);
});
