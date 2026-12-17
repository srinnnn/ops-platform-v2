import { cleanup,fireEvent,render,screen,waitFor } from '@testing-library/react';
import { afterEach,expect,it,vi } from 'vitest';
import DailyReportWorkspace from './DailyReportWorkspace';
import PreviewWorkspace from './PreviewWorkspace';
import RitualsWorkspace, { ritualsApp } from './RitualsWorkspace';
import { reportSubmission } from './dailyReport';

const anf='e4df136a99874a164cf5910e8f8921c9', bape='b3fcfcc319ba669fae2a92780cc62601';
const report={task_id:'task-1',brand:'ANF',report_date:'2025-10-15',state:'PARTIAL',archive_status:'ARCHIVED',
  prior_error:'同期流量缺失',report_text:'本期日报原稿'};
vi.mock('../api/http.js',async (original)=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'fixture-csrf'}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('Rituals 接受服务端递减游标，拒绝循环并能回到最新任务',async()=>{
  const pages:number[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>{
    if(!path.includes('/tasks?')) return Response.json({items:[]});
    const offset=Number(new URL(path,location.href).searchParams.get('cursor'));
    pages.push(offset);
    return Response.json({items:[],next_cursor:new Map([[0,151],[151,101],[101,51],[51,151]]).get(offset)});
  }));
  render(<RitualsWorkspace brandId="6fda585d42e1e842fcdc26a34888c3be" employee="employee" actions={['view']} onDenied={()=>{}}/>);
  for(let index=0;index<3;index++)fireEvent.click(await screen.findByRole('button',{name:'查看更早记录'}));
  await screen.findByText(/暂时无法核对更早的记录/);
  expect(pages).toEqual([0,151,101,51]);
  expect(screen.queryByRole('button',{name:'查看更早记录'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'回到最新任务'}));
  await screen.findByRole('button',{name:'查看更早记录'});
  expect(pages.at(-1)).toBe(0);
});
it.each([true,false])('recovers only the selected Rituals task and standard after an interrupted archive (matching=%s)',async(matching)=>{
  const id='a'.repeat(32), digest='b'.repeat(64);
  const row={task_id:id,tool:'rituals',operation:'price',brand_id:'6fda585d42e1e842fcdc26a34888c3be',application_id:ritualsApp,employee_id:'employee',shop_id:'sit-rituals-review',
    state:'AWAITING_ORIGINAL',standard_sha256:digest,file_archive:{inputs:{state:'VERIFIED'}},parameters:{rows:[{code:'123456'}]}};
  const fetcher=vi.fn(async(path:string)=>{
    if(path.includes('my-review-resources?'))return Response.json({portable_review_available:true});
    if(path.includes('pilot-shops?'))return Response.json({items:[{shop_id:'sit-rituals-review',label:'合成店铺'}]});
    if(path.includes('tasks?'))return Response.json({items:[row]});
    if(path.endsWith('/resume'))return Response.json({task_id:id,standard_sha256:matching?digest:'c'.repeat(64),codes:['123456']});
    if(path.endsWith('/'+id))return Response.json(matching&&fetcher.mock.calls.some(([p])=>p.endsWith('/resume'))?
      {...row,state:'PREPARED',collection_issued_at:1,pdf_confirmation_sha256:digest}:row);
    throw new Error('意外发起新任务');
  });
  vi.stubGlobal('fetch',fetcher);
  render(<RitualsWorkspace brandId="6fda585d42e1e842fcdc26a34888c3be" employee="employee" actions={['view','execute','file.upload']} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  const resume=await screen.findByRole('button',{name:/恢复原任务/});
  expect(screen.queryByRole('button',{name:'下载采集任务单'})).toBeNull();
  fireEvent.click(resume);
  expect(fetcher).toHaveBeenCalledWith('/api/p4/v1/rituals/tasks/'+id+'/resume',expect.objectContaining({method:'POST'}));
  if(matching) expect(await screen.findByRole('button',{name:'开始双渠道核价'})).toBeTruthy();
  else {
    expect((await screen.findByRole('alert')).textContent).toContain('与原任务不符');
    expect(screen.queryByRole('button',{name:'下载采集任务单'})).toBeNull();
  }
});
it('reopens only the confirmed PDF pages on the selected Rituals task as a reader',async()=>{
  const task='a'.repeat(32), pin='c'.repeat(64);
  const row={task_id:task,tool:'rituals',operation:'price',brand_id:'6fda585d42e1e842fcdc26a34888c3be',application_id:ritualsApp,employee_id:'employee',shop_id:'sit-rituals-review',
    standard_sha256:'d'.repeat(64),file_archive:{inputs:{state:'VERIFIED'}},
    parameters:{pdf_confirmation:{manifest:{selected_pages:{[pin]:[2,4]}}}}};
  const pagePath='/api/p4/v1/rituals/tasks/'+task+'/pdf-sources/'+pin+'/pages/';
  const fetcher=vi.fn(async(path:string)=>{
    if(path.includes('pilot-shops?'))return Response.json({items:[]});
    if(path.includes('tasks?'))return Response.json({items:[row]});
    if(path.endsWith('/'+task))return Response.json(row);
    if(path===pagePath+'2')return Response.json({page:2,document_sha256:pin,base64:'iVBORw0KGgo='});
    if(path===pagePath+'4')return Response.json({page:4,document_sha256:'e'.repeat(64),base64:'iVBORw0KGgo='});
    throw new Error('请求了其他原件');
  });
  vi.stubGlobal('fetch',fetcher);
  render(<RitualsWorkspace brandId="6fda585d42e1e842fcdc26a34888c3be" employee="employee" actions={['view']} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  fireEvent.click(await screen.findByRole('button',{name:'查看原文 1 第 2 页'}));
  expect(await screen.findByRole('img',{name:'核价原文第 2 页'})).toBeTruthy();
  expect(fetcher).toHaveBeenCalledWith(pagePath+'2',expect.objectContaining({method:'GET',cache:'no-store',credentials:'same-origin'}));
  expect(screen.queryByRole('button',{name:'查看原文 1 第 1 页'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'查看原文 1 第 4 页'}));
  expect((await screen.findByRole('alert')).textContent).toContain('与所选文件不符');
  expect(screen.queryByRole('img',{name:/核价原文/})).toBeNull();
});
it('shows the server report for the authorized store without giving a reader a submission or download action',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[report]})));
  render(<DailyReportWorkspace brandId={anf} actions={['view']} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/2025-10-15 日报/}));
  expect(screen.getByText('同期流量缺失')).toBeTruthy();
  expect(screen.getByText('本期日报原稿')).toBeTruthy();
  expect(screen.queryByRole('button',{name:'生成日报'})).toBeNull();
  expect(screen.queryByRole('button',{name:'下载日报文本'})).toBeNull();
});
it('rejects a report from another store before displaying its contents',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[{...report,brand:'HCO'}]})));
  render(<DailyReportWorkspace brandId={anf} actions={['view']} onDenied={()=>{}}/>);
  expect((await screen.findByRole('alert')).textContent).toContain('当前店铺');
  expect(screen.queryByText('本期日报原稿')).toBeNull();
});
it('sends original workbooks and a scoped manifest without calculating results on the device',()=>{
  const original = new FormData();
  for(const name of ['traffic','orders','refunds']) original.set('current-'+name,new File(['fixture'],name+'.xlsx'));
  for(const [k,v] of Object.entries({report_date:'2025-10-15','current-sheet':'流量','current-cutoff':'2025-10-16T09:30',confirmed:'on'})) original.set(k,v);
  const NativeForm = FormData;
  vi.stubGlobal('FormData',class extends NativeForm {constructor(form?:HTMLFormElement){super();if(form)original.forEach((v,k)=>this.append(k,v));}});
  const actual=reportSubmission(document.createElement('form'),'ANF微信小程序旗舰店');
  const manifest=JSON.parse(String(actual.get('manifest')));
  expect(manifest).toMatchObject({confirmed_store:'ANF微信小程序旗舰店',current:{orders:'current-orders-1',refunds:['current-refunds-1'],refund_exported_at:'2025-10-16T09:30+08:00'}});
  expect(manifest.prior).toBeUndefined();
  expect((actual.get('current-orders-1') as File).name).toBe('orders.xlsx');
});
it.each([true,false])('renders a server preview only after verifying its returned scope (matching=%s)',async(matching)=>{
  const request=vi.fn(async()=>Response.json({brand_id:matching?bape:anf,application_id:'p3-bape-price-adjustment',
    source:'SUPPLIED_SNAPSHOT',writes_performed:0,status:'PREVIEW_READY',issues:[],rows:[{source_row:2,sku_code:'TEST-RED',current_price:'10.01',target_price:'10.00'}]}));
  vi.stubGlobal('fetch',request);
  render(<PreviewWorkspace brandId={bape} applicationId="p3-bape-price-adjustment" onDenied={()=>{}}/>);
  const file=new File(['{"targets":[]}'],'price.json',{type:'application/json'});
  fireEvent.change(screen.getByLabelText(/资料文件/),{target:{files:[file]}});
  fireEvent.submit(screen.getByRole('button',{name:'生成预览'}).closest('form')!);
  await waitFor(()=>expect(request).toHaveBeenCalledWith('/api/p3/v1/brands/'+bape+'/bape-price-previews',expect.objectContaining({body:file,method:'POST',credentials:'same-origin'})));
  if(matching) expect(await screen.findByText('TEST-RED')).toBeTruthy();
  else {expect(await screen.findByRole('alert')).toBeTruthy();expect(screen.queryByText('TEST-RED')).toBeNull();}
});
