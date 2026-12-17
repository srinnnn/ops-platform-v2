import {createHash} from 'node:crypto';
import React from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import PilotReview from './PilotReview';
import {saveExecutionName} from '../api/executionNames';
vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
afterEach(()=>{cleanup();localStorage.clear();sessionStorage.clear();vi.unstubAllGlobals();vi.resetAllMocks();});
it('nespresso 校验原表、绑定员工后只派发一次，由受管客户端领取',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const brand='a'.repeat(32), app='p4-nespresso-price-review', sha=createHash('sha256').update('synthetic').digest('hex');
  const row={brand_id:brand,application_id:app,employee_id:'owner',shop_id:'123',task_id:'b'.repeat(32),standard_sha256:sha};
  const writes:string[]=[];let sent=false;
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method==='POST')writes.push(path);
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'123',label:'合成店铺',brand_id:brand,application_id:app,tool:'nespresso'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path.endsWith('/inspection'))return Response.json({sha256:sha,sheets:[{name:'价格',rowCount:2,suggestion:{headerRow:1,nameColumn:1,priceColumn:2}}],selected:{name:'价格',headerRow:1,columns:[{index:1,letter:'A',label:'名称',hidden:true},{index:2,letter:'B',label:'报名价'}],preview:[{row:2,cells:['规格',28]}]}});
    if(path.endsWith('/nespresso/tasks')){
      const body=options!.body as FormData;
      expect(body.get('application_id')).toBe(app);
      expect(body.get('shop_id')).toBe('123');
      expect(JSON.parse(String(body.get('parameters')))).toMatchObject({mapping:{sheet:'价格',priceColumn:2,nameColumn:1},source_sha256:sha,start_date:'2026-01-01',end_date:'2026-01-05'});
    }
    if(path.endsWith('/device-bindings?brand_id='+brand+'&application_id='+app))return Response.json({items:[{
      employee_id:'owner',binding_id:'e'.repeat(32),resource_id:'f'.repeat(32),resource_generation:1,
      revoked:false,redeemed:true,device_name:'员工电脑',expires_at:'2099-01-01T00:00:00Z'},{
      employee_id:'owner',binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),resource_generation:1,
      revoked:false,redeemed:true,device_name:'员工电脑',expires_at:'2099-01-01T00:00:00Z'}]});
    if(path.endsWith('/my-review-starts')){
      const approval=JSON.parse(String(options?.body));
      expect(approval).toEqual({binding_id:'c'.repeat(32),resource_generation:1,brand_id:brand,application_id:app,task_id:row.task_id,execution_id:'eid'});
      return Response.json(approval);
    }
    if(path.endsWith('/'+ 'f'.repeat(32)))return Response.json({...row,task_id:'f'.repeat(32),state:'QUEUED',execution_id:'other'});
    if(path.endsWith('/dispatch'))sent=true;
    return Response.json({...row,...(sent?{state:'QUEUED',execution_id:'eid'}:{state:'PREPARED'})});
  }));
  const complete=vi.fn();
  render(<PilotReview brandId={brand} applicationId={app} employeeId="owner" canCreate flow={{taskName:'核价',plannedTime:null,onSubmitted:complete}}/>);
  await screen.findByText('合成店铺');
  const file=new File(['synthetic'],'source.xlsx');
  Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('synthetic').buffer});
  fireEvent.change(screen.getByLabelText('报名价表'),{target:{files:[file]}});
  fireEvent.click(screen.getByRole('button',{name:'预览报名价表'}));
  expect((screen.getByLabelText('报名价表') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByLabelText('店铺') as HTMLSelectElement).disabled).toBe(true);
  await screen.findByText('报名价原表预览');
  expect(screen.getAllByText(/隐藏列/).length).toBeGreaterThan(0);
  fireEvent.change(screen.getByLabelText('报名开始日期'),{target:{value:'2026-01-01'}});
  fireEvent.change(screen.getByLabelText('报名结束日期'),{target:{value:'2026-01-05'}});
  fireEvent.submit(screen.getByRole('button',{name:'确认并发起报名价格复查'}).closest('form')!);
  const approve=await screen.findByRole('button',{name:'确认用这台电脑采集'});
  expect(complete).not.toHaveBeenCalled();
  expect(approve.hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/设备尾号 dddddd/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('执行电脑'),{target:{value:'c'.repeat(32)}});
  fireEvent.click(approve);
  await waitFor(()=>expect(complete).toHaveBeenCalledTimes(1));
  expect(writes.at(-1)).toBe('/api/core/v1/automation/my-review-starts');
  expect(writes.slice(1,-1)).toEqual(['/api/p4/v1/nespresso/tasks','/api/p4/v1/tasks/'+row.task_id+'/dispatch']);
  await screen.findByText(/客户端会自动领取/);
  expect(document.querySelector('a[href^="ops-p4-review:"]')).toBeNull();
  fireEvent.change(screen.getByLabelText('查询已有任务'),{target:{value:'f'.repeat(32)}});
  fireEvent.click(screen.getByRole('button',{name:'查看任务'}));
  await screen.findByRole('button',{name:'核对并继续原任务'});
  expect(screen.queryByLabelText('执行电脑')).toBeNull();
  expect(screen.queryByText(/客户端会自动领取/)).toBeNull();
});

it('aape 校验原表、绑定员工后只派发一次，由受管客户端领取',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const brand='a'.repeat(32), app='p4-aape-price-verification', sha=createHash('sha256').update('synthetic').digest('hex');
  const row={brand_id:brand,application_id:app,employee_id:'owner',shop_id:'123',task_id:'b'.repeat(32),standard_sha256:sha};
  const writes:string[]=[];let sent=false;
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method==='POST')writes.push(path);
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'123',label:'合成店铺',brand_id:brand,application_id:app,tool:'aape'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path.endsWith('/inspection'))return Response.json({sha256:sha,sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    if(path.endsWith('/aape/price-verifications')){
      const body=options!.body as FormData;
      expect(body.get('application_id')).toBe(app);
      expect(body.get('shop_id')).toBe('123');
      expect(JSON.parse(String(body.get('mapping')))).toMatchObject({sheet:'价格',code_column:1,price_column:2});
    }
    if(path.endsWith('/device-bindings?brand_id='+brand+'&application_id='+app))return Response.json({items:[{
      employee_id:'owner',binding_id:'e'.repeat(32),resource_id:'f'.repeat(32),resource_generation:1,
      revoked:false,redeemed:true,device_name:'员工电脑',expires_at:'2099-01-01T00:00:00Z'},{
      employee_id:'owner',binding_id:'c'.repeat(32),resource_id:'d'.repeat(32),resource_generation:1,
      revoked:false,redeemed:true,device_name:'员工电脑',expires_at:'2099-01-01T00:00:00Z'}]});
    if(path.endsWith('/my-review-starts')){
      const approval=JSON.parse(String(options?.body));
      expect(approval).toEqual({binding_id:'c'.repeat(32),resource_generation:1,brand_id:brand,application_id:app,task_id:row.task_id,execution_id:'eid'});
      return Response.json(approval);
    }
    if(path.endsWith('/dispatch'))sent=true;
    return Response.json({...row,...(sent?{state:'QUEUED',execution_id:'eid'}:{state:'PREPARED'})});
  }));
  const complete=vi.fn();
  render(<PilotReview brandId={brand} applicationId={app} employeeId="owner" canCreate flow={{taskName:'核价',plannedTime:null,onSubmitted:complete}}/>);
  await screen.findByText('合成店铺');
  const file=new File(['synthetic'],'source.xlsx');
  Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('synthetic').buffer});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});
  fireEvent.click(screen.getByRole('button',{name:'预览表头'}));
  expect((screen.getByLabelText('目标价表') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByLabelText('店铺') as HTMLSelectElement).disabled).toBe(true);
  await screen.findByText('确认字段映射');
  fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'1'}});
  fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:'2'}});
  fireEvent.submit(screen.getByRole('button',{name:'发起价格核验'}).closest('form')!);
  const approve=await screen.findByRole('button',{name:'确认用这台电脑采集'});
  expect(complete).not.toHaveBeenCalled();
  expect(approve.hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/设备尾号 dddddd/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('执行电脑'),{target:{value:'c'.repeat(32)}});
  fireEvent.click(approve);
  await waitFor(()=>expect(complete).toHaveBeenCalledTimes(1));
  expect(writes.at(-1)).toBe('/api/core/v1/automation/my-review-starts');
  expect(writes.slice(1,-1)).toEqual(['/api/p4/v1/aape/price-verifications','/api/p4/v1/tasks/'+row.task_id+'/dispatch']);
  await screen.findByText(/客户端会自动领取/);
  expect(document.querySelector('a[href^="ops-p4-review:"]')).toBeNull();
});

it.each([null,'BAPE_MAPPING_REJECTED_BEFORE_CREATE'])('BAPE映射确认后只排期一次，建单前拒绝允许更正 %s',async rejection=>{
  vi.stubGlobal('crypto',webcrypto);Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const brand='b3fcfcc319ba669fae2a92780cc62601',app='p4-bape-price-verification',due='2099-01-01T08:00:00.000Z';
  let task={brand_id:brand,application_id:app,employee_id:'owner',shop_id:'shop',task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),state:'PREPARED'} as Record<string,unknown>;
  const writes:string[]=[],keys:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method==='POST')writes.push(path);
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'合成店铺'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path.endsWith('/inspection'))return Response.json({sha256:createHash('sha256').update('synthetic').digest('hex'),sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    if(path.endsWith('/price-verifications')){
      keys.push(new Headers(options?.headers).get('Idempotency-Key')!);
      if(rejection&&keys.length===1)return Response.json({detail:rejection},{status:422});
    }
    if(path.endsWith('/schedule')){expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();task={...task,execution_id:'scheduled-eid',schedule_id:'sid',scheduled_for:due,state:'SCHEDULED'};}
    return Response.json(task);
  }));
  const complete=vi.fn();render(<PilotReview brandId={brand} applicationId={app} employeeId="owner" canCreate flow={{taskName:'BAPE原设置',plannedTime:due,onSubmitted:complete}}/>);
  await screen.findByText('合成店铺');fireEvent.change(screen.getByLabelText('店铺'),{target:{value:'shop'}});
  const file=new File(['synthetic'],'source.xlsx');Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('synthetic').buffer});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});fireEvent.click(screen.getByRole('button',{name:'预览表头'}));
  await screen.findByText('确认字段映射');
  fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'1'}});fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:rejection?'1':'2'}});
  fireEvent.submit(screen.getByRole('button',{name:'发起价格核验'}).closest('form')!);
  if(rejection){
    await screen.findByText(/未创建任务。请核对工作表/);
    expect(keys).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:'2'}});
    fireEvent.submit(screen.getByRole('button',{name:'发起价格核验'}).closest('form')!);
  }
  await waitFor(()=>expect(complete).toHaveBeenCalledTimes(1));
  expect(keys).toHaveLength(rejection?2:1);
  expect(new Set(keys).size).toBe(keys.length);
  expect(writes.filter(p=>p.endsWith('/schedule'))).toEqual(['/api/p4/v1/tasks/'+task.task_id+'/schedule']);
  expect(writes.some(p=>p.endsWith('/dispatch'))).toBe(false);
  expect(saveExecutionName).toHaveBeenCalledWith('owner','scheduled-eid',expect.objectContaining({display_name:'BAPE原设置'}),expect.anything());
});


it('BAPE未知提交复用同一文件摘要，换店和换文件重新读取，不修改原提交键',async()=>{
  vi.stubGlobal('crypto',webcrypto);Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const brand='b3fcfcc319ba669fae2a92780cc62601',app='p4-bape-price-verification';
  const keys:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'one',label:'第一店'},{shop_id:'two',label:'第二店'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path.endsWith('/inspection'))return Response.json({sha256:createHash('sha256').update('synthetic').digest('hex'),sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    if(path.endsWith('/me/device-bindings'))return Response.json({items:[]});
    keys.push(new Headers(options?.headers).get('Idempotency-Key')!);
    if(keys.length===2)return Response.json({detail:'BAPE_MAPPING_REJECTED_BEFORE_CREATE'},{status:422});
    return Response.json({detail:'NOT_CONFIRMED'},{status:503});
  }));
  render(<PilotReview brandId={brand} applicationId={app} employeeId="owner" canCreate flow={{taskName:'合成等待复查',plannedTime:null}}/>);
  await screen.findByText('第一店');fireEvent.change(screen.getByLabelText('店铺'),{target:{value:'one'}});
  const reads=vi.fn(async()=>new TextEncoder().encode('synthetic').buffer);
  const file=new File(['synthetic'],'source.xlsx');Object.defineProperty(file,'arrayBuffer',{value:reads});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});
  async function inspect(){fireEvent.click(screen.getByRole('button',{name:'预览表头'}));await screen.findByText('确认字段映射');fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'1'}});fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:'2'}});}
  await inspect();
  const form=screen.getByRole('button',{name:'发起价格核验'}).closest('form')!;
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(1));
  await waitFor(()=>expect(screen.getByRole('button',{name:'继续本次提交'}).hasAttribute('disabled')).toBe(false));
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(2));
  await screen.findByText(/原提交结果尚未确认/);
  expect(localStorage.getItem(Object.keys(localStorage).find(k=>k.startsWith('ops-three-brand-review:'))!)).toContain(keys[0]);
  expect(keys[0]).toBe(keys[1]);expect(reads).toHaveBeenCalledTimes(1);
  await waitFor(()=>expect(screen.getByRole('button',{name:'继续本次提交'}).hasAttribute('disabled')).toBe(false));
  fireEvent.change(screen.getByLabelText('店铺'),{target:{value:'two'}});await inspect();
  fireEvent.submit(form);await screen.findByText(/当前店铺没有匹配的原提交/);
  expect(keys).toHaveLength(2);expect(reads).toHaveBeenCalledTimes(2);
  await waitFor(()=>expect(screen.getByRole('button',{name:'继续本次提交'}).hasAttribute('disabled')).toBe(false));
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});await inspect();
  fireEvent.submit(form);await screen.findByText(/当前店铺没有匹配的原提交/);
  expect(keys).toHaveLength(2);expect(reads).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
});
