// @vitest-environment jsdom
import React,{act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {beforeEach,afterEach,describe,expect,it,vi} from 'vitest';
import {AuditPanel} from './audit_panel';
const calls=vi.hoisted(()=>({native:vi.fn()}));
vi.mock('./protocol',async importOriginal=>({...await importOriginal<typeof import('./protocol')>(),...calls}));
let root:Root;
const row=Array<string>(29).fill('');Object.assign(row,{0:'1122506',1:'Gift',2:'290.00',3:'小程序',7:'290.00',9:'一致',13:'2026-10-21 14:30:00.123',14:'确认商品价格',15:'一键确认全部',16:'确认整表商品的标准价和渠道',17:'处理成功',18:'289.00',19:'290.00',20:'operator',21:'FIRST'});
const click=async(text:string)=>{await act(async()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent?.includes(text));if(!b)throw Error('button missing '+text);b.click();});};
beforeEach(()=>{(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
  document.body.innerHTML='<div id="root"></div>';root=createRoot(document.getElementById('root')!);calls.native.mockReset();
  calls.native.mockImplementation(async(op:string)=>{
    if(op==='audit_business')return {headers:Array.from({length:29},(_,i)=>['款号','商品名称','标准价','渠道'][i]||'操作说明'),rows:[row],total:1,next_offset:null,snapshot_seq:10,
      batches:[{batch_id:'FIRST',at:1792564883,versions:1,runs:1},{batch_id:'SECOND',at:1792574965,versions:2,runs:3}],run_count:4};
    if(op==='export_audit_csv')return {files:{csv:{path:'C:/audit/all.csv'},html:{path:'C:/audit/all.html'}},row_count:100};
    return {opened:true};
  });});
afterEach(async()=>{await act(async()=>root.unmount());});
describe('plain business audit review',()=>{
  it('loads all batches automatically and exports them with no IDs or parameters to fill',async()=>{
    await act(async()=>root.render(<AuditPanel/>));
    expect(calls.native).toHaveBeenCalledWith('audit_business',{limit:50});
    expect(document.body.textContent).toContain('2 个批次、4 次核验');
    expect(document.body.textContent).toContain('确认整表商品的标准价和渠道');
    expect(document.querySelectorAll('input')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('audit_context');
    await click('导出全部批次CSV');expect(calls.native).toHaveBeenCalledWith('export_audit_csv',{});
    await click('打开CSV');expect(calls.native).toHaveBeenCalledWith('open_audit_file',{path:'C:/audit/all.csv'});
  });
  it('exports one selected batch without restricting the all-batches button',async()=>{
    await act(async()=>root.render(<AuditPanel/>));
    const select=document.querySelector('select')!;
    await act(async()=>{select.value='batch:FIRST';select.dispatchEvent(new Event('change',{bubbles:true}));});
    expect(calls.native).toHaveBeenCalledWith('audit_business',{batch_id:'FIRST',limit:50});
    await click('导出当前范围CSV');expect(calls.native).toHaveBeenCalledWith('export_audit_csv',{batch_id:'FIRST'});
    await click('导出全部批次CSV');expect(calls.native.mock.calls.at(-1)).toEqual(['export_audit_csv',{}]);
  });
  it('does not show completed export or file buttons after a write failure',async()=>{
    await act(async()=>root.render(<AuditPanel/>));
    calls.native.mockRejectedValue(new Error('disk unavailable'));await click('导出全部批次CSV');
    expect(document.body.textContent).toContain('disk unavailable');
    expect(document.body.textContent).not.toContain('中文审计表已保存');
    expect([...document.querySelectorAll('button')].some(b=>b.textContent==='打开CSV')).toBe(false);
  });
});
