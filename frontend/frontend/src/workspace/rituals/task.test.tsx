import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {pilotLaunchUrl,pilotScope,pilotTaskPath} from '../pilotHandoff';
import RitualsWorkspace from '../RitualsWorkspace';
import {checkDetail,phase,ritualsApp,type Task} from './task';
import Results,{priceTable} from './Results';

vi.mock('../../api/http.js',async original=>({...await original<typeof import('../../api/http.js')>(),csrfValue:()=> 'fixture'}));
afterEach(()=>{cleanup();sessionStorage.clear();vi.unstubAllGlobals();});
const brandId='6fda585d42e1e842fcdc26a34888c3be',employee='fixture',id='a'.repeat(32),scope={employee,brandId};
const prepared:Task={task_id:id,brand_id:brandId,employee_id:employee,tool:'rituals',operation:'price',application_id:ritualsApp,
  state:'PREPARED',shop_id:'sit-rituals-review',standard_sha256:'b'.repeat(64),pdf_confirmation_sha256:'c'.repeat(64),
  file_archive:{inputs:{state:'VERIFIED'}},collection_issued_at:10};
const queued={...prepared,execution_id:'first',state:'QUEUED',execution_state:'QUEUED'};
const actions=['view','execute','file.upload','file.download'];

it('员工端只接受对应品牌及有效任务，返回后继续原任务',async()=>{
  const link=pilotScope(brandId,ritualsApp,id)!;
  expect(pilotScope('other',ritualsApp,id)).toBeNull();
  expect(pilotScope(brandId,ritualsApp,'invalid')).toBeNull();
  expect(pilotTaskPath(link)).toBe('/workspace/create?brand_id='+brandId+'&module=P4&application_id='+ritualsApp+'&task_id='+id);
  const fetcher=vi.fn(async(path:string)=>Response.json(path.includes('my-review-starts/')?
    {task_id:id,execution_id:'first',start_status:'AUTHORIZED'}:path.includes('my-review-resources')?{portable_review_available:true}:queued));
  vi.stubGlobal('fetch',fetcher);
  render(<RitualsWorkspace {...scope} openTask={id} expectedExecution="first" actions={actions} onDenied={()=>{}}/>);
  const launch=await screen.findByRole('link',{name:'打开员工端继续核价'});
  expect(launch.getAttribute('href')).toBe(pilotLaunchUrl(link));
  expect(fetcher.mock.calls.every(([p])=>!p.includes('/dispatch'))).toBe(true);
});
it('员工端未授权不显示开始按钮，回执丢失时只查询原任务',async()=>{
  let enabled=false,sent=0;
  const fetcher=vi.fn(async(path:string)=>{
    if(path.includes('/me/device-bindings?'))return Response.json({items:[]});
    if(path.includes('my-review-resources'))return Response.json({portable_review_available:enabled});
    if(path.includes('my-review-starts/'))return Response.json({task_id:id,execution_id:'first',start_status:'MANUAL'});
    if(path.includes('pilot-shops?'))return Response.json({items:[{shop_id:prepared.shop_id,label:'测试店'}]});
    if(path.includes('/tasks?'))return Response.json({items:[prepared]});
    if(path.endsWith('/dispatch')){sent++;throw new TypeError('lost response');}
    return Response.json(sent?queued:prepared);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<RitualsWorkspace {...scope} actions={actions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByText(/查看任务/));
  const retry=await screen.findByRole('button',{name:'重新核对'});
  expect(screen.queryByText('开始双渠道核价')).toBeNull();
  enabled=true;fireEvent.click(retry);
  fireEvent.click(await screen.findByText('开始双渠道核价'));
  await screen.findByRole('link',{name:'打开员工端继续核价'});
  await waitFor(()=>expect(sent).toBe(1));
  expect(sessionStorage.length).toBe(0);
});
function browserFixture(mode:'normal'|'lost'|'interrupted'|'changed'|'revoked'|'foreign'='normal'){
  const device={employee_id:employee,binding_id:'1'.repeat(32),resource_id:'2'.repeat(32),resource_generation:3,
    client:'chrome',device_name:'本人测试浏览器',ready_brand_ids:[brandId],redeemed:true,revoked:false,
    expires_at:new Date(Date.now()+3600000).toISOString()};
  const receipt={task_id:id,execution_id:queued.execution_id,brand_id:brandId,application_id:ritualsApp,
    binding_id:device.binding_id,resource_generation:device.resource_generation,chrome_rituals_price:true};
  const trace={devices:[] as string[],dispatches:0,reads:0,approvals:[] as unknown[],lookups:[] as string[],unhandled:[] as string[]};
  const starts='/api/core/v1/automation/my-review-starts',detail='/api/p4/v1/tasks/'+id;
  const lookup=starts+'/first?binding_id='+device.binding_id+'&resource_generation=3';
  vi.stubGlobal('fetch',async(path:string,init:RequestInit={})=>{
    if(path.includes('/pilot-shops?'))return Response.json({items:[{shop_id:prepared.shop_id,label:'测试店'}]});
    if(path.startsWith('/api/p4/v1/tasks?'))return Response.json({items:[prepared]});
    if(path===detail){
      if(trace.dispatches)trace.reads++;
      return Response.json(trace.dispatches?queued:prepared);
    }
    if(path.includes('/me/device-bindings?')){
      trace.devices.push(path);
      if(trace.devices.length>1&&mode==='changed')return Response.json({items:[{...device,resource_generation:4}]});
      if(trace.devices.length>1&&mode==='revoked')return Response.json({error:{code:'PERMISSION_DENIED'}},{status:403});
      return Response.json({items:[device]});
    }
    if(path.includes('/my-review-resources?'))return Response.json({portable_review_available:true});
    if(path===detail+'/dispatch'&&init.method==='POST'){
      trace.dispatches++;
      if(mode==='lost')throw new TypeError('lost dispatch response');
      if(mode==='interrupted')return new Promise<Response>((_,reject)=>
        init.signal?.addEventListener('abort',()=>reject(new DOMException('closed','AbortError')),{once:true}));
      return Response.json(queued);
    }
    if(path===lookup&&init.method==='GET'){
      trace.lookups.push(path);
      if(mode==='foreign')return Response.json({...receipt,binding_id:'5'.repeat(32)});
      return trace.approvals.length?Response.json(receipt):Response.json({error:{code:'RESOURCE_NOT_FOUND'}},{status:404});
    }
    if(path===starts+'/first'&&init.method==='GET')return Response.json({...receipt,start_status:'MANUAL'});
    if(path===starts&&init.method==='POST'){
      trace.approvals.push(JSON.parse(String(init.body)));
      if(mode==='lost')throw new TypeError('lost approval response');
      return Response.json(receipt,{status:201});
    }
    trace.unhandled.push(path);
    return Response.json({error:{code:'FORBIDDEN'}},{status:403});
  });
  return {trace,receipt,lookup};
}

async function startBrowserReview(){
  const view=render(<RitualsWorkspace {...scope} actions={actions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByText(/查看任务/));
  const start=await screen.findByRole('button',{name:'开始双渠道核价'});
  expect(screen.getByText(/采集浏览器 · 本人测试浏览器/)).toBeTruthy();
  fireEvent.click(start);
  fireEvent.click(start);
  return view;
}

it.each(['normal','lost'] as const)('插件只交接给本人登记浏览器，连点或丢失派发及接单回执均不重发（%s）',async mode=>{
  const {trace,receipt,lookup}=browserFixture(mode);
  await startBrowserReview();
  await waitFor(()=>expect(trace.approvals).toEqual([receipt]));
  await screen.findByText('等待浏览器接单');
  expect(trace.dispatches).toBe(1);
  expect(trace.reads).toBeGreaterThan(0);
  expect(trace.lookups).toEqual(mode==='lost'?[lookup,lookup]:[lookup]);
  expect(trace.devices.every(path=>path.endsWith('?brand_id='+brandId+'&application_id='+ritualsApp+'&client=chrome'))).toBe(true);
  expect(trace.unhandled).toEqual([]);
  expect(screen.queryByRole('link',{name:'打开员工端继续核价'})).toBeNull();
});

it('派发后关闭工作台，再打开原单时先核实原浏览器，已接单不重复授权',async()=>{
  const {trace,receipt,lookup}=browserFixture('interrupted');
  const first=await startBrowserReview();
  await waitFor(()=>expect(trace.dispatches).toBe(1));
  first.unmount();
  const reopen=()=>render(<RitualsWorkspace {...scope} openTask={id} expectedExecution="first" actions={actions} onDenied={()=>{}}/>);
  const second=reopen();
  await screen.findByText('等待浏览器接单');
  expect(trace.approvals).toEqual([receipt]);
  second.unmount();
  reopen();
  await screen.findByText('等待浏览器接单');
  expect(trace.reads).toBe(2);
  expect(trace.lookups).toEqual([lookup,lookup]);
  expect(trace.approvals).toEqual([receipt]);
  expect(trace.dispatches).toBe(1);
  expect(trace.unhandled).toEqual([]);
  expect(screen.queryByRole('link')).toBeNull();
});

it.each(['changed','revoked'] as const)('开始前浏览器换代或授权撤销时不派发，不回退到员工端（%s）',async mode=>{
  const {trace}=browserFixture(mode);
  await startBrowserReview();
  await screen.findByText(mode==='changed'?/浏览器或标准发生变化/:/当前登录或访问权限已变化/);
  expect(trace.devices.length).toBeGreaterThanOrEqual(2);
  expect(trace.dispatches).toBe(0);
  expect(trace.approvals).toEqual([]);
  expect(trace.unhandled).toEqual([]);
  expect(screen.queryByRole('link')).toBeNull();
});

it('原任务已有其他浏览器回执时拒绝交接，不能覆盖已有接单记录',async()=>{
  const {trace,lookup}=browserFixture('foreign');
  await startBrowserReview();
  await screen.findByText(/浏览器或标准发生变化/);
  expect(trace.dispatches).toBe(1);
  expect(trace.lookups).toEqual([lookup]);
  expect(trace.approvals).toEqual([]);
  expect(trace.unhandled).toEqual([]);
  expect(screen.queryByRole('link')).toBeNull();
});

it('两渠道均同价但规格名称缺失时单列提醒，按款去重，不将标准当作实测',()=>{
  const item={product_id:'1',sku_id:'2',price_minor:123,difference_minor:0,status:'PASS' as const};
  const channel={status:'PASS' as const,reasons:[],matches:[item]};
  const task:Task={...queued,parameters:{rows:[{code:'001',specification:'100 ml',price_minor:123,channels:['mini_program','wechat_shop']}]},
    result:{status:'PASS',rows:[{code:'001',name:'样例',price_minor:123,status:'PASS',channels:{mini_program:channel,wechat_shop:channel}}]}};
  render(<Results task={task} download={false} onDenied={()=>{}}/>);
  expect(screen.getByText('核价结果 · 售价一致')).toBeTruthy();
  expect(screen.getByText(/1 款商品的渠道规格待核对/)).toBeTruthy();
  expect(screen.getAllByText('渠道规格 待核对')).toHaveLength(2);
  expect(screen.getByText(/标准规格 100 ml/)).toBeTruthy();
});

it('拒绝越权、换店、换执行记录和未闭环的结论，导出保留款号与分差',()=>{
  for(const change of [{shop_id:'other'},{employee_id:'other'},{tool:'other'},{execution_id:'other'}])
    expect(()=>checkDetail({...queued,...change},scope,{id,execution:'first'})).toThrow();
  const report:Task={...queued,state:'COMPLETED',execution_state:'EXECUTION_COMPLETED',
    parameters:{rows:[{code:'001',specification:'10ml',price_minor:123,channels:['wechat_shop']}]},
    file_archive:{state:'VERIFIED',inputs:{state:'VERIFIED'},output:{state:'VERIFIED'}},
    result:{status:'FAIL',rows:[{code:'001',name:' =SUM(A1)',price_minor:123,status:'FAIL',
      channels:{wechat_shop:{status:'FAIL',reasons:[],matches:[{product_id:'1',sku_id:'2',status:'FAIL',price_minor:122,difference_minor:-1}]}}}]}};
  checkDetail(report,scope,{id});
  const unknown={...report,state:'UNKNOWN'};
  expect(phase(unknown)).toBe('UNKNOWN');
  expect(()=>checkDetail(unknown,scope,{id})).toThrow();
  expect(()=>checkDetail({...report,execution_state:'QUEUED'},scope,{id})).toThrow();
  const specs=new Map([['001','10ml']]);
  const csv=priceTable(report.result!.rows,specs);
  expect(csv).toContain('"10ml","待核对"');
  report.result!.rows[0].channels.wechat_shop!.matches[0].specification='20ml';
  expect(priceTable(report.result!.rows,specs)).toContain('"10ml","20ml"');
  expect(csv).toContain("'001");expect(csv).toContain("' =SUM(A1)");expect(csv).toContain('"1.22","-0.01"');
});
