import {beforeEach,describe,expect,it,vi} from 'vitest';
const calls=vi.hoisted(()=>({native:vi.fn()}));
vi.mock('./protocol',()=>({native:calls.native}));
beforeEach(()=>{vi.resetModules();calls.native.mockReset();});
const initial=()=>({work_id:'a'.repeat(32),revision:0,updated_at:1,data:{},persisted:true});

describe('durable work progress',()=>{
  it('serializes overlapping edits and waits for the last receipt before minimizing',async()=>{
    let release:((value:unknown)=>void)|undefined;
    calls.native.mockImplementation(async(op:string,payload:Record<string,unknown>)=>{
      if(op==='work_load')return initial();
      return new Promise(resolve=>{release=()=>resolve({...initial(),revision:Number(payload.expected_revision)+1,data:payload.data});});
    });
    const work=await import('./work_state');await work.loadWork();
    work.stageWork({schema_version:1,batch:'first'});
    work.stageWork({schema_version:1,batch:'latest'});
    const flushed=work.flushWork();
    release?.(undefined);await Promise.resolve();await Promise.resolve();await Promise.resolve();
    release?.(undefined);await flushed;
    expect(calls.native.mock.calls.filter(([op])=>op==='work_save').map(([,p])=>p.expected_revision)).toEqual([0,1]);
    expect(calls.native.mock.calls.at(-1)?.[1].data.batch).toBe('latest');
  });

  it('shows a failed save until a successful retry and blocks starting a new batch',async()=>{
    let broken=true;
    calls.native.mockImplementation(async(op:string,payload:Record<string,unknown>)=>{
      if(op==='work_load')return initial();
      if(broken)throw Error('disk unavailable');
      return {...initial(),revision:1,data:payload.data};
    });
    const work=await import('./work_state');await work.loadWork();
    const states:{error:string}[]=[];const stop=work.watchWork(s=>states.push(s));
    work.stageWork({schema_version:1,batch:'keep'});
    await expect(work.flushWork()).rejects.toThrow('disk unavailable');
    expect(states.at(-1)?.error).toBe('disk unavailable');
    await expect(work.newWork()).rejects.toThrow('disk unavailable');
    expect(calls.native.mock.calls.some(([op])=>op==='work_new')).toBe(false);
    broken=false;await work.retryWork();
    expect(states.at(-1)?.error).toBe('');stop();
  });
});
