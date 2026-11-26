import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {captureCurrent,native} from './protocol';

type Message={id:string;op:string;payload:Record<string,unknown>};
type Reply={id:string;ok:boolean;result?:unknown;error?:string};

describe('in-page UI to persistent native host bridge',()=>{
  let messages:Message[];
  let replies:((value:Reply)=>void)[];
  let disconnects:(()=>void)[];
  let connect:ReturnType<typeof vi.fn>;
  let post:ReturnType<typeof vi.fn>;

  beforeEach(async()=>{
    vi.resetModules();
    messages=[];replies=[];disconnects=[];
    post=vi.fn((message:Message)=>messages.push(message));
    connect=vi.fn(()=>({postMessage:post,
      onMessage:{addListener:(handler:(value:Reply)=>void)=>replies.push(handler)},
      onDisconnect:{addListener:(handler:()=>void)=>disconnects.push(handler)}}));
    let backgroundHandler:((message:unknown,sender:unknown,send:(reply:Reply)=>void)=>void)|undefined;
    const extensionId='a'.repeat(32);
    vi.stubGlobal('chrome',{
      runtime:{id:extensionId,connectNative:connect,
        onMessage:{addListener:(handler:typeof backgroundHandler)=>{backgroundHandler=handler;}},
        sendMessage:(message:unknown)=>new Promise(resolve=>{
          backgroundHandler?.(message,{id:extensionId,url:'https://weisas-admin.baozun.com/newframe/',
            tab:{id:36,url:'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary'}},
          resolve as (reply:Reply)=>void);
        })},
      action:{onClicked:{addListener:vi.fn()}},
      tabs:{sendMessage:vi.fn().mockResolvedValue({channel:'mini_program',product_id:'3872337',complete:true})},
      storage:{local:{set:vi.fn().mockResolvedValue(undefined),remove:vi.fn().mockResolvedValue(undefined),get:vi.fn().mockResolvedValue({})},
        session:{set:vi.fn().mockResolvedValue(undefined),remove:vi.fn().mockResolvedValue(undefined),get:vi.fn().mockResolvedValue({})}},
    });
    await import('./background');
  });
  afterEach(()=>{
    disconnects.forEach(handler=>handler());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('uses one native host process for an entire chunked PDF import',async()=>{
    for(const op of ['pdf_begin','pdf_chunk','pdf_finish']){
      const result=native<string>(op,{sample:op});
      expect(messages.at(-1)?.op).toBe(op);
      replies[0]({id:messages.at(-1)!.id,ok:true,result:op});
      await expect(result).resolves.toBe(op);
    }
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith('com.rituals.price_audit');
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('rejects every pending operation when the host exits',async()=>{
    const first=native('pdf_begin');
    const second=native('pdf_chunk');
    expect(connect).toHaveBeenCalledTimes(1);
    disconnects[0]();
    await expect(first).rejects.toThrow('连接已中断');
    await expect(second).rejects.toThrow('连接已中断');
    const third=native('pdf_begin');
    expect(connect).toHaveBeenCalledTimes(2);
    replies[1]({id:messages.at(-1)!.id,ok:true,result:'new session'});
    await expect(third).resolves.toBe('new session');
  });

  it('rejects a send failure without leaving a timed-out request',async()=>{
    vi.useFakeTimers();
    post.mockImplementationOnce(()=>{throw new Error('connection lost');});
    await expect(native('pdf_begin')).rejects.toThrow('本地组件不可用');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('relays an in-page read-only capture to the current supported tab',async()=>{
    const result=await captureCurrent(['1122506']);
    expect(result).toMatchObject({channel:'mini_program',product_id:'3872337',complete:true});
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(36,
      {type:'RITUALS_CAPTURE_READ_ONLY',expectedCodes:['1122506']});
  });
  it('keeps an event in the persistent outbox until the host confirms it and replays it after disconnect',async()=>{
    const payload={event_id:'audit-retry-event',event_type:'row.changed'};
    const first=native('queue_event',payload);
    for(let n=0;n<8;n++)await Promise.resolve();
    expect(chrome.storage.local.set).toHaveBeenCalled();
    expect(messages.at(-1)?.id).toBe(payload.event_id);
    disconnects[0]();await expect(first).rejects.toThrow('连接已中断');
    expect(chrome.storage.local.remove).not.toHaveBeenCalled();
    const entry=(chrome.storage.local.set as ReturnType<typeof vi.fn>).mock.calls[0][0];
    (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue(entry);
    const retried=chrome.runtime.sendMessage({type:'RITUALS_AUDIT_RETRY'});
    for(let n=0;n<12;n++)await Promise.resolve();
    replies[1]({id:payload.event_id,ok:true,result:{persisted:true}});
    await expect(retried).resolves.toMatchObject({ok:true});
    expect(chrome.storage.local.remove).toHaveBeenCalledWith('rituals.audit.pending.'+payload.event_id);
    expect(messages[0]).toEqual(messages[1]);
  });
});
