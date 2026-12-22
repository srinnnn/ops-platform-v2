import {afterEach,expect,it,vi} from 'vitest';
import {coreRequest} from './core';
import {chromeDevices,onlineReviewComputers,registerConfirmedComputer} from './anfReviewStart';

vi.mock('./core',async original=>({...await original<typeof import('./core')>(),coreRequest:vi.fn()}));
const employee='employee-1',signal=new AbortController().signal;
const scope={brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',client:'chrome'};
const computer={employee_id:employee,binding_id:'a'.repeat(32),resource_id:'c'.repeat(32),resource_generation:2,
  device_name:'员工机',redeemed:true,revoked:false,expires_at:'2099-01-01T00:00:00Z',pilot_auto:true as const};
const browser={...computer,client:'chrome' as const,binding_id:'b'.repeat(32),device_name:'我的浏览器',
  ready_brand_ids:[scope.brand_id],scheduled_reviews:true as const};
afterEach(()=>vi.resetAllMocks());

it('查询本人登记与 BAPE 可接单浏览器分别指定范围，员工机仍走原路径',async()=>{
  const idle={...browser,binding_id:'f'.repeat(32),ready_brand_ids:undefined};
  const expired={...browser,binding_id:'e'.repeat(32),expires_at:'2000-01-01T00:00:00Z'};
  vi.mocked(coreRequest).mockResolvedValue({items:[computer,browser,idle,expired]});
  expect(await onlineReviewComputers(employee,signal)).toEqual([computer]);
  expect(await chromeDevices(employee,signal)).toEqual([browser,idle]);
  expect(await chromeDevices(employee,signal,scope)).toEqual([browser]);
  expect(vi.mocked(coreRequest).mock.calls.map(([path])=>path)).toEqual([
    '/me/device-bindings','/me/device-bindings?client=chrome','/me/device-bindings?'+new URLSearchParams(scope),
  ]);
});

it.each([{brand_id:'a'.repeat(32)},{application_id:'other'},{client:'other'}])('拒绝越界的浏览器接单范围 %s',async delta=>{
  await expect(chromeDevices(employee,signal,{...scope,...delta})).rejects.toThrow();
  expect(coreRequest).not.toHaveBeenCalled();
});

it.each([{employee_id:'other'},{redeemed:false},{revoked:true},{resource_generation:0},{ready_brand_ids:['invalid']}])(
  '本人登记不接受异常或错身份的记录 %s',async delta=>{
    vi.mocked(coreRequest).mockResolvedValue({items:[{...browser,...delta}]});
    await expect(chromeDevices(employee,signal,scope)).rejects.toThrow();
  });

it('品牌不符、混合多个品牌或未就绪的登记均不能领取 BAPE 任务',async()=>{
  const items=[['d'.repeat(32)],[scope.brand_id,'c'.repeat(32)],[]].map((ready_brand_ids,i)=>
    ({...browser,binding_id:String(i).repeat(32),ready_brand_ids}));
  vi.mocked(coreRequest).mockResolvedValue({items});
  expect(await chromeDevices(employee,signal,scope)).toEqual([]);
});

it('浏览器不能冒充员工机提交其他品牌启动确认',async()=>{
  const task={employee_id:employee,brand_id:'a'.repeat(32),application_id:'other',shop_id:'11',task_id:'task',execution_id:'exec'};
  await expect(registerConfirmedComputer(task,browser,task,signal)).rejects.toThrow();
  expect(coreRequest).not.toHaveBeenCalled();
});
