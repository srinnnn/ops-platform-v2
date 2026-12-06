import {afterEach, expect, it, vi} from 'vitest';
import {sourcePacket, sourceReport, type ReviewTask} from './p4';

const task={task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64)} as ReviewTask;
const signal=new AbortController().signal;
const packet={task_id:task.task_id,standard_sha256:task.standard_sha256,request_id:'c'.repeat(32)};
afterEach(()=>vi.unstubAllGlobals());

it('accepts an empty merchant list only when the pending sources agree',async()=>{
  for(const pending_sources of [['oms'],[]]){
    vi.stubGlobal('fetch',async()=>new Response(JSON.stringify({...packet,entries:[],pending_sources})));
    expect((await sourcePacket(task,signal)).pending_sources).toEqual(pending_sources);
  }
  vi.stubGlobal('fetch',async()=>new Response(JSON.stringify({...packet,entries:[],pending_sources:['merchant']})));
  await expect(sourcePacket(task,signal)).rejects.toThrow();
  vi.stubGlobal('fetch',async()=>new Response(JSON.stringify({...packet,entries:[{item_id:'900001'}]})));
  expect((await sourcePacket(task,signal)).entries).toHaveLength(1);
});

it('explains a conflicting reread and keeps the employee on the original task',async()=>{
  vi.stubGlobal('fetch',async()=>new Response(JSON.stringify({detail:{code:'BIORE_SOURCE_RECEIPT_CONFLICT'}}),{status:409}));
  await expect(sourceReport(task,signal,new File(['{}'],'fixture.json'))).rejects.toThrow('已保留原件');
});
