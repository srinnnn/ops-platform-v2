import {afterEach,expect,it,vi} from 'vitest';

function storage(){
  const data:Record<string,unknown>={};
  return {data,get:async(key:string|null)=>key===null?{...data}:{[key]:data[key]},
    set:async(value:Record<string,unknown>)=>{Object.assign(data,value);},
    remove:async(key:string)=>{delete data[key];}};
}

async function bridge({expired=false,mismatch=false,loseAfterDigest=false,pending=false}={}){
  vi.resetModules();
  const sha='a'.repeat(64),local=storage(),session=storage();
  if(pending)local.data['p4.pending.task.task']=true;
  let handler:Function=()=>{},reply:Function=()=>{},checks=0;
  const calls:string[]=[];
  const connect=vi.fn(()=>({onMessage:{addListener:(fn:Function)=>{reply=fn;}},
    onDisconnect:{addListener:vi.fn()},postMessage:(message:any)=>{
      calls.push(message.op);
      queueMicrotask(()=>reply({id:message.id,ok:true,result:message.op==='p4_standard_digest'
        ?{p4_standard_sha256:mismatch?'b'.repeat(64):sha}
        :{run_id:'run',p4_standard_sha256:sha,result:{status:'PASS',rows:[{channels:{mini_program:{complete:true},wechat_shop:{complete:true}}}]}}}));
    }}));
  vi.stubGlobal('chrome',{storage:{local,session},runtime:{id:'extension',
    onMessage:{addListener:(fn:Function)=>{handler=fn;}},connectNative:connect,
    sendNativeMessage:(_host:string,message:any,cb:Function)=>{
      if(message.op==='binding_status')return cb({ok:true,result:{task_id:message.task_id,released:false}});
      if(message.op==='result')return cb({ok:true,result:{persisted:true}});
      checks++;
      cb(expired||(loseAfterDigest&&checks>1)?{ok:false,error:'CORE_START_NOT_CONFIRMED'}
        :{ok:true,result:{task_id:'task',tool:'rituals',standard_sha256:sha}});
    }},tabs:{},action:{onClicked:{addListener:vi.fn()}}});
  await import('./background');
  const request=()=>new Promise<any>(resolve=>handler({type:'RITUALS_NATIVE_REQUEST',op:'inspect_batch',payload:{standard_id:'standard'}},
    {id:'extension',url:'https://weisas-admin.baozun.com/newframe/'+(pending?'':'?p4_task=task'),tab:{id:10}},resolve));
  return {request,calls,connect};
}

afterEach(()=>vi.unstubAllGlobals());

it('does not start native inspection after Core rejects the task',async()=>{
  const test=await bridge({expired:true});
  expect((await test.request()).ok).toBe(false);
  expect(test.connect).not.toHaveBeenCalled();
});

it('does not inspect using a different confirmed standard',async()=>{
  const test=await bridge({mismatch:true});
  expect((await test.request()).ok).toBe(false);
  expect(test.calls).toEqual(['p4_standard_digest']);
});

it('rechecks Core after loading the standard and before native inspection',async()=>{
  const test=await bridge({loseAfterDigest:true});
  expect((await test.request()).ok).toBe(false);
  expect(test.calls).toEqual(['p4_standard_digest']);
});

it('blocks unbound native inspection when a pending task survived restart',async()=>{
  const test=await bridge({pending:true});
  expect((await test.request()).ok).toBe(false);
  expect(test.connect).not.toHaveBeenCalled();
});

it('inspects and publishes a task with a confirmed matching standard',async()=>{
  const test=await bridge();
  expect((await test.request()).ok).toBe(true);
  expect(test.calls).toEqual(['p4_standard_digest','inspect_batch']);
});
