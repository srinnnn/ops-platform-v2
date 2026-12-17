import {webcrypto} from 'node:crypto';
function workbook(content:string,name:string){
  vi.stubGlobal('crypto',webcrypto);
  return Object.assign(new File([content],name),{arrayBuffer:async()=>new TextEncoder().encode(content).buffer});
}
import {createHash} from 'node:crypto';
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

test.each([
  ['p4-aape-price-verification','AAPE 价格核验','预览表头'],
  ['p4-nespresso-price-review','雀巢报名价格复查','预览报名价表'],
])('%s 店铺和任务记录未接通时保留原入口，不误报无记录或已提交',async(applicationId,service,preview)=>{
  const fetcher=vi.fn(async(url:string,options:RequestInit)=>new Response(null,{status:url.includes('/pilot-shops?')?503:405}));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="current" applicationId={applicationId} employeeId="employee" canCreate/>);
  const message='当前环境暂未接通「'+service+'」服务，请联系管理员核对。';
  await screen.findByText('店铺未能读取。'+message);
  expect((screen.getByRole('button',{name:preview}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'任务记录'}));
  await screen.findByText('任务记录未能读取。'+message);
  expect(screen.queryByText(/暂无|已提交|已完成|HTTP_/)).toBeNull();
  expect(fetcher.mock.calls.map(([,options])=>options.method)).toEqual(['GET','GET']);
});

test('雀巢明确的授权错误和服务内部失败不误报为未接通',async()=>{
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>url.includes('/pilot-shops?')
    ?new Response(null,{status:403}):Response.json({detail:'CORE_REQUEST_REJECTED'},{status:503})));
  render(<PilotReview brandId="current" applicationId="p4-nespresso-price-review" employeeId="employee" canCreate/>);
  await screen.findByText('店铺未能读取。当前员工无权执行此操作。');
  fireEvent.click(screen.getByRole('button',{name:'任务记录'}));
  await screen.findByText('任务记录未能读取。暂时无法连接中台服务。');
  expect(screen.queryByText(/暂未接通/)).toBeNull();
});

test('AAPE 建单服务未接通时保留本次提交，不自动重发或派发',async()=>{
  const applicationId='p4-aape-price-verification';
  const fetcher=vi.fn(async(url:string,options:RequestInit)=>{
    if(url.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'测试店铺'}]});
    if(url.includes('/tasks?'))return Response.json({items:[]});
    if(url.endsWith('/inspection'))return Response.json({sha256:createHash('sha256').update('sample').digest('hex'),sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    return Response.json({code:'P4_ROUTING_NOT_CONFIGURED'},{status:503});
  });
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="current" applicationId={applicationId} employeeId="employee" canCreate/>);
  await screen.findByText('测试店铺');
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[workbook('sample','sample.xlsx')]}});
  fireEvent.click(screen.getByRole('button',{name:'预览表头'}));
  fireEvent.submit((await screen.findByRole('button',{name:'发起价格核验'})).closest('form')!);
  await screen.findByText(/暂未接通「AAPE 价格核验」服务.*提交结果待确认/);
  expect(screen.queryByText(/未创建任务|已提交|已完成|等待员工端/)).toBeNull();
  const writes=fetcher.mock.calls.filter(([,options])=>options.method==='POST');
  expect(writes.map(([url])=>url)).toEqual(['/api/p4/v1/aape/price-verifications/inspection','/api/p4/v1/aape/price-verifications']);
  const key=new Headers(writes[1][1].headers).get('Idempotency-Key');
  expect(key).toBeTruthy();
  expect(JSON.parse(sessionStorage.getItem('review-pilot:'+JSON.stringify(['employee','current',applicationId]))!)).toEqual({key});
});

test.each([[app,'/api/core/v1/bape'],['p4-anf-hco-review','/api/p4/v1']])('%s 文件授权与下载使用同任务 P4 路径，补交仍用原服务',async(applicationId,retryPrefix)=>{
  const row={task_id:'resume-task',brand_id:'current',application_id:applicationId,state:'COMPLETED',file_archive:{output:{state:'PENDING',files:[{file_id:'file-id',name:'结果.csv'}]}}};
  const filePath='/api/p4/v1/tasks/resume-task/files/file-id';
  const fetcher=vi.fn(async(url:string)=>{
    if(url===filePath+'/access-authorizations')return Response.json({file_id:'file-id',authorization_id:'test-grant'});
    if(url===filePath+'?authorization_id=test-grant')return new Response('sample',{headers:{'Content-Type':'text/csv'}});
    return Response.json(url.includes('/resume-task')?row:{items:[]});
  });
  vi.stubGlobal('fetch',fetcher);
  const createURL=vi.fn(()=> 'blob:archive');
  vi.stubGlobal('URL',class extends URL {static createObjectURL=createURL;static revokeObjectURL=vi.fn();});
  const downloaded=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
  render(<PilotReview brandId="current" applicationId={applicationId} employeeId="employee" canCreate openTask="resume-task"/>);
  fireEvent.click(await screen.findByRole('button',{name:'下载 结果.csv'}));
  await waitFor(()=>expect(downloaded).toHaveBeenCalledTimes(1));
  expect(downloaded.mock.contexts[0]).toMatchObject({download:'结果.csv',href:'blob:archive'});
  expect(createURL).toHaveBeenCalledWith(expect.objectContaining({size:6,type:'text/csv'}));
  expect(fetcher).toHaveBeenCalledWith(filePath+'?authorization_id=test-grant',expect.objectContaining({method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error'}));
  expect(fetcher).toHaveBeenCalledWith(filePath+'/access-authorizations',expect.objectContaining({method:'POST',headers:{'X-CSRF-Token':'synthetic-csrf'}}));
  fireEvent.click(screen.getByRole('button',{name:'补交未确认的文件'}));
  await waitFor(()=>expect(fetcher).toHaveBeenCalledWith(retryPrefix+'/tasks/resume-task/archive/retry',expect.objectContaining({method:'POST'})));
});

test('BAPE 回执文件不匹配即停止下载，补交未确认不自动切换服务',async()=>{
  const row={task_id:'original',brand_id:'current',application_id:app,state:'ARCHIVE_PENDING',file_archive:{output:{state:'PENDING',files:[{file_id:'file-id',name:'本次结果.csv'}]}}};
  const fetcher=vi.fn(async(url:string)=>{
    if(url.endsWith('/access-authorizations'))return Response.json({file_id:'other-file',authorization_id:'other-ticket'});
    if(url.endsWith('/archive/retry'))return new Response(null,{status:404});
    return Response.json(row);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="current" applicationId={app} employeeId="employee" canCreate openTask="original"/>);
  fireEvent.click(await screen.findByRole('button',{name:'下载 本次结果.csv'}));
  await screen.findByText('文件授权回执无效。');
  fireEvent.click(screen.getByRole('button',{name:'补交未确认的文件'}));
  await screen.findByText(/文件补交结果待确认/);
  expect(fetcher.mock.calls.map(([url])=>url)).toEqual([
    '/api/p4/v1/bape/price-verifications/original',
    '/api/p4/v1/tasks/original/files/file-id/access-authorizations',
    '/api/core/v1/bape/tasks/original/archive/retry',
  ]);
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();sessionStorage.clear();});

test('BAPE selects a shop, confirms mapping and posts a scoped P4 task',async()=>{
  const row={task_id:'sample-task',brand_id:'test-bape',application_id:app,shop_id:'shop',state:'QUEUED'};
  const fetcher=vi.fn(async (url:string)=>{
    if(url===readiness+'?brand_id=test-bape&application_id='+app)return Response.json({resources:[],portable_review_available:true});
    if(url.startsWith('/api/p4/v1/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'试点店铺'}]});
    if(url.startsWith('/api/p4/v1/tasks?'))return Response.json({items:[]});
    if(url.endsWith('/inspection'))return Response.json({sha256:createHash('sha256').update('sample').digest('hex'),sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格','商品']}]},{name:'备选表',rows:[{number:1,values:['备用编码']}]}]});
    return Response.json(row);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate/>);
  await screen.findByText('试点店铺');
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[workbook('sample','sample.xlsx')]}});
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
  const original=await screen.findByText('原环境 · 手动采集价格');
  expect(original.closest('details')?.open).toBe(false);
  fireEvent.click(original);
  expect((await screen.findByRole('link', {name:'打开员工端采集价格'})).getAttribute('href')).toBe(
    'ops-p4-review://start?brand_id=test-bape&application_id=p4-bape-price-verification&task_id=sample-task',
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
  expect(screen.queryByRole('link',{name:'下载 Chrome 插件'})).toBeNull();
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


test('固定详情不读其他任务或新建店铺，原执行可补归档而不重新执行',async()=>{
  const row={task_id:'detail-task',brand_id:'test-bape',application_id:app,employee_id:'employee',execution_id:'same-execution',state:'UNKNOWN',result:{matched_skus:7,different_skus:1,issues:0},file_archive:{output:{state:'PENDING',files:[{file_id:'current-file',name:'原任务结果.xlsx'}]}}};
  const fetcher=vi.fn(async(url:string,options?:RequestInit)=>{
    if(url.endsWith('/access-authorizations'))return Response.json({authorization_id:'scoped-ticket'});
    if(url.endsWith('/current-file?authorization_id=scoped-ticket'))return new Response(null,{status:404});
    return Response.json(url.includes('/tasks?')?{items:[{...row,task_id:'other-task',execution_id:'other-execution'}]}:row);
  });
  sessionStorage.setItem('review-pilot:'+JSON.stringify(['employee','test-bape',app]),JSON.stringify({key:'old-intent',task:'other-task'}));
  vi.stubGlobal('fetch',fetcher);
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate={false} canExecute openTask="detail-task" expectedExecution="same-execution"/>);
  await screen.findByText('任务 detail-task · 待核对执行结果');
  fireEvent.click(await screen.findByRole('button',{name:'补交未确认的文件'}));
  await waitFor(()=>expect(fetcher.mock.calls.some(([url])=>url==='/api/core/v1/bape/tasks/detail-task/archive/retry')).toBe(true));
  expect(fetcher.mock.calls.some(([url])=>url.includes('/tasks?')||url.includes('/pilot-shops?')||url.endsWith('/other-task'))).toBe(false);
  expect(screen.queryByLabelText('查询已有任务')).toBeNull();
  expect(screen.queryByRole('group',{name:'任务视图'})).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('价格一致')).toBeTruthy();expect(screen.getByText('7')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'下载 原任务结果.xlsx'}));
  await screen.findByText('暂时无法下载文件，请在原任务中核对归档状态。');
  await waitFor(()=>expect(fetcher.mock.calls.some(([url])=>url==='/api/p4/v1/tasks/detail-task/files/current-file?authorization_id=scoped-ticket')).toBe(true));
  expect(fetcher.mock.calls.filter(([,options])=>options?.method==='POST').map(([url])=>url)).toEqual(['/api/core/v1/bape/tasks/detail-task/archive/retry','/api/p4/v1/tasks/detail-task/files/current-file/access-authorizations']);
});

test('有固定执行参照时最近任务仍按各自执行读取，不套用详情执行编号',async()=>{
  const row={task_id:'different-task',brand_id:'test-bape',application_id:app,employee_id:'employee',execution_id:'different-execution',state:'COMPLETED'};
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[row]})));
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate={false} expectedExecution="detail-execution"/>);
  expect(await screen.findByRole('button',{name:'different-task · 已完成'})).toBeTruthy();
  expect(screen.queryByText(/任务记录未能读取/)).toBeNull();
});


test.each(['task','execution','owner','brand'] as const)('固定BAPE详情拒绝补档回执串%s',async wrong=>{
  const row={task_id:'fixed-task',brand_id:'test-bape',application_id:app,employee_id:'employee',execution_id:'same-execution',state:'UNKNOWN',file_archive:{output:{state:'PENDING',files:[]}}};
  const other={...row,...({task:{task_id:'other-task'},execution:{execution_id:'other'},owner:{employee_id:'other'},brand:{brand_id:'other'}}[wrong])};
  vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=>Response.json(options?.method==='POST'?other:row)));
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate={false} canExecute openTask="fixed-task" expectedExecution="same-execution"/>);
  fireEvent.click(await screen.findByRole('button',{name:'补交未确认的文件'}));
  expect((await screen.findByRole('status')).textContent).toContain('返回任务与当前品牌或应用不符');
  expect(screen.getByText('任务 fixed-task · 待核对执行结果')).toBeTruthy();
});

test('只读BAPE详情保留原结果和下载，不显示补交执行控件',async()=>{
  const row={task_id:'readonly-task',brand_id:'test-bape',application_id:app,employee_id:'employee',execution_id:'same-execution',state:'COMPLETED',result:{matched_skus:3},file_archive:{output:{state:'PENDING',files:[{file_id:'result-file',name:'结果.xlsx'}]}}};
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json(row)));
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate={false} canExecute={false} openTask="readonly-task" expectedExecution="same-execution"/>);
  await screen.findByText('任务 readonly-task · 已完成');
  expect(screen.getByText('3')).toBeTruthy();
  expect(screen.getByRole('button',{name:'下载 结果.xlsx'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'补交未确认的文件'})).toBeNull();
  expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
  expect(screen.queryByLabelText('查询已有任务')).toBeNull();
});


test('长表头请求只显示真实等待秒数，超过十秒不伪造完成或强制失败',async()=>{
  let finish!:(value:Response)=>void;
  const inspection=new Promise<Response>(resolve=>{finish=resolve;});
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    if(url.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'合成店铺'}]});
    if(url.endsWith('/inspection'))return inspection;
    return Response.json({items:[]});
  }));
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate/>);
  await screen.findByText('合成店铺');
  fireEvent.change(screen.getByLabelText('目标价表'),{target:{files:[workbook('synthetic','source.xlsx')]}});
  vi.useFakeTimers();
  fireEvent.click(screen.getByRole('button',{name:'预览表头'}));
  act(()=>vi.advanceTimersByTime(11000));
  expect(screen.getByRole('status').textContent).toContain('已等待 11 秒');
  expect(screen.getByRole('button',{name:'正在读取表头…'}).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByText('确认字段映射')).toBeNull();
  expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
  vi.useRealTimers();
  await act(async()=>finish(Response.json({sha256:createHash('sha256').update('synthetic').digest('hex'),sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]})));
  await screen.findByText('确认字段映射');
  expect(screen.queryByText(/已等待/)).toBeNull();
});


test('BAPE临时核权取消未知创建并保留映射文件，恢复沿原键且无自动重发',async()=>{
  const keys:string[]=[],signals:AbortSignal[]=[];
  vi.stubGlobal('fetch',vi.fn(async(url:string,options?:RequestInit)=>{
    if(url.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'合成店铺'}]});
    if(url.includes('/tasks?'))return Response.json({items:[]});
    if(url.endsWith('/inspection'))return Response.json({sha256:createHash('sha256').update('synthetic').digest('hex'),sheets:[{name:'价格',rows:[{number:1,values:['SKU','价格']}]}]});
    keys.push(new Headers(options?.headers).get('Idempotency-Key')!);signals.push(options!.signal!);
    if(keys.length===1)return new Promise<Response>((_resolve,reject)=>options!.signal!.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError'))));
    return Response.json({detail:'UNKNOWN'},{status:503});
  }));
  const ui=(suspended=false)=><PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate suspended={suspended}/>;
  const view=render(ui());await screen.findByText('合成店铺');
  const input=screen.getByLabelText('目标价表') as HTMLInputElement,file=workbook('synthetic','same.xlsx');fireEvent.change(input,{target:{files:[file]}});
  fireEvent.click(screen.getByRole('button',{name:'预览表头'}));await screen.findByText('确认字段映射');
  fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'1'}});fireEvent.change(screen.getByLabelText('目标价列序号'),{target:{value:'2'}});
  const form=screen.getByRole('button',{name:'发起价格核验'}).closest('form')!;
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(1));
  view.rerender(ui(true));expect(signals[0].aborted).toBe(true);
  fireEvent.submit(form);await Promise.resolve();expect(keys).toHaveLength(1);
  view.rerender(ui());expect(input.files?.[0]).toBe(file);expect((screen.getByLabelText('编码列序号') as HTMLInputElement).value).toBe('1');
  expect(keys).toHaveLength(1);fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(2));expect(keys[1]).toBe(keys[0]);
  expect(screen.queryByRole('link',{name:'打开员工端采集价格'})).toBeNull();
});

test.each(['同名换表','换店','摘要不符'])('旧预览不能用于建单 %s',async reason=>{
  let finish!:(value:Response)=>void;
  const pending=new Promise<Response>(resolve=>{finish=resolve;});
  const create=vi.fn();
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    if(url.includes('/pilot-shops?'))return Response.json({items:[{shop_id:'one',label:'第一店'},{shop_id:'two',label:'第二店'}]});
    if(url.endsWith('/inspection'))return pending;
    if(url.endsWith('/price-verifications'))create();
    return Response.json({items:[]});
  }));
  render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate/>);
  await screen.findByText('第一店');
  const shop=screen.getByLabelText('店铺'),input=screen.getByLabelText('目标价表');
  fireEvent.change(shop,{target:{value:'one'}});
  fireEvent.change(input,{target:{files:[workbook('A','same.xlsx')]}});
  fireEvent.click(screen.getByText('预览表头'));
  if(reason==='同名换表')fireEvent.change(input,{target:{files:[workbook('B','same.xlsx')]}});
  if(reason==='换店')fireEvent.change(shop,{target:{value:'two'}});
  finish(Response.json({sha256:createHash('sha256').update(reason==='摘要不符'?'B':'A').digest('hex'),sheets:[{name:'价格',rows:[]}]}));
  await screen.findByText('预览表头');
  if(reason==='摘要不符')expect(screen.getByText(/预览与所选文件不符/)).toBeTruthy();
  expect(screen.queryByText('确认字段映射')).toBeNull();
  await act(async()=>{fireEvent.submit(input.closest('form')!);});
  expect(create).not.toHaveBeenCalled();
});

test('BAPE定时任务自动刷新到完成后停止',async()=>{
  vi.useFakeTimers();
  const states=['SCHEDULED','QUEUED','RUNNING','COMPLETED'];
  let reads=0;
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>url.endsWith('/scheduled-task')
    ?Response.json({task_id:'scheduled-task',brand_id:'test-bape',application_id:app,shop_id:'shop',state:states[reads++]})
    :Response.json({items:[]})));
  await act(async()=>{render(<PilotReview brandId="test-bape" applicationId={app} employeeId="employee" canCreate openTask="scheduled-task"/>);});
  for(const status of ['已排期','等待员工端','正在执行','已完成']){
    expect(screen.getByText('任务 scheduled-task · '+status)).toBeTruthy();
    await act(async()=>{await vi.advanceTimersByTimeAsync(4000);});
  }
  expect(reads).toBe(4);
});
