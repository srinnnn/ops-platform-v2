import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {coreRequest} from '../api/core';
import EffortOperations from './EffortOperations';

vi.mock('../api/core',()=>({coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.clearAllMocks();});
it('按操作取样本平均值，按品牌、业务域和日期分页下钻',async()=>{
  HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  HTMLDialogElement.prototype.close=function(){this.open=false;};
  const sample={task_ref:'TASK-A',baseline_version:'v1',execution_ref:'RUN-A',result_ref:'RESULT-A',
    measurement_date:'2026-01-08',manual_baseline_ms:5000,human_intervention_ms:11000,machine_ms:null};
  vi.mocked(coreRequest).mockResolvedValueOnce({items:[sample],next_cursor:'page2'})
    .mockResolvedValueOnce({items:[{...sample,task_ref:'TASK-B'}],next_cursor:null});
  render(<EffortOperations rows={[{operation_id:'op1',operation_name:'演示操作',brand_id:'A',module_id:'P1',
    sample_count:2,manual_baseline_ms:10000,human_intervention_ms:22000,machine_total_ms:null}]} from="2026-01-01" to="2026-01-31"/>);
  const row=screen.getByText('演示操作').closest('tr')!;
  expect(within(row).getByText('5 秒')).toBeTruthy();
  expect(within(row).getByText('11 秒')).toBeTruthy();
  expect(within(row).getByText('增加 6 秒')).toBeTruthy();
  expect(within(row).getByText('—')).toBeTruthy();
  const open=within(row).getByRole('button',{name:'下钻 →'});
  fireEvent.click(open);
  const drawer=screen.getByRole('dialog',{name:'演示操作'});
  expect(await within(drawer).findByText('TASK-A')).toBeTruthy();
  const url=new URL(String(vi.mocked(coreRequest).mock.calls[0][0]),'https://localhost');
  expect(Object.fromEntries(url.searchParams)).toEqual({brand_id:'A',module_id:'P1',operation_id:'op1',from:'2026-01-01',to:'2026-01-31'});
  fireEvent.click(within(drawer).getByRole('button',{name:'查看更多'}));
  expect(await within(drawer).findByText('TASK-B')).toBeTruthy();
  expect(within(drawer).getByText('TASK-A')).toBeTruthy();
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toContain('cursor=page2');
  fireEvent.click(within(drawer).getByRole('button',{name:'关闭操作明细'}));
  expect(document.activeElement).toBe(open);
});
