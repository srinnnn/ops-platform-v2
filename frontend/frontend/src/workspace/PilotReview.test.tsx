import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, test, vi} from 'vitest';
import PilotReview from './PilotReview';

vi.mock('../api/http.js',async importOriginal=>({
  ...await importOriginal<typeof import('../api/http.js')>(), csrfValue:()=> 'synthetic-csrf',
}));
const app='p4-bape-price-verification';
const readiness='/api/core/v1/automation/my-review-resources';

test('can retry a failed shop read without leaving the new task or losing the file',async()=>{
  let reads=0;
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    if(url.includes('/pilot-shops'))return ++reads===1
      ?Response.json({detail:'CORE_REQUEST_REJECTED'},{status:503}):Response.json({items:[{shop_id:'shop',label:'测试店铺'}]});
    return Response.json({items:[]});
  }));
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate/>);
  const input=screen.getByLabelText('目标价表') as HTMLInputElement;
  fireEvent.change(input,{target:{files:[new File(['fixture'],'原表.xlsx')]}});
  fireEvent.click(await screen.findByRole('button',{name:'重新读取店铺'}));
  await screen.findByText('测试店铺');
  fireEvent.keyDown(screen.getByRole('button',{name:'新建任务'}),{key:'ArrowRight'});
  expect(document.activeElement).toBe(screen.getByRole('button',{name:'任务记录'}));
  expect(screen.queryByRole('button',{name:'发起价格核验'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'新建任务'}));
  expect(input.files?.[0]?.name).toBe('原表.xlsx');
});

test.each([[app,'/api/core/v1/bape'],['p4-anf-hco-review','/api/p4/v1']])('routes archive operations for %s to its scoped service',async(applicationId,prefix)=>{
  const row={task_id:'resume-task',brand_id:'current',application_id:applicationId,state:'COMPLETED',file_archive:{output:{state:'PENDING',files:[{file_id:'file-id',name:'结果.csv'}]}}};
  const filePath=prefix+'/tasks/resume-task/files/file-id';
  const fetcher=vi.fn(async(url:string)=>{
    if(url===filePath+'/access-authorizations')return Response.json({authorization_id:'test-grant'});
    if(url===filePath+'?authorization_id=test-grant')return new Response(null,{status:404});
    return Response.json(url.includes('/resume-task')?row:{items:[]});
  });
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="current" applicationId={applicationId} employeeId="employee" canCreate openTask="resume-task"/>);
  fireEvent.click(await screen.findByRole('button',{name:'下载 结果.csv'}));
  await waitFor(()=>expect(fetcher).toHaveBeenCalledWith(filePath+'?authorization_id=test-grant',expect.objectContaining({method:'GET'})));
  fireEvent.click(screen.getByRole('button',{name:'补交未确认的文件'}));
  await waitFor(()=>expect(fetcher).toHaveBeenCalledWith(prefix+'/tasks/resume-task/archive/retry',expect.objectContaining({method:'POST'})));
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();sessionStorage.clear();});

test('BAPE selects a shop, confirms mapping and posts a scoped P4 task',async()=>{
  const row={task_id:'sample-task',brand_id:'test-bape',application_id:app,shop_id:'shop',state:'QUEUED'};
  const fetcher=vi.fn(async (url:string)=>{
    if(url===readiness+'?brand_id=test-bape&application_id='+app)return Response.json({resources:[],portable_review_available:true});
    if(url.startsWith('/api/p4/v1/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'试点店铺'}]});
    if(url.startsWith('/api/p4/v1/tasks?'))return Response.json({items:[]});
    if(url.endsWith('/inspection'))return Response.json({sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格','商品']}]},{name:'备选表',rows:[{number:1,values:['备用编码']}]}]});
    return Response.json(row);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate/>);
  await screen.findByText('试点店铺');
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[new File(['sample'],'sample.xlsx')]}});
  fireEvent.click(screen.getByText('预览表头'));
  await screen.findByText('确认字段映射');
  expect(screen.queryByText('备用编码')).toBeNull();
  fireEvent.change(screen.getByLabelText('工作表'),{target:{value:'备选表'}});
  expect(screen.getByText('备用编码',{selector:'td'})).toBeTruthy();
  fireEvent.change(screen.getByLabelText('工作表'),{target:{value:'价格'}});
  const product = screen.getByLabelText('商品编码辅助列（可选）') as HTMLInputElement;
  fireEvent.change(screen.getByLabelText('编码类型'),{target:{value:'PLU'}});
  expect(product.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('编码类型'),{target:{value:'SKU'}});
  fireEvent.change(product,{target:{value:'3'}});
  fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'1'}});
  fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:'2'}});
  fireEvent.submit(screen.getByRole('button',{name:'发起价格核验'}).closest('form')!);
  await screen.findByText('任务 sample-task · 等待员工端');
  expect((await screen.findByRole('link', {name:'打开员工端采集价格'})).getAttribute('href')).toBe(
    'ops-bape-employee://review?brand_id=test-bape&application_id=p4-bape-price-verification&task_id=sample-task',
  );
  const submit=fetcher.mock.calls.find(call=>call[0]==='/api/p4/v1/bape/price-verifications');
  const options=(submit as unknown as [string,RequestInit])[1];
  expect(options.method).toBe('POST');
  expect(new Headers(options.headers).get('Idempotency-Key')).toBeTruthy();
  expect((options.body as FormData).get('brand_id')).toBe('test-bape');
  expect((options.body as FormData).get('application_id')).toBe(app);
  expect(JSON.parse(String((options.body as FormData).get('mapping')))).toMatchObject({sheet:'价格',code_column:1,price_column:2,grain:'SKU',product_column:3});
});

test('view-only HCO ignores BAPE data in a task readback', async()=>{
  vi.stubGlobal('fetch',vi.fn(async (url:string)=>Response.json(
    url.includes('task-hco')
      ? {task_id:'task-hco',brand_id:'test-bape',application_id:app,state:'COMPLETED'}
      : {items:[]},
  )));
  render(<PilotReview brandId="test-hco" applicationId="p4-anf-hco-review" employeeId="employee" canCreate={false}/>);
  expect(screen.queryByText('发起活动复查')).toBeNull();
  expect(screen.getByText(/你可以查看已有任务和结果/)).toBeTruthy();
  expect(vi.mocked(fetch).mock.calls.some(([url])=>String(url).includes('/pilot-shops'))).toBe(false);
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
  if(active) await screen.findByRole('link',{name:'打开员工端执行任务'});
  else expect(screen.queryByRole('link',{name:'打开员工端执行任务'})).toBeNull();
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
  expect(screen.queryByRole('link',{name:'打开员工端执行任务'})).toBeNull();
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
  expect(screen.queryByRole('link',{name:'打开员工端执行任务'})).toBeNull();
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
  expect(screen.queryByRole('link',{name:'打开员工端执行任务'})).toBeNull();
});
