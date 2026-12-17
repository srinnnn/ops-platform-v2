import {afterEach, expect, it, vi} from 'vitest';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {ApiError, coreRequest} from '../api/core';
import RapidoChromeStart from './RapidoChromeStart';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
const request=vi.mocked(coreRequest);
const brand='842552234f8c9496f6c55ba2359ae221';
const task={employee_id:'owner',tool:'rapido',operation:'coupon',shop_id:'sit-rapido-review',
  brand_id:brand,application_id:'p4-rapido-review',task_id:'a'.repeat(32),execution_id:'exec1',state:'QUEUED',
  parameters:{coupon_ids:['1','2']}};
const scheduled={...task,state:'SCHEDULED',scheduled_for:'2090-02-01T10:00:00+08:00',schedule_id:'plan1'};
const device={employee_id:'owner',binding_id:'a'.repeat(32),resource_id:'b'.repeat(32),resource_generation:3,
  client:'chrome',ready_brand_ids:[brand],scheduled_reviews:true,revoked:false,redeemed:true,
  device_name:'合成浏览器',expires_at:'2091-01-01T00:00:00Z'};
const devices='/me/device-bindings?brand_id='+brand+'&application_id=p4-rapido-review';
const path='/automation/my-review-starts';
const status=path+'/'+task.execution_id;
const receipt=status+'?binding_id='+device.binding_id+'&resource_generation=3';
const expected={brand_id:brand,application_id:task.application_id,task_id:task.task_id,execution_id:task.execution_id,
  binding_id:device.binding_id,resource_generation:device.resource_generation,chrome_rapido_coupon:true};
const button=()=>screen.getByRole('button',{name:'确认仅授权本单采集'}) as HTMLButtonElement;
function select(){
  const input=screen.getByLabelText('采集浏览器') as HTMLSelectElement;
  expect(input.value).toBe('');
  expect(input.options[1].textContent).toContain('登记尾号 aaaaaa');
  expect(button().disabled).toBe(true);
  fireEvent.change(input,{target:{value:input.options[1].value}});
}
function setup(){
  const config={items:[device] as unknown[],state:'MANUAL',writes:[] as unknown[],error:false,
    readback:undefined as unknown,deny:false,other:false,enabled:true,statusError:undefined as ApiError|undefined};
  request.mockImplementation(async(url,options)=>{
    if(url===devices){
      if(config.deny)throw new ApiError(403,'PERMISSION_DENIED');
      return {items:config.items};
    }
    if(url===path){
      config.writes.push(options?.body);
      if(config.error)throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');
      config.state='AUTO';
      return options?.body;
    }
    if(url===status){
      if(config.statusError)throw config.statusError;
      return {task_id:config.other?'other':task.task_id,execution_id:task.execution_id,start_status:config.state,chrome_rapido_coupon:config.enabled};
    }
    if(url===receipt){
      if(config.readback instanceof Error)throw config.readback;
      return config.readback??config.writes.at(-1);
    }
    throw Error('Unexpected request');
  });
  return config;
}
async function open(value:typeof task=task){
  await act(async()=>{render(<RapidoChromeStart task={value} employee="owner" disabled={false} manualUrl="ops-p4-review://start?task_id=fixture"/>);});
}
afterEach(()=>{cleanup();vi.useRealTimers();vi.resetAllMocks();});

it.each([false,true])('仅在本人选定浏览器并单次确认后授权，复核原设备回执，定时 %s',async planned=>{
  const config=setup();
  await open(planned?scheduled:task);
  expect(config.writes).toEqual([]);
  expect(screen.getByText(/采集后仍需逐券人工复核/)).toBeTruthy();
  expect(Boolean(screen.queryByRole('link'))).toBe(!planned);
  select();
  expect(screen.queryByRole('link')).toBeNull();
  await act(async()=>{fireEvent.click(button());});
  expect(screen.queryByRole('link')).toBeNull();
  expect(config.writes).toEqual([{...expected,...(planned?{scheduled_reviews:true,due_at:scheduled.scheduled_for}:{})}]);
  expect(request.mock.calls.some(([url])=>url===receipt)).toBe(true);
  expect(screen.getByText(planned?/已登记预约采集/:/已登记自动采集/)).toBeTruthy();
  expect(screen.queryByLabelText('采集浏览器')).toBeNull();
});

it('未就绪、临时、到期、其他品牌和旧客户端不能承担原预约',async()=>{
  const config=setup();
  config.items=[{client:undefined},{ready_brand_ids:['c'.repeat(32)]},{scheduled_reviews:undefined},
    {expires_at:scheduled.scheduled_for},{expires_at:'2020-01-01T00:00:00Z'}]
    .map((item,i)=>({...device,binding_id:String(i).repeat(32),...item}));
  await open(scheduled);
  expect(screen.getByText(/暂无授权覆盖/)).toBeTruthy();
  expect(screen.queryByLabelText('采集浏览器')).toBeNull();
});

it('设备代次改变不替换成新机，不提交原授权',async()=>{
  const config=setup();
  await open();
  select();
  config.items=[{...device,resource_generation:4}];
  await act(async()=>{fireEvent.click(button());});
  expect(screen.getByText(/原浏览器已离线/)).toBeTruthy();
  expect(config.writes).toEqual([]);
  expect(button().disabled).toBe(true);
});

it('未知回执只读原设备，冲突、缺少权限均不重放，确认未提交后才能再次手动选择',async()=>{
  vi.useFakeTimers();
  const config=setup();
  config.error=true;
  config.readback=new ApiError(409,'REVIEW_START_CONFLICT');
  await open();
  select();
  await act(async()=>{fireEvent.click(button());});
  expect(screen.getByText(/请勿重复提交/)).toBeTruthy();
  for(const result of [new ApiError(403,'PERMISSION_DENIED'),{...expected,task_id:'other'}]){
    config.readback=result;
    await act(async()=>vi.advanceTimersByTimeAsync(5000));
    expect(screen.queryByLabelText('采集浏览器')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  }
  config.readback=new ApiError(404,'RESOURCE_NOT_FOUND');
  await act(async()=>vi.advanceTimersByTimeAsync(5000));
  expect(button().disabled).toBe(true);
  expect(config.writes).toHaveLength(1);
});
it('断网后原设备已有匹配回执则显示登记状态，不补发请求',async()=>{
  const config=setup();
  config.error=true;
  config.readback=expected;
  await open();
  select();
  await act(async()=>{fireEvent.click(button());});
  expect(screen.getByText(/已登记自动采集/)).toBeTruthy();
  expect(config.writes).toHaveLength(1);
});
it.each(['AUTO','STORE_BUSY','EXPIRED','UNAVAILABLE','AUTHORIZED','bad'])('已有授权或状态未知 %s 不展示再次启动',async state=>{
  const config=setup();
  config.state=state;
  await open();
  expect(screen.queryByLabelText('采集浏览器')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expect(request.mock.calls.map(([url])=>url)).toEqual([status]);
});
it('按服务端原单授权过期回执提示重新预约，不根据电脑时间推断',async()=>{
  vi.useFakeTimers();
  const config=setup();
  config.state='EXPIRED';
  await open(scheduled);
  expect(screen.getByText(/预约采集已过期.*重新预约/)).toBeTruthy();
  await act(async()=>vi.advanceTimersByTimeAsync(12000));
  expect(request.mock.calls.map(([url])=>url)).toEqual([status]);
  expect(screen.queryByRole('link')).toBeNull();
});

it('服务未开通时不提示设备就绪，也不引导安装',async()=>{
  const config=setup();
  config.deny=true;
  await open();
  expect(screen.getByText(/暂未开通/)).toBeTruthy();
  const original=screen.getByText('原环境 · 手动打开采集程序');
  expect(original.closest('details')?.open).toBe(false);
  fireEvent.click(original);
  expect(screen.getByRole('link',{name:'打开员工客户端采集'})).toBeTruthy();
  expect(screen.queryByLabelText('采集浏览器')).toBeNull();
});
it('其他员工、品牌、店铺、项目、已采集和预约资料不全均不查询设备',async()=>{
  setup();
  for (const change of [{employee_id:'other'},{brand_id:'other'},{shop_id:'other'},{operation:'price'},
    {state:'RUNNING'},{result:{}},{state:'SCHEDULED'},{...scheduled,scheduled_for:'invalid'}]){
    await open({...task,...change});
  }
  expect(request).not.toHaveBeenCalled();
});

it.each([403,404])('授权状态查询失败 %s 不意味着可以手动启动',async code=>{
  const config=setup();
  config.statusError=new ApiError(code,code===403?'PERMISSION_DENIED':'RESOURCE_NOT_FOUND');
  await open();
  expect(screen.getByText(/暂时无法确认本单授权/)).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByLabelText('采集浏览器')).toBeNull();
});
it('开通状态在提交前变化时只保留已核实的手动入口',async()=>{
  const config=setup();
  await open();
  select();
  config.enabled=false;
  await act(async()=>{fireEvent.click(button());});
  expect(config.writes).toHaveLength(0);
  expect(screen.queryByLabelText('采集浏览器')).toBeNull();
  expect(screen.getByRole('link',{name:'打开员工客户端采集'})).toBeTruthy();
});
