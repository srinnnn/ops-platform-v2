import {createHash,webcrypto} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import PilotReview from './PilotReview';
import {prepareReviewTask,readReviewSubmission} from './reviewTaskSubmission';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'synthetic-csrf'}));
vi.mock('./BapeBrowser',async original=>({...await original<typeof import('./BapeBrowser')>(),
  useBapeBrowser:()=>({selected:'a'.repeat(32)+':'+'b'.repeat(32)+':1',fields:null}),checkBapeBrowser:vi.fn()}));

afterEach(()=>{cleanup();localStorage.clear();sessionStorage.clear();vi.unstubAllGlobals();});

it('确认时按旧员工机原键找回本人核价并打开原任务，跳过无关历史，不重建或导出',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  vi.stubGlobal('navigator',{locks:{request:async(_:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  const scope={employee_id:'owner',brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',shop_id:'22'};
  const flow={taskName:'核验目标价',plannedTime:null,onSubmitted:vi.fn()};
  const sha256=createHash('sha256').update('synthetic').digest('hex');
  await expect(prepareReviewTask(scope,{sha256,mapping:'{}'},flow,async()=>{throw Error('回执中断');},
    new AbortController().signal)).rejects.toThrow('回执中断');
  const old=readReviewSubmission(scope)!;
  const base='/api/p4/v1/bape/price-verifications';
  const original={...scope,task_id:'f'.repeat(32),state:'RUNNING',execution_id:'original-execution',tool:'bape',
    operation:'price_review',standard_sha256:sha256};
  const writes:string[]=[];
  const reads:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,opts?:RequestInit)=>{
    if(opts?.method==='POST')writes.push(path);
    else reads.push(path);
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'22',label:'BAPE 智慧商城'}]});
    if(path.includes('/tasks?'))return Response.json({items:['c','d'].map(id=>({...original,task_id:id.repeat(32)}))});
    if(path===base+'/inspection')return Response.json({sha256,sheets:[{name:'价格',rows:[{number:1,values:['SKU','目标价']}]}]});
    if(path.startsWith(base+'/submission?'))return Response.json({...scope,state:'FOUND',task_id:original.task_id,idempotency_key:old.key});
    if(path===base+'/'+original.task_id)return Response.json(original);
    return Response.json({}, {status:404});
  }));
  render(<PilotReview brandId={scope.brand_id} applicationId={scope.application_id} employeeId={scope.employee_id} canCreate flow={flow}/>);
  await screen.findByText('BAPE 智慧商城');
  const file=new File(['synthetic'],'targets.xlsx');
  Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode('synthetic').buffer});
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[file]}});
  await screen.findByText('确认商品编码和目标价');
  const submit=screen.getByRole('button',{name:'确认导出全部商品并开始核验'});
  expect((submit as HTMLButtonElement).disabled).toBe(false);
  fireEvent.submit(submit.closest('form')!);
  await screen.findByText('任务 '+original.task_id+' · 正在执行');
  expect(reads.some(path=>path.startsWith(base+'/submission?')&&path.includes(old.key))).toBe(true);
  expect(reads).toContain(base+'/'+original.task_id);
  expect(writes).toEqual([base+'/inspection']);
  expect(flow.onSubmitted).not.toHaveBeenCalled();
  expect(screen.queryByText(/采集浏览器已变化/)).toBeNull();
});
