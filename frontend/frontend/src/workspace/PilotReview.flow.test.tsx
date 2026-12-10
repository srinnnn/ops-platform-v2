import React from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import PilotReview from './PilotReview';
import {saveExecutionName} from '../api/executionNames';
vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
afterEach(()=>{cleanup();localStorage.clear();sessionStorage.clear();vi.unstubAllGlobals();vi.resetAllMocks();});
it('BAPE原映射确认后显式排期，名称确认后回调且不提前出现客户端入口',async()=>{
  vi.stubGlobal('crypto',webcrypto);Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const brand='b3fcfcc319ba669fae2a92780cc62601',app='p4-bape-price-verification',due='2099-01-01T08:00:00.000Z';
  let task={brand_id:brand,application_id:app,employee_id:'owner',shop_id:'shop',task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),state:'PREPARED'} as Record<string,unknown>;
  const writes:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method==='POST')writes.push(path);
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'合成店铺'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path.endsWith('/inspection'))return Response.json({sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    if(path.endsWith('/schedule')){expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();task={...task,execution_id:'scheduled-eid',schedule_id:'sid',scheduled_for:due,state:'SCHEDULED'};}
    return Response.json(task);
  }));
  const complete=vi.fn();render(<PilotReview brandId={brand} applicationId={app} employeeId="owner" canCreate flow={{taskName:'BAPE原设置',plannedTime:due,onSubmitted:complete}}/>);
  await screen.findByText('合成店铺');fireEvent.change(screen.getByLabelText('店铺'),{target:{value:'shop'}});
  const file=new File(['synthetic'],'source.xlsx');Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('synthetic').buffer});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});fireEvent.click(screen.getByRole('button',{name:'预览表头'}));
  await screen.findByText('确认字段映射');
  fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'1'}});fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:'2'}});
  fireEvent.submit(screen.getByRole('button',{name:'发起价格核验'}).closest('form')!);
  await waitFor(()=>expect(complete).toHaveBeenCalledTimes(1));
  expect(writes.filter(p=>p.endsWith('/schedule'))).toEqual(['/api/p4/v1/tasks/'+task.task_id+'/schedule']);
  expect(writes.some(p=>p.endsWith('/dispatch'))).toBe(false);
  expect(saveExecutionName).toHaveBeenCalledWith('owner','scheduled-eid',expect.objectContaining({display_name:'BAPE原设置'}),expect.anything());
});
