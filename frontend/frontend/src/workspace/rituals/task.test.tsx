import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {pilotLaunchUrl,pilotScope,pilotTaskPath} from '../pilotHandoff';
import RitualsWorkspace from '../RitualsWorkspace';
import {checkDetail,phase,ritualsApp,type Task} from './task';
import {priceTable} from './Results';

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
  const fetcher=vi.fn(async(path:string)=>Response.json(path.includes('my-review-resources')?{portable_review_available:true}:queued));
  vi.stubGlobal('fetch',fetcher);
  render(<RitualsWorkspace {...scope} openTask={id} expectedExecution="first" actions={actions} onDenied={()=>{}}/>);
  const original=await screen.findByText('原环境 · 继续双渠道核价');
  expect(original.closest('details')?.open).toBe(false);
  fireEvent.click(original);
  const launch=await screen.findByRole('link',{name:'打开员工端继续核价'});
  expect(launch.getAttribute('href')).toBe(pilotLaunchUrl(link));
  expect(fetcher.mock.calls.every(([p])=>!p.includes('/dispatch'))).toBe(true);
});
it('员工端未授权不显示开始按钮，回执丢失时只查询原任务',async()=>{
  let enabled=false,sent=0;
  const fetcher=vi.fn(async(path:string)=>{
    if(path.includes('my-review-resources'))return Response.json({portable_review_available:enabled});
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
  const csv=priceTable(report.result!.rows);
  expect(csv).toContain("'001");expect(csv).toContain("' =SUM(A1)");expect(csv).toContain('"1.22","-0.01"');
});
