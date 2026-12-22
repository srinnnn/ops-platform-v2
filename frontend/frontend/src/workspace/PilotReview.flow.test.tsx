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
  let task={operation:'price_review',brand_id:brand,application_id:app,employee_id:'owner',shop_id:'shop',task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),state:'PREPARED'} as Record<string,unknown>;
  const registered=vi.fn();
  const device={pilot_auto:true,bape_ready:true,employee_id:'owner',binding_id:'d'.repeat(32),resource_id:'e'.repeat(32),
    resource_generation:2,device_name:'合成电脑',expires_at:'2099-02-01T00:00:00Z',revoked:false,redeemed:true};
  const writes:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method==='POST')writes.push(path);
    if(path.endsWith('/me/device-bindings'))return Response.json({items:[device,{...device,binding_id:'f'.repeat(32),bape_ready:false}]});
    if(path.endsWith('/my-review-starts')){
      const body=JSON.parse(String(options!.body));registered(body);return Response.json(body);
    }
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
  await screen.findByText('确认商品编码和目标价');await screen.findByText('刷新电脑列表');
  fireEvent.change(screen.getByLabelText('编码列'),{target:{value:'1'}});fireEvent.change(screen.getByLabelText('目标价列'),{target:{value:'2'}});
  const choice=screen.getByLabelText('执行方式') as HTMLSelectElement;
  expect(choice.value).toBe('');
  expect(Array.from(choice.options,option=>option.value)).toEqual(['',device.binding_id]);
  fireEvent.change(choice,{target:{value:device.binding_id}});
  fireEvent.submit(screen.getByRole('button',{name:'发起价格核验'}).closest('form')!);
  await waitFor(()=>expect(complete).toHaveBeenCalledTimes(1));
  expect(writes.filter(p=>p.endsWith('/schedule'))).toEqual(['/api/p4/v1/tasks/'+task.task_id+'/schedule']);
  expect(registered).toHaveBeenCalledWith({binding_id:device.binding_id,resource_generation:2,brand_id:brand,application_id:app,
    task_id:task.task_id,execution_id:'scheduled-eid'});
  expect(registered.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(saveExecutionName).mock.invocationCallOrder[0]);
  expect(writes.some(p=>p.endsWith('/dispatch'))).toBe(false);
  expect(saveExecutionName).toHaveBeenCalledWith('owner','scheduled-eid',expect.objectContaining({display_name:'BAPE原设置'}),expect.anything());
  fireEvent.click(screen.getByRole('button',{name:'新建任务'}));
  fireEvent.click(screen.getByRole('button',{name:'开始新任务'}));
  expect((await screen.findByLabelText('执行方式') as HTMLSelectElement).value).toBe('');
  expect(registered).toHaveBeenCalledTimes(1);
});


it('BAPE未知提交复用同一文件摘要，换店和换文件重新读取，不修改原提交键',async()=>{
  vi.stubGlobal('crypto',webcrypto);Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const brand='b3fcfcc319ba669fae2a92780cc62601',app='p4-bape-price-verification';
  const keys:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(path.endsWith('/me/device-bindings'))return Response.json({items:[]});
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'one',label:'第一店'},{shop_id:'two',label:'第二店'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path.endsWith('/inspection'))return Response.json({sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    keys.push(new Headers(options?.headers).get('Idempotency-Key')!);
    return Response.json({detail:'NOT_CONFIRMED'},{status:503});
  }));
  render(<PilotReview brandId={brand} applicationId={app} employeeId="owner" canCreate flow={{taskName:'合成等待复查',plannedTime:null}}/>);
  await screen.findByText('第一店');fireEvent.change(screen.getByLabelText('店铺'),{target:{value:'one'}});
  const reads=vi.fn(async()=>new TextEncoder().encode('synthetic').buffer);
  const file=new File(['synthetic'],'source.xlsx');Object.defineProperty(file,'arrayBuffer',{value:reads});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});
  async function inspect(){fireEvent.click(screen.getByRole('button',{name:'预览表头'}));await screen.findByText('确认商品编码和目标价');await screen.findByText('刷新电脑列表');fireEvent.change(screen.getByLabelText('编码列'),{target:{value:'1'}});fireEvent.change(screen.getByLabelText('目标价列'),{target:{value:'2'}});}
  await inspect();
  const form=screen.getByRole('button',{name:'发起价格核验'}).closest('form')!;
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(1));
  await waitFor(()=>expect(screen.getByRole('button',{name:'继续本次提交'}).hasAttribute('disabled')).toBe(false));
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(2));
  expect(keys[0]).toBe(keys[1]);expect(reads).toHaveBeenCalledTimes(1);
  await waitFor(()=>expect(screen.getByRole('button',{name:'继续本次提交'}).hasAttribute('disabled')).toBe(false));
  fireEvent.change(screen.getByLabelText('店铺'),{target:{value:'two'}});await inspect();
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(3));expect(reads).toHaveBeenCalledTimes(2);
  await waitFor(()=>expect(screen.getByRole('button',{name:'继续本次提交'}).hasAttribute('disabled')).toBe(false));
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});await inspect();
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(4));expect(reads).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
});
