import {webcrypto,createHash} from 'node:crypto';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import RapidoPromotion from './RapidoPromotion';
import RapidoPromotionReview from './RapidoPromotionReview';
import {rapidoBrand,type PromotionBuffer} from './rapidoPromotionApi';

vi.mock('../api/http.js',()=>({csrfValue:()=> 'synthetic'}));
const input={name:'测试',kind:'AMOUNT_OFF',starts_at:'2027-01-01T00:00:00+08:00',ends_at:'2027-01-02T23:59:59+08:00',
  scope:'ALL',codes:[],tiers:[{threshold:'100.00',value:'10.00'}]};
const standard={...input,brand_id:rapidoBrand,shop_id:'sit-rapido-review',schema:'rapido-promotion-v1',state:'DRAFT',
  period:'DAILY',members:'ALL',enabled:true,time_limit:false,allow_coupon:true,allow_cash_coupon:false,
  allow_points:false,allow_red_packet:false,allow_balance:false,restore_market_price:false};
const standard_sha256=createHash('sha256').update(JSON.stringify(standard,
  [...Object.keys(standard),'threshold','value'].sort())).digest('hex');
const draft={brand_id:rapidoBrand,application_id:'p3-rapido-promotion',source:'SUPPLIED_SNAPSHOT',
  status:'PREVIEW_READY',writes_performed:0,issues:[],standard_sha256,preview_sha256:'c'.repeat(64),
  summary:{tier_count:1,code_count:0},standard};
const reply=(data:object)=>Response.json({simulation:true,...data});
const request=vi.fn<typeof fetch>();
let buffer:PromotionBuffer;
const form=()=>render(<MemoryRouter><RapidoPromotion revision={1} buffer={buffer} simulation/></MemoryRouter>);
const choose=async(name:string)=>fireEvent.click(await screen.findByRole('button',{name}));
const row={name:input.name,standard_sha256,activity_id:'a'.repeat(32),version:1,configuration:'VERIFIED',
  confirmed_at:'2026-12-21T10:30:00Z',confirmed_by:'user'};
beforeEach(()=>{
  vi.stubGlobal('crypto',webcrypto);vi.stubGlobal('fetch',request);
  buffer={current:{revision:1,name:input.name,start:input.starts_at.slice(0,19),end:input.ends_at.slice(0,19),
    tiers:'100 10',codes:'',kind:'AMOUNT_OFF',scope:'ALL'}};
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.resetAllMocks();});

it('新建发出后切换标签页，恢复时按原引用核实，不再发第二次确认',async()=>{
  request.mockResolvedValueOnce(reply({items:[]})).mockResolvedValueOnce(reply(draft))
    .mockImplementationOnce(()=>new Promise(()=>{}));
  const view=form();await choose('预览复查标准');await choose('确认第 1 版并模拟配置');
  const {activity_id}=JSON.parse(String(request.mock.calls[2][1]?.body));
  expect(buffer.current?.confirming).toEqual({activity_id,version:1,standard_sha256});
  view.unmount();
  const record={...row,activity_id};
  request.mockResolvedValueOnce(reply({items:[record]})).mockResolvedValueOnce(reply({...record,standard,reviews:[]}));
  form();await screen.findByText(/第 1 版已确认/);
  expect(buffer.current?.base).toEqual({activity_id,version:1});
  expect(request.mock.calls.filter(([path])=>String(path).endsWith('/confirm'))).toHaveLength(1);
});

it('回执不明先查询，查不到原记录时沿用原编号，用户重新确认才提交',async()=>{
  request.mockResolvedValueOnce(reply({items:[]})).mockResolvedValueOnce(reply(draft))
    .mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(reply({items:[]}))
    .mockResolvedValueOnce(reply(draft)).mockResolvedValueOnce(Response.json({error:{code:'UNCHANGED'}},{status:409}));
  form();await choose('预览复查标准');await choose('确认第 1 版并模拟配置');
  await screen.findByText(/尚未查到本次确认记录/);expect(request).toHaveBeenCalledTimes(4);
  await choose('预览复查标准');await choose('确认第 1 版并模拟配置');
  await screen.findByText(/与上一版相同/);
  expect(request.mock.calls[2][1]?.body).toBe(request.mock.calls[5][1]?.body);
});

it.each([401,403].flatMap(status=>Object.entries({'预览':2,'选择版本':3,'确认':3,'列表重读':4,'确认读回':5})
  .map(([step,calls])=>({status,step,calls}))))
  ('模拟配置 $step 遭拒 $status 后清空手工输入、预览和确认引用，仅手动重读',async({status,step,calls})=>{
    buffer.current!.base={activity_id:row.activity_id,version:1};
    const other={...row,name:'另一场',activity_id:'b'.repeat(32)};
    request.mockResolvedValueOnce(reply({items:[row,other]}));
    if(step!=='预览')request.mockResolvedValueOnce(reply(draft));
    if(step==='列表重读'||step==='确认读回')request.mockRejectedValueOnce(new TypeError());
    if(step==='确认读回')request.mockResolvedValueOnce(reply({items:[{...row,version:2}]}));
    request.mockResolvedValueOnce(Response.json({},{status}));
    form();await choose('预览复查标准');
    if(step!=='预览'){
      const confirm=await screen.findByText('确认第 2 版并模拟配置');
      if(step==='选择版本')fireEvent.change(screen.getByLabelText('配置对象'),{target:{value:other.activity_id+'/1'}});
      else fireEvent.click(confirm);
    }
    await screen.findByText(/当前账号无法继续|当前账号无法预览|登录已失效/);
    expect(buffer.current).toBeUndefined();
    expect(screen.queryByLabelText('配置对象')).toBeNull();
    expect(screen.queryByText(/复查标准草稿|并模拟配置|已确认$/)).toBeNull();
    expect(screen.queryByDisplayValue(input.name)).toBeNull();
    expect(request).toHaveBeenCalledTimes(calls);
    request.mockResolvedValueOnce(reply({items:[]}));
    await choose('重新读取版本');
    await screen.findByText('预览复查标准');
    expect(request).toHaveBeenCalledTimes(calls+1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(request.mock.calls[calls][0]).toMatch(/\/rapido-promotions$/);
    for(const field of ['name','start','end','tiers'])expect(document.querySelector<HTMLInputElement>('[name='+field+']')?.value).toBe('');
  });

it('版本内容与摘要不符时不能展示一致',async()=>{
  request.mockResolvedValueOnce(reply({items:[row]}))
    .mockResolvedValueOnce(reply({...row,standard:{...standard,allow_points:true},reviews:[]}));
  render(<MemoryRouter><RapidoPromotionReview/></MemoryRouter>);
  await screen.findByRole('alert');expect(screen.queryByText(/与确认标准一致/)).toBeNull();
  expect(screen.queryByRole('button',{name:'重新取数并复查'})).toBeNull();
});

it.each([401,403])('模拟复查被拒 %i 后清除版本、标准和历史结果，不重发取数',async status=>{
  const check={...row,checked_at:row.confirmed_at,outcome:'PASS',issues:[],differences:[],missing_codes:[],extra_codes:[]};
  request.mockResolvedValueOnce(reply({items:[row]})).mockResolvedValueOnce(reply({...row,standard,reviews:[check]}))
    .mockResolvedValueOnce(Response.json({},{status}));
  render(<MemoryRouter><RapidoPromotionReview/></MemoryRouter>);
  await screen.findByText(/与确认标准一致/);
  await choose('重新取数并复查');
  await screen.findByRole('alert');
  expect(screen.queryByLabelText('已确认的活动版本')).toBeNull();
  expect(screen.queryByText(/确认标准 ·|与确认标准一致|重新取数并复查/)).toBeNull();
  expect(request).toHaveBeenCalledTimes(3);
});

it('复查只发确认引用，缺少配置回执与复查结果分开显示',async()=>{
  const {activity_id,version}=row,ref={activity_id,version,standard_sha256};
  const detail={...row,standard,configuration:'UNKNOWN',reviews:[]};
  request.mockResolvedValueOnce(reply({items:[row]})).mockResolvedValueOnce(reply(detail))
    .mockResolvedValueOnce(reply({...detail,reviews:[{...ref,checked_at:row.confirmed_at,outcome:'PASS',
      issues:[],differences:[],missing_codes:[],extra_codes:[]}]}));
  render(<MemoryRouter><RapidoPromotionReview/></MemoryRouter>);await choose('重新取数并复查');
  await screen.findByText(/与确认标准一致/);
  expect(screen.getByText(/配置结果待确认/)).toBeTruthy();
  await waitFor(()=>expect(request.mock.calls[2][0]).toBe('/api/p4/v1/rapido/promotion-reviews'));
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual(ref);
});
