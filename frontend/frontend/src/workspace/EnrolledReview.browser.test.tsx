import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import EnrolledReview from './EnrolledReview';
import {saveExecutionName} from '../api/executionNames';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('../api/executionNames',async original=>({...await original<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
beforeEach(()=>{
  localStorage.clear();
  vi.stubGlobal('crypto',webcrypto);
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_key:unknown,_options:unknown,fn:(lock:object)=>unknown)=>fn({})}});
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.resetAllMocks();});

const employee='owner',actions=['view','execute','file.upload'];
const scope={brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review'};
const shop={...scope,tool:'rapido' as const,shop_id:'sit-rapido-review',label:'合成店铺'};
const browser={employee_id:employee,binding_id:'a'.repeat(32),resource_id:'b'.repeat(32),resource_generation:3,
  revoked:false,redeemed:true,device_name:'原浏览器',expires_at:'2099-01-01T00:00:00Z',client:'chrome',ready_brand_ids:[scope.brand_id]};
const pc={...browser,binding_id:'c'.repeat(32),device_name:'电脑',client:undefined,pilot_auto:true,ready_brand_ids:undefined};
const prepared={...shop,task_id:'d'.repeat(32),standard_sha256:'e'.repeat(64),employee_id:employee,state:'PREPARED',operation:'coupon'};
const queued={...prepared,execution_id:'f'.repeat(32),state:'QUEUED'};
const approval={...scope,task_id:queued.task_id,execution_id:queued.execution_id,binding_id:browser.binding_id,
  resource_generation:3,chrome_rapido_coupon:true};
const root='/api/core/v1',p4='/api/p4/v1',starts=root+'/automation/my-review-starts';
const status=starts+'/'+queued.execution_id;
const devices=root+'/me/device-bindings';
const chrome=devices+'?'+new URLSearchParams({...scope,client:'chrome'});
const receipt=status+'?'+new URLSearchParams({binding_id:browser.binding_id,resource_generation:'3'});
const detail=p4+'/tasks/'+prepared.task_id;
const capture={...queued,chrome_rapido_coupon:true,capture_sha256:'0'.repeat(64),state:'RUNNING',execution_state:'RUNNING',
  coupon_review_revision:0,coupon_review_pending:false,coupon_review_locked:false,coupon_checks:{C1:'pending'},result:{outcome:'UNKNOWN'}};
function harness(opts:{plannedTime?:string;stale?:boolean;wrong?:boolean;missing?:boolean;changed?:boolean;before?:string;
    browsers?:unknown[];onlyBrowser?:boolean}={}){
  const submitted=vi.fn();
  const writes:{path:string;body:unknown}[]=[],reads:string[]=[];
  let task:typeof prepared=prepared,lookups=0,granted=false;
  const fetcher=vi.fn(async(path:string,init?:RequestInit)=>{
    const post=init?.method==='POST';
    if(post)writes.push({path,body:init?.body?JSON.parse(String(init.body)):undefined});
    else reads.push(path);
    if(path===devices)return Response.json({items:opts.onlyBrowser?[]:[pc]});
    if(path===chrome){
      const changed=++lookups>1&&opts.stale||lookups>2&&opts.changed;
      return Response.json({items:opts.browsers??[changed?{...browser,resource_generation:4}:browser]});
    }
    if(path.includes('/tasks?brand_id='))return Response.json({items:[]});
    if(path===p4+'/rapido/tasks')return Response.json(prepared);
    if(path===detail+'/dispatch')task=queued;
    if(path===detail||path===detail+'/dispatch')return Response.json(task);
    if(path===status)return Response.json({task_id:queued.task_id,execution_id:queued.execution_id,
      start_status:granted?'AUTO':opts.before??'MANUAL',...(!granted?{chrome_rapido_coupon:true}:{})});
    if(path===starts){
      granted=true;
      throw Error('approval response lost');
    }
    if(path===receipt){
      if(opts.missing)return Response.json({error:{code:'RESOURCE_NOT_FOUND'}},{status:404});
      return Response.json(opts.wrong?{...approval,resource_generation:4}:approval);
    }
    return Response.json({},{status:404});
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EnrolledReview shops={[shop]} employee={employee} actions={actions} onDenied={vi.fn()}
    flow={{taskName:'原单',plannedTime:opts.plannedTime??null,onSubmitted:submitted}}/>);
  fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:'coupon'}});
  fireEvent.change(screen.getByLabelText(/优惠券编号/),{target:{value:'C1，C2'}});
  const submit=()=>fireEvent.submit(screen.getByRole('button',{name:'保存标准并创建任务'}).closest('form')!);
  const choose=async()=>{
    const option=await screen.findByRole('option',{name:/Chrome 插件 · 原浏览器/});
    fireEvent.change(option.closest('select')!,{target:{value:browser.binding_id}});
    submit();
  };
  return {submitted,choose,reads,writes,submit};
}

it('同一表单明确选本人 Chrome，审批回包丢失只读回原授权，不启用员工机',async()=>{
  const x=harness();
  await screen.findByRole('option',{name:/员工机 · 电脑/});
  expect(screen.getByRole('button',{name:'保存标准并创建任务'}).hasAttribute('disabled')).toBe(true);
  await x.choose();
  await waitFor(()=>expect(x.submitted).toHaveBeenCalledTimes(1));
  await screen.findByText('已登记自动执行，等待指定设备领取。');
  expect(x.writes).toEqual([
    {path:p4+'/rapido/tasks',body:{...scope,shop_id:shop.shop_id,standard:{operation:'coupon',files:{},coupon_ids:['C1','C2']}}},
    {path:detail+'/dispatch',body:undefined},{path:starts,body:approval}
  ]);
  expect(x.reads.filter(path=>path===chrome)).toHaveLength(3);
  expect(x.reads).toContain(receipt);
  expect(saveExecutionName).toHaveBeenCalledTimes(1);
  expect(x.reads.some(path=>path.includes('my-review-resources'))).toBe(false);
});

it.each([{wrong:true},{missing:true}])('原授权不确定时不换设备、不重放确认，恢复必须读回原单 %s',async opts=>{
  const x=harness(opts);
  await x.choose();
  const retry=await screen.findByRole('button',{name:'核对并继续原任务'});
  await waitFor(()=>expect(x.reads).toContain(receipt));
  expect(x.submitted).not.toHaveBeenCalled();
  opts.wrong=false;opts.missing=false;
  fireEvent.click(retry);
  await waitFor(()=>expect(x.submitted).toHaveBeenCalledTimes(1));
  expect(x.writes.filter(w=>w.path===starts)).toHaveLength(1);
  expect(saveExecutionName).toHaveBeenCalledTimes(1);
});

it.each([{stale:true},{changed:true},{before:'AUTO'},{before:'STORE_BUSY'}])('设备或执行状态变化不会改派到员工机 %s',async opts=>{
  const x=harness(opts);
  await x.choose();
  await screen.findByRole('alert');
  expect(x.submitted).not.toHaveBeenCalled();
  expect(x.writes.some(w=>w.path===starts)).toBe(false);
  if('stale' in opts)expect(x.writes).toHaveLength(0);
});

it('预约优惠券仍由 Windows 执行，不能使用 Chrome',async()=>{
  const x=harness({plannedTime:'2098-01-01T00:00:00Z'});
  await screen.findByText('电脑');
  expect(x.reads).not.toContain(chrome);
  expect(screen.queryByText(/Chrome 插件/)).toBeNull();
});

it.each([['MANUAL',true],['AUTO',false],['STORE_BUSY',false],['AUTHORIZED',false],['UNAVAILABLE',false]] as const)(
  '原优惠券任务仅在可手动领取时保留 Windows 入口 %s',async (start_status,manual)=>{
    const reads:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(path:string)=>{
      reads.push(path);
      if(path===status)return Response.json({task_id:queued.task_id,execution_id:queued.execution_id,start_status});
      if(path.includes('my-review-resources'))return Response.json({portable_review_available:true});
      return Response.json(queued);
    }));
    render(<EnrolledReview shops={[shop]} employee={employee} actions={actions} onDenied={vi.fn()}
      openTask={prepared.task_id} expectedExecution={queued.execution_id}/>);
    await waitFor(()=>expect(reads).toContain(status));
    if(manual)await screen.findByRole('link',{name:'打开员工客户端采集'});
    else{
      await waitFor(()=>expect(screen.queryByText('正在核实原任务的执行方式…')).toBeNull());
      expect(screen.queryByRole('link',{name:'打开员工客户端采集'})).toBeNull();
      expect(reads.some(path=>path.includes('my-review-resources'))).toBe(false);
    }
  });

it.each([{employee_id:'another'},{ready_brand_ids:['6'.repeat(32)]},{revoked:true},{expires_at:'2001-01-01T00:00:00Z'}])(
  '只显示本人已就绪、授权有效的浏览器 %s',async delta=>{
    const x=harness({browsers:[{...browser,...delta}]});
    await screen.findByRole('option',{name:/员工机 · 电脑/});
    expect(screen.queryByText(/Chrome 插件 ·/)).toBeNull();
    expect(x.writes).toHaveLength(0);
  });

it('重复券号不能登记设备或创建任务',async()=>{
  const x=harness({onlyBrowser:true});
  fireEvent.change(screen.getByLabelText(/优惠券编号/),{target:{value:'C1，C1'}});
  await x.choose();
  expect((await screen.findByRole('alert')).textContent).toContain('不重复');
  expect(x.writes).toHaveLength(0);
});

function open(initial:Record<string,unknown>,onRead?:(n:number)=>Record<string,unknown>){
  let reads=0;
  const writes:{path:string;body:unknown}[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,init?:RequestInit)=>{
    if(init?.method==='POST'){
      writes.push({path,body:JSON.parse(String(init.body))});
      throw Error('lost response');
    }
    return Response.json(onRead?.(++reads)??initial);
  }));
  render(<EnrolledReview shops={[shop]} employee={employee} actions={actions} onDenied={vi.fn()}
    openTask={prepared.task_id} expectedExecution={queued.execution_id}/>);
  return writes;
}
const reviewed={...capture,coupon_review_revision:1,coupon_checks:{C1:'problem'},coupon_reviews:{C1:{status:'problem'}}};
const locked={...reviewed,coupon_review_locked:true};
const closed={...locked,state:'COMPLETED',execution_state:'EXECUTION_COMPLETED',closure_state:'RECEIVED',review_outcome:'FAIL'};
async function save(){
  fireEvent.change(await screen.findByRole('combobox',{name:'优惠券'}),{target:{value:'C1'}});
  fireEvent.change(screen.getByLabelText('核对意见'),{target:{value:'problem'}});
  fireEvent.click(screen.getByRole('button',{name:'保存意见'}));
}
it('采集已回传、执行仍在运行时允许逐张核对，保存后读回真实归档状态',async()=>{
  const writes=open(capture,n=>n===3?closed:capture);
  await save();
  await screen.findByText(/已归档，浏览器已结束采集。发现差异/);
  expect(writes).toEqual([{path:p4+'/rapido/tasks/'+capture.task_id+'/coupon-reviews',
    body:{standard_sha256:capture.standard_sha256,capture_sha256:capture.capture_sha256,expected_revision:0,
      reviews:[{coupon_id:'C1',status:'problem',note:''}]}}]);
  expect(screen.queryByRole('button',{name:'保存意见'})).toBeNull();
});
it('提交前另一个页面已锁定，禁止再次写入，不能显示归档完成',async()=>{
  const writes=open(capture,n=>n===1?capture:locked);
  await save();
  await screen.findByText(/复核意见已锁定/);
  expect(writes).toHaveLength(0);
  expect(screen.queryByRole('button',{name:'保存意见'})).toBeNull();
  expect(screen.queryByText(/已归档，浏览器/)).toBeNull();
});
it('提交前撤权，隐藏原优惠券与核对表单，不提交人工意见',async()=>{
  let calls=0;
  const denied=vi.fn();
  vi.stubGlobal('fetch',vi.fn(async()=>++calls===1?Response.json(capture):Response.json({},{status:403})));
  render(<EnrolledReview shops={[shop]} employee={employee} actions={actions} onDenied={denied}
    openTask={prepared.task_id} expectedExecution={queued.execution_id}/>);
  await save();
  await waitFor(()=>expect(denied).toHaveBeenCalledTimes(1));
  expect(calls).toBe(2);
  expect(screen.queryByRole('button',{name:'保存意见'})).toBeNull();
  expect(screen.queryByText(/已采集 1 张/)).toBeNull();
});
it.each(['MISSING','PENDING'])('缺少真实关闭回执 %s 不报已归档',async closure_state=>{
  open({...closed,closure_state});
  await screen.findByText(/归档回执待确认/);
  expect(screen.queryByRole('button',{name:'保存意见'})).toBeNull();
});
it.each([true,false])('仅继续原次归档，不重复提交人工核对 %s',async pending=>{
  const original={...capture,state:'ARCHIVE_PENDING',coupon_review_pending:pending};
  const writes=open(original,n=>n===3?closed:original);
  const retry=await screen.findByRole('button',{name:/继续归档/});
  expect(screen.queryByRole('button',{name:'保存意见'})).toBeNull();
  fireEvent.click(retry);
  await screen.findByText(/已归档，浏览器已结束采集。发现差异/);
  expect(writes).toEqual([{path:detail+'/coupon-archive/retry',body:{}}]);
});
