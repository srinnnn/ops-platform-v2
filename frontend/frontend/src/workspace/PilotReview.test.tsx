import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, test, vi} from 'vitest';
import PilotReview from './PilotReview';

vi.mock('../api/http.js',async importOriginal=>({
  ...await importOriginal<typeof import('../api/http.js')>(), csrfValue:()=> 'synthetic-csrf',
}));
const app='p4-bape-price-verification';
const readiness='/api/core/v1/automation/my-review-resources';
afterEach(()=>{cleanup();vi.unstubAllGlobals();sessionStorage.clear();});

test('BAPE selects a shop, confirms mapping and posts a scoped P4 task',async()=>{
  const row={task_id:'sample-task',brand_id:'test-bape',application_id:app,shop_id:'shop',state:'QUEUED'};
  const fetcher=vi.fn(async (url:string)=>{
    if(url===readiness+'?brand_id=test-bape&application_id='+app)return Response.json({resources:[],portable_review_available:true});
    if(url.startsWith('/api/p4/v1/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'试点店铺'}]});
    if(url.startsWith('/api/p4/v1/tasks?'))return Response.json({items:[]});
    if(url.endsWith('/inspection'))return Response.json({sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    return Response.json(row);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate/>);
  await screen.findByText('试点店铺');
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[new File(['sample'],'sample.xlsx')]}});
  fireEvent.click(screen.getByText('预览表头'));
  await screen.findByText('确认字段映射');
  fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'1'}});
  fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:'2'}});
  fireEvent.submit(screen.getByRole('button',{name:'发起价格核验'}).closest('form')!);
  await screen.findByText('任务 sample-task · 等待员工端');
  expect((await screen.findByRole('link', {name:'在本机开始复核'})).getAttribute('href')).toBe(
    'ops-p4-review://start?brand_id=test-bape&application_id=p4-bape-price-verification&task_id=sample-task',
  );
  const submit=fetcher.mock.calls.find(call=>call[0]==='/api/p4/v1/bape/price-verifications');
  const options=(submit as unknown as [string,RequestInit])[1];
  expect(options.method).toBe('POST');
  expect(new Headers(options.headers).get('Idempotency-Key')).toBeTruthy();
  expect((options.body as FormData).get('brand_id')).toBe('test-bape');
  expect((options.body as FormData).get('application_id')).toBe(app);
  expect(JSON.parse(String((options.body as FormData).get('mapping')))).toMatchObject({sheet:'价格',code_column:1,price_column:2,grain:'SKU'});
});

test('view-only HCO ignores BAPE data in a task readback', async()=>{
  vi.stubGlobal('fetch',vi.fn(async (url:string)=>Response.json(
    url.includes('task-hco')
      ? {task_id:'task-hco',brand_id:'test-bape',application_id:app,state:'COMPLETED'}
      : {items:[]},
  )));
  render(<PilotReview brandId="test-hco" applicationId="p4-anf-hco-review" employeeId="employee" canCreate={false}/>);
  expect(screen.queryByText('发起活动复查')).toBeNull();
  fireEvent.change(screen.getByLabelText('查询已有任务'),{target:{value:'task-hco'}});
  fireEvent.click(screen.getByText('查看任务'));
  await waitFor(()=>expect(screen.getByRole('status').textContent).toBe('返回任务与当前品牌或应用不符。'));
});


test.each(['QUEUED','CLAIMED','RUNNING','UNKNOWN','COMPLETED'])('checks scoped readiness only for queued ANF work (%s)',async state=>{
  const active=state==='QUEUED';
  const scopedReadiness=readiness+'?brand_id=test-anf&application_id=p4-anf-hco-review';
  const fetcher=vi.fn(async (url:string)=>Response.json(url===scopedReadiness
    ? {resources:[],portable_review_available:true}
    : url.endsWith('/resume-task')
      ? {task_id:'resume-task',brand_id:'test-anf',application_id:'p4-anf-hco-review',state}
      : {items:[]}));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="test-anf" applicationId="p4-anf-hco-review" employeeId="employee" canCreate openTask="resume-task"/>);
  await screen.findByText(/^任务 resume-task/);
  if(active) await screen.findByRole('link',{name:'在本机开始复核'});
  else expect(screen.queryByRole('link',{name:'在本机开始复核'})).toBeNull();
  expect(fetcher.mock.calls.some(([url])=>url===scopedReadiness)).toBe(active);
});

test('view-only employee reads an existing queued task without getting a local execution link',async ()=>{
  const fetcher=vi.fn(async (url:string)=>Response.json(
    url.endsWith('/resume-task')
      ? {task_id:'resume-task',brand_id:'test-hco',application_id:'p4-anf-hco-review',state:'QUEUED'}
      : {items:[]},
  ));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="test-hco" applicationId="p4-anf-hco-review" employeeId="employee" canCreate={false} openTask="resume-task"/>);
  await screen.findByText('任务 resume-task · 等待员工端');
  expect(screen.queryByRole('link',{name:'在本机开始复核'})).toBeNull();
  expect(fetcher.mock.calls.some(([url])=>url.startsWith(readiness))).toBe(false);
});

test.each([
  ['unadmitted HCO',()=>Response.json({resources:[],portable_review_available:false})],
  ['old Core',()=>Response.json({resources:[{state:'READY'}]})],
  ['string value',()=>Response.json({resources:[],portable_review_available:'true'})],
  ['failed Core read',()=>Response.json({error:{code:'DEPENDENCY_UNAVAILABLE'}},{status:503})],
])('keeps queued work visible without a portable link for %s',async (_scenario, reply)=>{
  const fetcher=vi.fn(async (url:string)=>url===readiness+'?brand_id=test-hco&application_id=p4-anf-hco-review'
    ? reply()
    : Response.json(url.endsWith('/resume-task')
      ? {task_id:'resume-task',brand_id:'test-hco',application_id:'p4-anf-hco-review',state:'QUEUED'}
      : {items:[]}));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="test-hco" applicationId="p4-anf-hco-review" employeeId="employee" canCreate openTask="resume-task"/>);
  await screen.findByText('任务 resume-task · 等待员工端');
  await waitFor(()=>expect(fetcher.mock.calls.some(([url])=>url.startsWith(readiness))).toBe(true));
  expect(screen.queryByRole('link',{name:'在本机开始复核'})).toBeNull();
  expect(screen.getByRole('link',{name:'打开本品牌工具集'})).toBeTruthy();
});

test('ignores delayed readiness from a previously selected brand',async()=>{
  const anf='p4-anf-hco-review';
  let resolveFirst!:(response:Response)=>void;
  const firstReply=new Promise<Response>(resolve=>{resolveFirst=resolve;});
  const fetcher=vi.fn(async (url:string)=>{
    if(url===readiness+'?brand_id=test-bape&application_id='+app)return firstReply;
    if(url===readiness+'?brand_id=test-hco&application_id='+anf)return Response.json({resources:[],portable_review_available:false});
    if(url.endsWith('/resume-task'))return Response.json({task_id:'resume-task',
      brand_id:url.includes('/bape/')?'test-bape':'test-hco',application_id:url.includes('/bape/')?app:anf,state:'QUEUED'});
    return Response.json({items:[]});
  });
  vi.stubGlobal('fetch',fetcher);
  const {rerender}=render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate openTask="resume-task"/>);
  await waitFor(()=>expect(fetcher.mock.calls.some(([url])=>url.startsWith(readiness+'?brand_id=test-bape'))).toBe(true));
  rerender(<PilotReview brandId="test-hco" applicationId={anf} employeeId="employee" canCreate openTask="resume-task"/>);
  await waitFor(()=>expect(fetcher.mock.calls.some(([url])=>url.startsWith(readiness+'?brand_id=test-hco'))).toBe(true));
  await act(async()=>resolveFirst(Response.json({resources:[],portable_review_available:true})));
  expect(screen.queryByRole('link',{name:'在本机开始复核'})).toBeNull();
});
