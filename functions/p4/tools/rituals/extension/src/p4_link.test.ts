import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest';
import {confirmP4Capture,p4PageUrl,publishP4Batch,p4BindingReleased} from './p4_link';
describe('P4 confirmed standard bridge',()=>{
  const sent:any[]=[];
  beforeEach(()=>{
    sent.length=0;
    vi.stubGlobal('chrome', {runtime:{sendNativeMessage:(_host:string,m:any,cb:any)=>{
      sent.push(m);
      cb({ok:true,result:m.op==='context'?{task_id:'task',tool:'rituals',standard_sha256:'a'.repeat(64)}:{persisted:true}});
    }}});
  });
  afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
  it('times out an unresponsive P4 Host without releasing the binding',async()=>{
    vi.useFakeTimers();
    vi.stubGlobal('chrome',{runtime:{sendNativeMessage:vi.fn()}});
    const check=p4BindingReleased('task');
    const rejected=expect(check).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(15000);
    await rejected;
  });
  const receipt=(complete=true)=>({run_id:'run',p4_standard_sha256:'a'.repeat(64),result:{status:'PASS',rows:[{channels:{mini_program:{complete},wechat_shop:{complete:true}}}]}});
  it('leaves existing local-only workflow alone',async()=>{expect(await publishP4Batch('https://weisas-admin.baozun.com/',receipt())).toBeNull();expect(sent).toHaveLength(0)});
  it('checks the bound task before capture and preserves standalone use',async()=>{
    expect(await confirmP4Capture('https://weisas-admin.baozun.com/')).toBeNull();
    expect(sent).toHaveLength(0);
    expect(await confirmP4Capture('chrome-extension://abc/panel.html','https://weisas-admin.baozun.com/?p4_task=task')).toMatchObject({task_id:'task',tool:'rituals'});
    expect(sent).toEqual([{op:'context',task_id:'task'}]);
  });
  it('rejects ambiguous P4 task bindings',()=>{
    expect(()=>p4PageUrl('https://a.invalid/?p4_task=one','https://b.invalid/?p4_task=two')).toThrow();
    expect(()=>p4PageUrl('https://a.invalid/?p4_task=one&p4_task=two')).toThrow();
  });
  it('publishes only summary after standard match',async()=>{await publishP4Batch('https://weisas-admin.baozun.com/?p4_task=task',receipt());expect(sent[1].result.outcome).toBe('PASS');expect(sent[1].result.details).toEqual({local_run_id:'run'})});
  it('preserves incomplete coverage',async()=>{await publishP4Batch('https://weisas-admin.baozun.com/?p4_task=task',receipt(false));expect(sent[1].result.outcome).toBe('UNKNOWN');expect(sent[1].result.complete).toBe(false)});
  it('rejects different standard',async()=>{await expect(publishP4Batch('https://weisas-admin.baozun.com/?p4_task=task',{...receipt(),p4_standard_sha256:'b'.repeat(64)})).rejects.toThrow();expect(sent).toHaveLength(1)});
  it('does not treat missing channels as complete',async()=>{
    for(const channels of [{}]){
      await publishP4Batch('https://weisas-admin.baozun.com/?p4_task=task',{...receipt(),result:{status:'PASS',rows:[{channels}]}});
      expect(sent.at(-1).result).toMatchObject({complete:false,outcome:'UNKNOWN'});
    }
  });
  it('preserves the engine applicable-channel scope',async()=>{
    await publishP4Batch('https://weisas-admin.baozun.com/?p4_task=task',{...receipt(),result:{status:'PASS',rows:[{channels:{mini_program:{complete:true}}}]}});
    expect(sent.at(-1).result).toMatchObject({complete:true,outcome:'PASS'});
  });
});
