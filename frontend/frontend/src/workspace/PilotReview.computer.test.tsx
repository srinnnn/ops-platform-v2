import {createHash} from 'node:crypto';
import {webcrypto} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import PilotReview from './PilotReview';
import {saveExecutionName} from '../api/executionNames';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
afterEach(()=>{cleanup();localStorage.clear();sessionStorage.clear();vi.unstubAllGlobals();vi.resetAllMocks();});
const brand='b3fcfcc319ba669fae2a92780cc62601',app='p4-bape-price-verification';
const props={brandId:brand,applicationId:app,employeeId:'owner'};
const computer={employee_id:'owner',device_name:'指定电脑',binding_id:'a'.repeat(32),resource_generation:2,
  resource_id:'b'.repeat(32),expires_at:'2099-02-01T00:00:00Z',redeemed:true,revoked:false,bape_ready:true};
const original={brand_id:brand,application_id:app,employee_id:'owner',shop_id:'shop',task_id:'f'.repeat(32),standard_sha256:'c'.repeat(64)};
const queued={...original,execution_id:'execution-a',state:'QUEUED'};
const starts='/api/core/v1/automation/my-review-starts';

function backend(status:string,devices=()=>[computer],lose=false){
  vi.stubGlobal('crypto',webcrypto);
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_k:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const writes:unknown[]=[];
  let created=false;
  const fetcher=vi.fn(async(path:string,opts?:RequestInit)=>{
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'指定店铺'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    if(path.endsWith('/inspection'))return Response.json({sha256:createHash('sha256').update('synthetic').digest('hex'),sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    if(path.endsWith('/me/device-bindings'))return Response.json({items:devices()});
    if(path.endsWith('/bape/price-verifications'))created=true;
    if(path.endsWith('/dispatch'))created=false;
    if(path===starts){
      const body=JSON.parse(String(opts?.body));writes.push(body);
      if(lose)throw Error('lost');
      return Response.json(body);
    }
    if(path===starts+'/execution-a'){
      if(status==='DENIED')return Response.json({error:{code:'PERMISSION_DENIED'}},{status:403});
      return Response.json({execution_id:queued.execution_id,task_id:status==='OTHER'?'other-task':queued.task_id,start_status:status==='OTHER'?'MANUAL':status});
    }
    if(path.includes('/my-review-resources?'))return Response.json({portable_review_available:true});
    return Response.json(created?{...original,state:'PREPARED'}:queued);
  });
  vi.stubGlobal('fetch',fetcher);
  return {fetcher,writes};
}

async function prepare(plannedTime:string|null=null){
  const done=vi.fn();
  render(<PilotReview {...props} canCreate flow={{taskName:'价格核验',plannedTime,onSubmitted:done}}/>);
  await screen.findByText('指定店铺');
  const file=new File(['synthetic'],'source.xlsx');
  Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('synthetic').buffer});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});
  fireEvent.click(screen.getByRole('button',{name:'预览表头'}));
  await screen.findByText('确认字段映射');
  fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'1'}});
  fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:'2'}});
  return {done,form:screen.getByRole('button',{name:'发起价格核验'}).closest('form')!};
}
const launch=()=>screen.queryByRole('link',{name:'打开员工端采集价格'});
it.each([false,true])('指定电脑只登记原执行，丢失答复只读取原授权 %s',async lose=>{
  const {fetcher,writes}=backend('AUTO',()=>[computer],lose);
  const {done,form}=await prepare();
  fireEvent.change(await screen.findByLabelText('执行方式'),{target:{value:computer.binding_id}});
  fireEvent.submit(form);fireEvent.submit(form);
  await screen.findByText(/已登记自动执行/);
  expect(writes).toEqual([{brand_id:brand,application_id:app,task_id:original.task_id,execution_id:queued.execution_id,binding_id:computer.binding_id,resource_generation:2}]);
  expect(fetcher.mock.calls.filter(([path])=>path.endsWith('/me/device-bindings'))).toHaveLength(2);
  expect(vi.mocked(saveExecutionName).mock.invocationCallOrder[0]).toBeLessThan(fetcher.mock.invocationCallOrder[fetcher.mock.calls.findIndex(([path])=>path===starts)]);
  expect(done).toHaveBeenCalledTimes(lose?0:1);
  expect(launch()).toBeNull();
  expect(JSON.stringify([localStorage,sessionStorage])).not.toContain(computer.binding_id);
});
it('登记请求未抵达中台，按原执行读回可手动后恢复入口，不重发登记',async()=>{
  const {fetcher,writes}=backend('MANUAL',()=>[computer],true);
  const {form}=await prepare();
  fireEvent.change(await screen.findByLabelText('执行方式'),{target:{value:computer.binding_id}});
  fireEvent.submit(form);
  await waitFor(()=>expect(launch()).not.toBeNull());
  expect(writes).toHaveLength(1);
  expect(fetcher.mock.calls.some(([path])=>path===starts+'/execution-a')).toBe(true);
});
it('只有一台也不默认授权，保留手动启动',async()=>{
  const {writes}=backend('MANUAL');
  const {form}=await prepare();
  expect((await screen.findByLabelText('执行方式') as HTMLSelectElement).value).toBe('');
  fireEvent.submit(form);
  await waitFor(()=>expect(launch()).not.toBeNull());
  expect(writes).toHaveLength(0);
});
it('确认前设备换代时不创建、不改派',async()=>{
  let n=0;
  const {fetcher,writes}=backend('AUTO',()=>n++?[{...computer,resource_generation:3}]:[computer]);
  const {form}=await prepare();
  fireEvent.change(await screen.findByLabelText('执行方式'),{target:{value:computer.binding_id}});
  fireEvent.submit(form);
  await screen.findByText(/尚未创建任务/);
  expect(fetcher.mock.calls.some(([path])=>path.endsWith('/bape/price-verifications'))).toBe(false);
  expect(writes).toHaveLength(0);
});
it('缺少配置和到期时间不足的电脑都不能被指定',async()=>{
  backend('MANUAL',()=>[computer,{...computer,binding_id:'e'.repeat(32),bape_ready:false,expires_at:'2100-01-01T00:00:00Z'}]);
  await prepare('2099-03-01T00:00:00Z');
  await screen.findByText(/暂无已配置 BAPE/);
  expect(screen.queryByLabelText('执行方式')).toBeNull();
});
it.each(['AUTO','AUTHORIZED','EXPIRED','DENIED','OTHER','STORE_BUSY','UNAVAILABLE'])('历史任务仅核对授权，禁止再次启动 %s',async status=>{
  const {fetcher,writes}=backend(status);
  render(<PilotReview {...props} canCreate={false} canExecute openTask={original.task_id} expectedExecution={queued.execution_id}/>);
  await screen.findByText(/指定电脑在线|已授权本机|授权已过期|无法核实执行授权|同店有任务/);
  expect(launch()).toBeNull();
  expect(writes).toHaveLength(0);
  expect(fetcher.mock.calls.some(([path])=>path.includes('/my-review-resources?')||path.endsWith('/me/device-bindings'))).toBe(false);
});
