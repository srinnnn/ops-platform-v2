import React from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import EnrolledReview from './EnrolledReview';
import {saveExecutionName} from '../api/executionNames';
import {saveTaskNotification} from '../api/taskNotifications';
vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
vi.mock('../api/taskNotifications',async original=>({...await original<typeof import('../api/taskNotifications')>(),saveTaskNotification:vi.fn()}));
beforeEach(()=>{localStorage.clear();vi.stubGlobal('crypto',webcrypto);Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_key:unknown,_options:unknown,fn:(lock:object)=>unknown)=>fn({})}});});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.resetAllMocks();});
it.each(['rapido','columbia'] as const)('原准备确认沿同task真实eid保存名称提醒并完成回调：%s',async tool=>{
  const shop={tool,brand_id:tool==='rapido'?'842552234f8c9496f6c55ba2359ae221':'44fb5b8cf9f4700a8ca57bd06605377e',application_id:'p4-'+tool+'-review',shop_id:'synthetic-shop',label:'合成店铺'};
  const base={...shop,employee_id:'owner',task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),state:'PREPARED',operation:tool==='rapido'?'coupon':'web'};
  const device={pilot_auto:true,employee_id:'owner',binding_id:'d'.repeat(32),resource_id:'e'.repeat(32),resource_generation:1,
    revoked:false,redeemed:true,device_name:'本人电脑',expires_at:'2099-01-01T00:00:00Z'};
  vi.mocked(saveTaskNotification).mockResolvedValue({enabled:true} as never);
  const registered=vi.fn();
  let task=base as typeof base&{execution_id?:string};const writes:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method==='POST')writes.push(path);
    if(path.endsWith('/me/device-bindings'))return Response.json({items:[device,{...device,binding_id:'f'.repeat(32),pilot_auto:undefined,device_name:'旧电脑'}]});
    if(path.includes('/me/task-notification-self?'))return Response.json({state:'AVAILABLE',items:[{recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e'}],has_more:false});
    if(path.endsWith('/my-review-starts')){
      const body=JSON.parse(String(options!.body));registered(body);return Response.json(body);
    }
    if(path.endsWith('/dispatch'))task={...task,execution_id:'same-real-execution',state:'QUEUED'};
    return Response.json(path.includes('/tasks?brand_id=')&&options?.method!=='POST'?{items:[]}:task);
  }));
  const completed=vi.fn();
  render(<EnrolledReview shops={[shop]} employee="owner" actions={['view','execute','file.upload']} onDenied={vi.fn()} flow={{taskName:'原弹窗名称',plannedTime:null,notification:{enabled:true,include_result:true,kind:'person',recipient_id:'e18796eb-9547-4ac2-a61a-06c742e7743e'},onSubmitted:completed}}/>);
  fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:tool==='rapido'?'coupon':'web'}});
  if(tool==='rapido')fireEvent.change(screen.getByLabelText('优惠券编号（多个用逗号隔开）'),{target:{value:'C1'}});
  else{
    fireEvent.change(screen.getByLabelText('品牌原表'),{target:{files:[new File(['synthetic workbook'],'source.xlsx')]}});
    fireEvent.change(screen.getByLabelText('排期年份'),{target:{value:'2032'}});
  }
  await screen.findByText('本人电脑');expect(screen.getByText(/旧版员工机不支持/)).toBeTruthy();expect(screen.queryByText('旧电脑')).toBeNull();
  fireEvent.submit(screen.getByRole('button',{name:tool==='rapido'?'保存标准并创建任务':'提交原表并复核'}).closest('form')!);
  await waitFor(()=>expect(completed).toHaveBeenCalledTimes(1));
  expect(writes.filter(p=>p.endsWith('/dispatch'))).toEqual(['/api/p4/v1/tasks/'+base.task_id+'/dispatch']);
  expect(saveExecutionName).toHaveBeenCalledWith('owner','same-real-execution',expect.objectContaining({display_name:'原弹窗名称'}),expect.anything());
  expect(saveTaskNotification).toHaveBeenCalledTimes(1);
  expect(registered).toHaveBeenCalledWith({application_id:base.application_id,brand_id:base.brand_id,task_id:base.task_id,
    execution_id:'same-real-execution',binding_id:device.binding_id,resource_generation:1});
  expect(registered.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(saveTaskNotification).mock.invocationCallOrder[0]);
});

it('Columbia 五种服务端任务不展示或读取执行电脑',async()=>{
  const shop={tool:'columbia' as const,brand_id:'44fb5b8cf9f4700a8ca57bd06605377e',application_id:'p4-columbia-review',shop_id:'one',label:'合成店铺'};
  const request=vi.fn(async(_url:string)=>Response.json({items:[]}));
  vi.stubGlobal('fetch',request);
  render(<EnrolledReview shops={[shop]} employee="owner" actions={['view','execute','file.upload']} onDenied={vi.fn()} flow={{taskName:'服务端',plannedTime:null}}/>);
  for(const mode of ['legacy','direct','membership','fixed-price','fixed-price-custom']){
    fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:mode}});
    expect(screen.queryByText('执行电脑')).toBeNull();
  }
  await screen.findByText('暂无已读取的任务。');
  expect(request.mock.calls.some(([url])=>url.includes('device-bindings')||url.includes('my-review-starts'))).toBe(false);
});
