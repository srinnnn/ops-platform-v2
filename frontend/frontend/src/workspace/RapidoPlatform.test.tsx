// @vitest-environment-options {"url":"https://rscsiyu-sit.baozun.com/"}
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {csrfValue} from '../api/http.js';
import type {Application} from './catalog';
import {rapidoBrand} from './rapidoPromotionApi';
import {ApplicationWorkbench} from './TaskLaunch';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:vi.fn()}));
const request=vi.fn<typeof fetch>();
const p3:Application={module_id:'P3',application_id:'p3-rapido-promotion',active:true,actions:['view','execute'],
  name:'常规促销',revision:1,promotion_platform:true};
const p4:Application={...p3,module_id:'P4',application_id:'p4-rapido-review',actions:['view','execute']};
const first={rule_id:'31',name:'同名演练',kind:'QUANTITY_DISCOUNT',starts_at:'2040-03-01 00:00:00',
  ends_at:'2040-03-09 23:59:59',coverage:'RAPIDO_BEANPOLE'};
const second={...first,rule_id:'32',coverage:'UNCONFIRMED'};
const preview={...second,state:'PREVIEW',version:2,standard_sha256:'a'.repeat(64),confirmed_at:null,coverage:'RAPIDO',
  starts_at:'2040-03-01T00:00:00+08:00',ends_at:'2040-03-08T23:59:59+08:00',tiers:[{threshold:'2',value:'8.5'}],
  scope:'SELECTED',code_count:3,exclusion:'LIST',excluded_count:1};
const confirmed={...preview,confirmed_by:'user',state:'CONFIRMED',confirmed_at:'2040-02-24T10:00:00Z'};
const comparison={record:confirmed,differences:[{field:'结束时间',expected:'2040-03-08 23:59:59',actual:first.ends_at}],
  missing_codes:['0001'],extra_codes:['0010'],excluded_selected:['0010'],issues:['商家排除清单未单独核验。'],
  brand_check:'有商品超出应参加的品牌范围。',exclusion_check:'命中 1 个排除货号。'};
const evidence={rapido:1,beanpole:1,sport:1,unknown:0,verified:true};
const report={...second,mode:'PLATFORM',task_id:'1'.repeat(32),source:'MERCHANT_READ_ONLY',outcome:'UNKNOWN',coverage:'RAPIDO',
  captured_at:'2040-03-01T12:00:00.001Z',tiers:preview.tiers,scope:'SELECTED',selected_count:3,unique_codes:3,
  rapido_titles:3,beanpole_titles:0,comparison,brand_evidence:evidence,
  checks:[['活动启用','开启'],['生效周期','每天'],['每天限时','关闭'],['参与会员','全体会员'],['使用优惠券','开启'],
    ['使用积分','关闭'],['使用现金券','关闭'],['按商品原价计算','关闭'],['使用红包','关闭'],['使用余额','关闭'],
  ].map(([label,expected])=>({label,expected,actual:expected,matched:true}))};

const reply=(data:object,status=200)=>request.mockResolvedValueOnce(Response.json({mode:'PLATFORM',...data},{status}));
const rows=()=>reply({activities:[first,second]});
const renderApp=(app:Application,employee='user')=>render(
  <MemoryRouter initialEntries={['/workspace/workbench-'+app.module_id.toLowerCase()+'?brand_id='+rapidoBrand+'&rapido_activity=32']}>
    <ApplicationWorkbench employee={employee} brand={rapidoBrand} module={app.module_id} apps={[app]}/>
  </MemoryRouter>);
const button=(name:string|RegExp)=>screen.getByRole('button',{name});
function call(i:number){
  const [path,init]=request.mock.calls[i];
  const h=new Headers(init?.headers);
  expect(init?.method).toBe('POST');
  expect(h.get('X-Rapido-Employee')).toBe('user');
  expect(h.get('X-CSRF-Token')).toBe('synthetic');
  return [path,h.get('X-Rapido-Activity'),JSON.parse(String(init?.body))];
}
beforeEach(()=>{
  vi.stubGlobal('fetch',request);
  vi.mocked(csrfValue).mockReturnValue('synthetic');
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();vi.restoreAllMocks();});

it('仅在员工当前品牌应用已接入时显示，只读授权禁止修改和重新复查',async()=>{
  renderApp({...p4,promotion_platform:undefined});
  renderApp({...p4,actions:[]});
  renderApp(p4,'');
  expect(request).not.toHaveBeenCalled();
  rows(); reply({record:confirmed});
  renderApp({...p3,actions:['view']});
  await screen.findByText(/当前仅可查看已确认/);
  expect(screen.queryByText('手工填写复查标准')).toBeNull();
  expect(screen.queryByText('更新活动列表')).toBeNull();
  expect(screen.queryByLabelText(/标准文件（.xlsx）/)).toBeNull();
  cleanup();
  rows();reply({reports:[report]});
  renderApp({...p4,actions:['view']});
  await screen.findByText(/发现差异/);
  expect(screen.queryByRole('button',{name:/取数并复查/})).toBeNull();
  expect(call(3)).toEqual(['/api/p4/v1/rapido/promotion-history','32',{}]);
});

it('同名活动按编号预览手工定稿，显式确认并查回原版本',async()=>{
  rows();reply({record:null});reply({record:preview});reply({record:confirmed});
  reply({records:[confirmed,{...confirmed,version:1,standard_sha256:'b'.repeat(64)}]});
  renderApp(p3);
  fireEvent.click(await screen.findByText('手工填写复查标准'));
  expect(call(0)).toEqual(['/api/p3/v1/rapido/standard/activities',null,{stored:true}]);
  expect(call(1)).toEqual(['/api/p3/v1/rapido/standard/current','32',{}]);
  const fill=(name:string|RegExp,value:string)=>{
    const el=screen.getByLabelText(name);
    (el.getAttribute('type')==='datetime-local'?fireEvent.input:fireEvent.change)(el,{target:{value}});
  };
  fill(/适用品牌/,'RAPIDO');fill(/开始时间/,'2040-03-01T00:00:00');fill(/结束时间/,'2040-03-08T23:59:59');
  fill(/门槛件数/,'2 8.5');fill(/参与商品/,'SELECTED');fill(/参加活动的货号/,'0001,A,B');
  fill(/排除范围/,'LIST');fill(/排除的货号/,'0010');
  fireEvent.click(button('预览复查标准'));
  const confirm=await screen.findByRole('button',{name:/确认第 2 版复查标准/});
  expect(request).toHaveBeenCalledTimes(3);
  expect(call(2)).toEqual(['/api/p3/v1/rapido/standard/manual','32',{
    standard:{name:second.name,kind:second.kind,starts_at:preview.starts_at,ends_at:preview.ends_at,
      scope:'SELECTED',tiers:preview.tiers,codes:['0001','A','B']},coverage:'RAPIDO',exclusion:'LIST',excluded_codes:['0010']}]);
  fireEvent.click(confirm);fireEvent.click(confirm);
  fireEvent.click(await screen.findByRole('button',{name:'查看历史版本'}));
  await screen.findByText(/已确认第 1 版/);
  expect(call(3)).toEqual(['/api/p3/v1/rapido/standard/confirm','32',{version:2,standard_sha256:confirmed.standard_sha256}]);
  expect(call(4)).toEqual(['/api/p3/v1/rapido/standard/history','32',{}]);
  expect(screen.getAllByRole('link',{name:/到复查/})).toHaveLength(1);
});

it('员工切换时拒收其他人的确认记录，隐藏操作',async()=>{
  rows();reply({record:{...confirmed,confirmed_by:'another'}});
  renderApp(p3);
  await screen.findByRole('alert');
  expect(screen.queryByText(/已确认第/)).toBeNull();
  expect(screen.queryByText('手工填写复查标准')).toBeNull();
});

it('复查只以原任务服务端回读为准，插件回执及旧报告不能替代结果',async()=>{
  const send=vi.spyOn(window,'postMessage');
  rows();reply({reports:[]});reply({task_id:report.task_id},202);reply(report);
  renderApp(p4);
  await screen.findByText(/本场还没有复查报告/);
  fireEvent.click(button('取数并复查'));
  await waitFor(()=>expect(send).toHaveBeenCalledWith({type:'ops-rapido-promotion',task_id:report.task_id,employee_id:'user'},location.origin));
  expect(screen.queryByText(/发现差异/)).toBeNull();
  await screen.findByText(/发现差异/,{},{timeout:3000});
  expect(call(2)).toEqual(['/api/p4/v1/rapido/promotion-observation','32',{}]);
  expect(call(3)).toEqual(['/api/p4/v1/rapido/promotion-reader/status',null,{task_id:report.task_id}]);
  reply({task_id:'2'.repeat(32)},202);reply(report);
  fireEvent.click(button('重新取数并复查'));
  await screen.findByText(/返回结果与本次任务不符/,{},{timeout:3000});
  expect(screen.queryByText(/发现差异/)).toBeNull();
  reply({reports:[]},403);
  fireEvent.click(button('查询历史报告'));
  await screen.findByRole('alert');
  expect(screen.queryByText('取数并复查')).toBeNull();
});

it('商家复用编号时原标准和报告仅供查看，其他同名场次仍可读取',async()=>{
  for(const app of [p3,p4]){
    reply({activities:[first,{...second,history_only:true,coverage:'RAPIDO'}]});
    reply(app===p3?{record:confirmed}:{reports:[report]});
    renderApp(app);
    await screen.findByText(/此编号仅显示原场历史/);
    await screen.findByText(app===p3?/已确认第 2 版/:/发现差异/);
    expect(screen.queryByText('手工填写复查标准')).toBeNull();
    expect(screen.queryByRole('button',{name:/取数并复查/})).toBeNull();
    reply(app===p3?{record:null}:{reports:[]});
    fireEvent.change(screen.getByRole('combobox',{name:'选择场次'}),{target:{value:'31'}});
    await screen.findByText(app===p3?'手工填写复查标准':/本场还没有复查报告/);
    cleanup();
  }
});

it.each([p3,p4])('撤销品牌返回 ACCESS_DENIED 的 404 也立即清空场次和旧数据 ($module_id)',async app=>{
  rows();reply(app===p3?{record:confirmed}:{reports:[report]});
  reply({error:{code:'ACCESS_DENIED'}},404);
  renderApp(app);
  await screen.findByText(app===p3?/已确认第 2 版/:/发现差异/);
  if(app===p3){
    fireEvent.click(screen.getByText('手工填写复查标准'));
    fireEvent.change(screen.getByLabelText(/门槛件数/),{target:{value:'5 9'}});
  }
  fireEvent.click(button(app===p3?'查看历史版本':'重新取数并复查'));
  await screen.findByRole('alert');
  expect(screen.queryByRole('combobox',{name:'选择场次'})).toBeNull();
  expect(screen.queryByDisplayValue('5 9')).toBeNull();
  expect(screen.queryByText(/已确认第 2 版|发现差异/)).toBeNull();
});

it('历史报告保留当时缺标准的记录，不能按之后的定稿补判',async()=>{
  reply({activities:[{...second,coverage:'RAPIDO'}]});
  reply({reports:[{...report,name:'原场次未定稿',comparison:null,coverage:'UNCONFIRMED'}]});
  renderApp(p4);
  await screen.findByText(/缺少配置工作台/);
  expect(screen.getByText(/原场次未定稿/)).toBeTruthy();
  expect(screen.queryByText('通过')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});
