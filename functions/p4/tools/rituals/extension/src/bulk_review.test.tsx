// @vitest-environment jsdom
import React,{act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {beforeEach,afterEach,describe,expect,it,vi} from 'vitest';
import {BulkReviewTable} from './bulk_review';
import type {Candidate} from './protocol';
vi.mock('./protocol',async importOriginal=>({...await importOriginal<typeof import('./protocol')>(),native:vi.fn(async()=>({persisted:true}))}));

let root:Root;
const candidate=(code:string,page=14,price:number|null=29000):Candidate=>({candidate_id:code+page,code,name_hint:code,
  suggested_name:'Gift '+code,suggested_specification:'CN 2026',suggested_price_minor:price,relation:'explicit_table_columns',reasons:[],
  regions:[{document_sha256:'a'.repeat(64),page,bbox:[0,0,1,1],text:'Original '+code,method:'text'}]});
const click=async(text:string)=>{await act(async()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent?.includes(text));if(!b)throw Error('button missing');b.click();});};
beforeEach(()=>{(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
  document.body.innerHTML='<div id="root"></div>';root=createRoot(document.getElementById('root')!);});
afterEach(async()=>{await act(async()=>root.unmount());});
describe('bulk confirmation by PDF page',()=>{
  it('confirms both pages in one click and retains source regions and explicit bulk evidence',async()=>{
    const confirm=vi.fn().mockResolvedValue(undefined),source=vi.fn();
    await act(async()=>root.render(<BulkReviewTable candidates={new Map([['1122506',[candidate('1122506')]],['1122511',[candidate('1122511',15,44500)]]])}
      decisions={{}} disabled={false} onConfirm={confirm} onEdit={()=>{}} onChannelsChange={()=>{}} onSource={source}/>));
    expect(document.body.textContent).toContain('PDF 第 14 页');expect(document.body.textContent).toContain('PDF 第 15 页');
    await click('一键确认全部');
    expect(confirm.mock.calls[0][0]).toHaveLength(2);
    expect(confirm.mock.calls[0][0][1]).toMatchObject({price_minor:44500,channels:['mini_program','wechat_shop']});
    expect(confirm.mock.calls[0][0][0].confirmation_note).toContain('不是逐条点击确认');
    expect(source).not.toHaveBeenCalled();
  });
  it('does not invent a missing price or choose between conflicting prices',async()=>{
    const confirm=vi.fn().mockResolvedValue(undefined);
    await act(async()=>root.render(<BulkReviewTable candidates={new Map([['1122506',[candidate('1122506')]],['1122511',[candidate('1122511',15,null)]],
      ['1122517',[candidate('1122517',14,54500),candidate('1122517',15,59500)]]])} decisions={{}} disabled={false}
      onConfirm={confirm} onEdit={()=>{}} onChannelsChange={()=>{}} onSource={()=>{}}/>));
    expect((document.querySelector('input[aria-label="1122517 标准价"]') as HTMLInputElement).value).toBe('');
    await click('一键确认全部');expect(confirm.mock.calls[0][0].map((r:{code:string})=>r.code)).toEqual(['1122506']);
    expect(document.body.textContent).toContain('另有 2 款信息不完整');
  });
  it('preserves exclusions and does not report success when audit staging fails',async()=>{
    const confirm=vi.fn().mockRejectedValue(new Error('audit unavailable'));
    await act(async()=>root.render(<BulkReviewTable candidates={new Map([['1122506',[candidate('1122506')]],['1122511',[candidate('1122511')]]])}
      decisions={{'1122511':{kind:'exclude',reason:'outside this batch'}}} disabled={false}
      onConfirm={confirm} onEdit={()=>{}} onChannelsChange={()=>{}} onSource={()=>{}}/>));
    await click('一键确认全部');expect(confirm.mock.calls[0][0]).toHaveLength(1);
    expect(document.body.textContent).toContain('audit unavailable');expect(document.body.textContent).not.toContain('已批量确认');
  });
  it('requires at least one applicable channel',async()=>{
    const confirm=vi.fn(),changed=vi.fn();
    await act(async()=>root.render(<BulkReviewTable candidates={new Map([['1122506',[candidate('1122506')]]])} decisions={{}} disabled={false}
      onConfirm={confirm} onEdit={()=>{}} onChannelsChange={changed} onSource={()=>{}}/>));
    for(const box of document.querySelectorAll('input[type=checkbox]'))await act(async()=>{(box as HTMLInputElement).click();});
    await click('一键确认全部');expect(confirm).not.toHaveBeenCalled();expect(changed).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('至少选择一个渠道');
  });
});
