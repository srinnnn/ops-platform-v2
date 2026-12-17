import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import EnrolledReview from './EnrolledReview';
import type { Shop } from './reviewEnrollment';
import { saveReviewFile } from './reviewEnrollment';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'fixture-csrf'}));
vi.mock('./reviewEnrollment',async original=>({...await original<typeof import('./reviewEnrollment')>(),saveReviewFile:vi.fn()}));
afterEach(()=>{cleanup();vi.useRealTimers();vi.unstubAllGlobals();vi.clearAllMocks();vi.restoreAllMocks();});
const shop:Shop={tool:'rapido',brand_id:'fixture-brand',application_id:'fixture-app',shop_id:'fixture-shop',label:'测试店铺'};
const task={...shop,employee_id:'fixture-employee',operation:'coupon',task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),state:'PREPARED'};
const actions=['view','execute','file.upload'];

it('优惠券人工意见显示实际中文状态，技术指纹不进入员工明细',async()=>{
  const current={...task,capture_sha256:'c'.repeat(64),coupon_review_revision:1,
    coupon_checks:{C1:'passed',C2:'problem',C3:'stale',C4:'pending'},result:{outcome:'UNKNOWN',records:[
      {key:'C1',status:'passed',data:'internal-data-fingerprint',rules:'internal-rule-fingerprint',record:{fields:{'优惠券名称':'测试券'}}}]}};
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>Response.json(path.includes('/tasks?')?{items:[current]}:current)));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/优惠券核对 · aaaaaaaa/}));
  await screen.findByRole('option',{name:'C1 · 已人工通过'});
  expect(screen.getByRole('option',{name:'C2 · 人工确认有问题'})).toBeTruthy();
  expect(screen.getByRole('option',{name:'C3 · 资料已变更，请重新核对'})).toBeTruthy();
  expect(screen.getByRole('option',{name:'C4 · 待人工核对'})).toBeTruthy();
  expect(screen.getByText('已人工通过')).toBeTruthy();
  expect(screen.getByText(/测试券/)).toBeTruthy();
  expect(screen.queryByText('internal-data-fingerprint')).toBeNull();
  expect(screen.queryByText('internal-rule-fingerprint')).toBeNull();
});

it.each([true,false,'true'])('只有服务端确认短期授权可用才显示同一客户端入口（%s）',async available=>{
  const boundShop={...shop,application_id:'p4-rapido-review'};
  const queued={...task,...boundShop,execution_id:'synthetic-execution',state:'QUEUED'};
  let readinessRead=false;
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>{
    if(path.includes('/automation/my-review-resources?')){readinessRead=true;return Response.json({portable_review_available:available});}
    if(path.includes('/tasks?'))return Response.json({items:[queued]});
    return Response.json(queued);
  }));
  render(<EnrolledReview shops={[boundShop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/优惠券核对 · aaaaaaaa/}));
  await waitFor(()=>expect(readinessRead).toBe(true));
  if(available===true){
    const original=await screen.findByText('原环境 · 手动打开采集程序');
    expect(original.closest('details')?.open).toBe(false);
    fireEvent.click(original);
    const link=await screen.findByRole('link',{name:'打开员工客户端采集'});
    expect(link.getAttribute('href')).toBe('ops-p4-review://start?'+new URLSearchParams({brand_id:shop.brand_id,application_id:boundShop.application_id,task_id:task.task_id}));
  }else expect(screen.queryByRole('link',{name:'打开员工客户端采集'})).toBeNull();
});

it.each([true,false])('按原任务派发并核对归属（匹配 %s）',async matching=>{
  const transport=vi.fn(async(path:string,options:RequestInit)=>{
    if(path.includes('/tasks?'))return Response.json({items:[task]});
    if(path.endsWith('/'+task.task_id))return Response.json(task);
    if(!path.endsWith('/'+task.task_id+'/dispatch'))throw Error('意外创建了新任务');
    expect(options.method).toBe('POST');
    expect(new Headers(options.headers).has('X-CSRF-Token')).toBe(true);
    return Response.json({...task,employee_id:matching?task.employee_id:'other'});
  });
  vi.stubGlobal('fetch',transport);
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/优惠券核对 · aaaaaaaa/}));
  fireEvent.click(await screen.findByText('原环境 · 派发采集任务'));
  fireEvent.click(await screen.findByRole('button',{name:'交给员工客户端采集'}));
  if(!matching)expect((await screen.findByRole('alert')).textContent).toContain('返回的任务与当前选择不符');
  else await waitFor(()=>expect(transport.mock.calls.some(([path])=>path.endsWith('/dispatch'))).toBe(true));
  expect(screen.queryByRole('button',{name:'下载优惠券采集单'})).toBeNull();
  expect(screen.queryByLabelText('员工插件采集文件（JSON）')).toBeNull();
});

it('查看权限可读历史且无提交控件，其他员工的任务不可打开',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[{...task,employee_id:'other'}]})));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={['view']} onDenied={()=>{}}/>);
  expect((await screen.findByRole('alert')).textContent).toContain('任务记录与当前品牌或员工不符');
  expect(screen.queryByRole('button',{name:/创建任务|aaaaaaaa/})).toBeNull();
});

const columbiaShop:Shop={...shop,tool:'columbia'};
it('上架后保留只选跟随表及人工0和1映射',async()=>{
  const submissions:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    if(path.includes('/tasks?'))return Response.json({items:[]});
    submissions.push(JSON.parse(String(options.body)));
    return Response.json({...task,operation:'listing_after',coupon_ids:[]});
  }));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:'listing_after'}});
  fireEvent.change(screen.getByLabelText('跟随规则表'),{target:{files:[new File(['synthetic workbook'],'follow.xlsx')]}});
  // jsdom does not put fireEvent's synthetic FileList into native FormData.
  const NativeFormData=FormData;
  vi.stubGlobal('FormData',class extends NativeFormData {
    constructor(form?:HTMLFormElement){super(form);if(form)this.set('follow',new File(['synthetic workbook'],'follow.xlsx'));}
  });
  fireEvent.change(screen.getByLabelText('跟随值 1'),{target:{value:'允许'}});
  fireEvent.change(screen.getByLabelText('跟随值 0'),{target:{value:'不允许'}});
  fireEvent.submit(screen.getByRole('button',{name:'保存标准并创建任务'}).closest('form')!);
  await waitFor(()=>expect(submissions).toHaveLength(1));
  const standard=submissions[0].standard as {mapping:unknown;files:Record<string,unknown>};
  expect(standard.mapping).toEqual({'1':'允许','0':'不允许'});
  expect(Object.keys(standard.files)).toEqual(['follow']);
});
it('导购日期文案沿用一份原表及明确年份，不增加核价文件或预览步骤',async()=>{
  const submissions:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    if(path.includes('/tasks?')&&options?.method!=='POST')return Response.json({items:[]});
    expect(path).toContain('/columbia/tasks?');
    const payload=JSON.parse(String(options.body));submissions.push(payload);
    return Response.json({...task,...columbiaShop,operation:'web',state:'PREPARED'});
  }));
  render(<EnrolledReview shops={[columbiaShop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:'web'}});
  expect(screen.queryByLabelText('平台导出表')).toBeNull();
  expect(screen.queryByRole('button',{name:'预览原表范围'})).toBeNull();
  fireEvent.change(screen.getByLabelText('品牌原表'),{target:{files:[new File(['synthetic workbook'],'schedule.xlsx')]}});
  fireEvent.change(screen.getByLabelText('排期年份'),{target:{value:'2026'}});
  fireEvent.submit(screen.getByRole('button',{name:'提交原表并复核'}).closest('form')!);
  await waitFor(()=>expect(submissions).toHaveLength(1));
  expect(submissions[0]).toMatchObject({mode:'web',year:2026,confirmed:true});
  expect(submissions[0]).not.toHaveProperty('platform_xlsx');
});

it('哥比优惠券必须先预览并确认原款号范围，换列后重新预览',async()=>{
  const preview={sheet:'活动',column:'A',header:'JDE Style',header_row:1,brand_rows:2,brand_styles:1,invalid_rows:0,samples:[{row:2,style:'AB1234'}]};
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    if(path.includes('/tasks?')&&options?.method!=='POST')return Response.json({items:[]});
    const body=JSON.parse(String(options.body));calls.push({path,body});
    if(path.includes('/preview?'))return Response.json({preview_sha256:'d'.repeat(64),preview});
    return Response.json({...task,...columbiaShop,operation:'coupon'});
  }));
  render(<EnrolledReview shops={[columbiaShop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:'coupon'}});
  expect(screen.queryByLabelText('平台导出表')).toBeNull();
  fireEvent.change(screen.getByLabelText('品牌原表'),{target:{files:[new File(['synthetic workbook'],'coupon.xlsx')]}});
  fireEvent.change(screen.getByLabelText('品牌工作表名称'),{target:{value:'活动'}});
  fireEvent.change(screen.getByLabelText('JDE Style 列（如 A）'),{target:{value:'A'}});
  const form=screen.getByRole('button',{name:'预览原表范围'}).closest('form')!;
  fireEvent.submit(form);
  expect((await screen.findByRole('list',{name:'款号预览'})).textContent).toContain('AB1234');
  expect(screen.getByText('AB1234')).toBeTruthy();
  expect(calls).toHaveLength(1);expect(calls[0].path).toContain('/preview?');
  fireEvent.change(screen.getByLabelText('JDE Style 列（如 A）'),{target:{value:'B'}});
  expect(screen.queryByRole('button',{name:'确认预览并复核'})).toBeNull();
  fireEvent.submit(form);
  await screen.findByRole('button',{name:'确认预览并复核'});
  fireEvent.submit(form);
  await waitFor(()=>expect(calls).toHaveLength(3));
  expect(calls[2].body).toMatchObject({mode:'coupon',selection:preview,confirmed:true,selection_confirmed:true,preview_sha256:'d'.repeat(64)});
});

it.each(['rapido','columbia'] as const)('原结果字段与其他清单可在%s同任务历史逐项查看',async tool=>{
  const currentShop={...shop,tool};
  const complete={...task,...currentShop,operation:tool==='rapido'?'price':'coupon',state:'COMPLETED',result:{outcome:'FAIL',
    [tool==='rapido'?'results':'records']:[{key:'SKU01',field:'售价',expected:'12.30',actual:'12.31',reason:'原规则价格差异',source:{sheet:'价格表',row:2,cell:'B2'},target:{sheet:'后台',row:3},status:'不一致'}],
    rule_records:[{coupon:'测试券',expected:'实付满1000减100',actual:'门槛说明缺失',status:'待确认'}],
    timeReview:{timezone:'Asia/Shanghai',computedAt:'2026-12-09T08:00:00Z',fixedCount:77,relativeCount:1,pendingCount:2,overlapCount:3,boundaryCount:4,windows:[{name:'测试券',publication:'未发布',stage:'领券后有效',reason:'实际日期取决于领取时间',overlapCount:3,boundaryCount:4}]}}};
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>Response.json(path.includes('/tasks?')?{items:[complete]}:complete)));
  render(<EnrolledReview shops={[currentShop]} employee={task.employee_id} actions={['view']} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/aaaaaaaa/}));
  expect(await screen.findByText('12.30')).toBeTruthy();expect(screen.getByText('12.31')).toBeTruthy();
  expect(screen.getByText('原规则价格差异')).toBeTruthy();expect(screen.getByText('工作表：价格表；来源行：2；单元格：B2')).toBeTruthy();
  expect(screen.getByText('实付满1000减100')).toBeTruthy();expect(screen.getByText(/固定有效期 77 张/)).toBeTruthy();
  expect(screen.getByText('实际日期取决于领取时间')).toBeTruthy();expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button',{name:'下载复核明细'})).toBeNull();
});

it.each([false,true])('上架原异常人工处理及取消沿服务端回读，失败保留原记录（失败%s）',async fail=>{
  const original={...task,operation:'listing_before',state:'COMPLETED',review_result:{result_sha256:'c'.repeat(64)},issue_handling_revision:0,
    issue_handling:{} as Record<string,{handled:boolean;time:string;reason:string;originalStatus:string}>,result:{outcome:'FAIL',results:[{id:1,key:'SKU01',field:'颜色',expected:'红',actual:'蓝',reason:'颜色不同',status:'不一致'},{id:2,key:'SKU02',field:'颜色',status:'一致'}]}};
  let current=original;const packets:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    if(path.includes('/tasks?'))return Response.json({items:[current]});
    if(path.endsWith('/issue-handling')){
      const body=JSON.parse(String(options.body));packets.push(body);
      if(fail)return Response.json({detail:'处理记录未确认'},{status:409});
      current={...current,issue_handling_revision:current.issue_handling_revision+1,issue_handling:{'1':{handled:body.handled,time:'2026-12-09T08:00:00Z',reason:'用户确认已解决或按特殊要求不再提醒',originalStatus:'不一致'}}};
    }
    return Response.json(current);
  }));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/aaaaaaaa/}));
  const toggle=await screen.findByRole('checkbox',{name:'已处理／特殊要求 · SKU01 · 颜色'});
  expect(screen.queryAllByRole('checkbox')).toHaveLength(1);fireEvent.click(toggle);
  await waitFor(()=>expect(packets).toHaveLength(1));
  expect(packets[0]).toEqual({standard_sha256:task.standard_sha256,result_sha256:'c'.repeat(64),expected_revision:0,issue_id:'1',handled:true});
  if(fail){await screen.findByRole('alert');expect((toggle as HTMLInputElement).checked).toBe(false);expect(screen.queryByText(/已人工处理 ·/)).toBeNull();}
  else{
    await screen.findByText(/已人工处理 ·/);expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));await screen.findByText(/已取消人工处理 ·/);
    expect(packets[1]).toMatchObject({handled:false,expected_revision:1});
  }
  expect(screen.getByText('颜色不同')).toBeTruthy();expect(screen.getByText('发现差异')).toBeTruthy();
});

const generationTask={...task,operation:'listing_before',standard_files:[{role:'rules',name:'rules.xlsx'},{role:'original',name:'three-columns.xlsx'}]};
const generationActions=[...actions,'file.download'];
const generation={task_id:task.task_id,standard_sha256:task.standard_sha256,generated:{count:1,sizeMode:'new',sheets:[{name:'生成商品信息',rows:[['商家编码','标题'],['SYNTHETIC01','原生成标题']]}],issues:[{sheet:'原表',row:2,field:'尺码',reason:'原规则待确认'}]},processed:{name:'生成加工表.xlsx',base64:btoa('SYNTHETIC XLSX BYTES')}};

it('可选生成只读原任务，下载服务端字节后用同一processed提交原captures',async()=>{
  const calls:{path:string;body:unknown}[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options:RequestInit)=>{
    if(path.includes('/tasks?'))return Response.json({items:[generationTask]});
    if(path.endsWith('/generate-products')){calls.push({path,body:JSON.parse(String(options.body))});return Response.json(generation);}
    if(path.endsWith('/captures')){calls.push({path,body:JSON.parse(String(options.body))});return Response.json({...generationTask,state:'COMPLETED',result:{outcome:'UNKNOWN',results:[{id:1,status:'待确认',reason:'原规则待确认'}]}});}
    return Response.json(generationTask);
  }));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={generationActions} onDenied={()=>{}}/>);
  fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:'listing_before'}});
  expect((screen.getByLabelText('原三列表（自动生成时必需）') as HTMLInputElement).required).toBe(false);
  fireEvent.click(await screen.findByRole('button',{name:/aaaaaaaa/}));
  fireEvent.click(await screen.findByRole('button',{name:'按原三列表生成加工表'}));
  await screen.findByText('生成商品信息 · 1 行 · 1 项待确认');expect(screen.getByText('原生成标题')).toBeTruthy();expect(screen.getByText('原规则待确认')).toBeTruthy();
  expect(calls).toEqual([{path:'/api/p4/v1/rapido/tasks/'+task.task_id+'/generate-products',body:{standard_sha256:task.standard_sha256}}]);
  fireEvent.click(screen.getByRole('button',{name:'下载生成加工表'}));await waitFor(()=>expect(saveReviewFile).toHaveBeenCalledTimes(1));
  const [blob,name]=vi.mocked(saveReviewFile).mock.calls[0];expect(name).toBe(generation.processed.name);
  const text=await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.readAsText(blob);});expect(text).toBe('SYNTHETIC XLSX BYTES');
  await waitFor(()=>expect((screen.getByRole('button',{name:'使用生成表并复核'}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'使用生成表并复核'}));await screen.findByText('待核对');
  expect(calls[1]).toEqual({path:'/api/p4/v1/rapido/tasks/'+task.task_id+'/captures',body:{task_id:task.task_id,standard_sha256:task.standard_sha256,operation:'listing_before',collection_complete:true,files:{processed:generation.processed}}});
  expect(screen.queryByRole('button',{name:'按原三列表生成加工表'})).toBeNull();
});

it.each(['task','standard','invalid-file'])('错绑或无效生成内容不得展示、下载或提交（%s）',async mismatch=>{
  const wrong={...generation,...(mismatch==='task'?{task_id:'c'.repeat(32)}:mismatch==='standard'?{standard_sha256:'c'.repeat(64)}:{processed:{name:'bad.xlsx',base64:'%%%'}})};
  const writes:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>{
    if(path.includes('/tasks?'))return Response.json({items:[generationTask]});
    if(path.endsWith('/generate-products')){writes.push(path);return Response.json(wrong);}
    return Response.json(generationTask);
  }));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={generationActions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/aaaaaaaa/}));fireEvent.click(await screen.findByRole('button',{name:'按原三列表生成加工表'}));
  await screen.findByRole('alert');expect(screen.queryByRole('button',{name:'下载生成加工表'})).toBeNull();expect(screen.queryByRole('button',{name:'使用生成表并复核'})).toBeNull();expect(saveReviewFile).not.toHaveBeenCalled();expect(writes).toHaveLength(1);
});

it.each(['metadata-missing','no-original','completed','view-only','no-download'])('没有生成条件保留原路径（%s）',async condition=>{
  const pending={...generationTask,...(condition==='metadata-missing'?{standard_files:undefined}:condition==='no-original'?{standard_files:[{role:'rules',name:'rules.xlsx'}]}:condition==='completed'?{result:{outcome:'PASS'}}:{})};
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>Response.json(path.includes('/tasks?')?{items:[pending]}:pending)));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={condition==='view-only'?['view']:condition==='no-download'?actions:generationActions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/aaaaaaaa/}));await screen.findByText('任务 aaaaaaaa');
  expect(screen.queryByRole('button',{name:'按原三列表生成加工表'})).toBeNull();
  if(condition!=='completed'&&condition!=='view-only')expect(screen.getByRole('button',{name:'交给员工客户端采集'})).toBeTruthy();
});


it.each([['rapido','UNKNOWN'],['columbia','UNKNOWN'],['rapido','FAILED'],['columbia','FAILED']] as const)('详情只补交原任务并读回原状态，不创建或重新执行：%s/%s',async(tool,state)=>{
  const selected={...shop,tool};
  const current={...task,...selected,operation:tool==='rapido'?'coupon':'web',parameters:{mode:'web'},execution_id:'same-execution',state};
  const fetcher=vi.fn(async(path:string,options?:RequestInit)=>{
    if(path.includes('/tasks?'))return Response.json({items:[{...current,task_id:'c'.repeat(32),execution_id:'different-execution'}]});
    if(options?.method==='POST'&&!path.endsWith('/'+current.task_id+'/resume'))throw Error('不得重新创建或执行');
    return Response.json(current);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EnrolledReview shops={[selected]} employee={task.employee_id} actions={actions} onDenied={vi.fn()} openTask={task.task_id} expectedExecution="same-execution" flow={{taskName:'原任务',plannedTime:null}}/>);
  fireEvent.click(await screen.findByRole('button',{name:'补交原任务资料'}));
  const button=await screen.findByRole('button',{name:'补交并读取原任务'});
  expect((screen.getByLabelText('店铺') as HTMLSelectElement).disabled).toBe(true);
  expect((screen.getByLabelText('复核项目') as HTMLSelectElement).disabled).toBe(true);
  if(tool==='rapido')fireEvent.change(screen.getByLabelText('优惠券编号（多个用逗号隔开）'),{target:{value:'C1'}});
  else {
    fireEvent.change(screen.getByLabelText('排期年份'),{target:{value:'2032'}});
    const OriginalFormData=FormData;vi.stubGlobal('FormData',class extends OriginalFormData {constructor(form?:HTMLFormElement){super(form);if(form)this.set('brand',new File(['original workbook'],'brand.xlsx'));}});
  }
  fireEvent.submit(button.closest('form')!);
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,options])=>options?.method==='POST').map(([path])=>path)).toEqual(['/api/p4/v1/'+tool+'/tasks/'+task.task_id+'/resume']));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'补交并读取原任务'})).toBeNull());
  expect(screen.getByText('任务 aaaaaaaa')).toBeTruthy();
  if(tool==='columbia')expect(JSON.parse(String(fetcher.mock.calls.find(([,options])=>options?.method==='POST')![1]!.body))).toMatchObject({mode:'web',year:2032,confirmed:true,brand_xlsx:btoa('original workbook')});
  expect(screen.queryByText('我的最近任务')).toBeNull();
  expect(screen.queryByRole('button',{name:'核对并继续原任务'})).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fetcher.mock.calls.some(([path])=>path.includes('/tasks?'))).toBe(false);
});

it.each(['task','execution','owner','brand'] as const)('详情补交拒绝返回其他%s，保持原任务',async wrong=>{
  const current={...task,execution_id:'same-execution',state:'UNKNOWN'};
  const other={...current,...({task:{task_id:'d'.repeat(32)},execution:{execution_id:'other'},owner:{employee_id:'other'},brand:{brand_id:'other'}}[wrong])};
  vi.stubGlobal('fetch',vi.fn(async(_path:string,options?:RequestInit)=>Response.json(options?.method==='POST'?other:current)));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={actions} onDenied={vi.fn()} openTask={task.task_id} expectedExecution="same-execution"/>);
  fireEvent.click(await screen.findByRole('button',{name:'补交原任务资料'}));
  fireEvent.change(screen.getByLabelText('优惠券编号（多个用逗号隔开）'),{target:{value:'C1'}});
  fireEvent.submit(screen.getByRole('button',{name:'补交并读取原任务'}).closest('form')!);
  expect((await screen.findByRole('alert')).textContent).toContain('返回的任务与当前选择不符');
  expect(screen.getByText('任务 aaaaaaaa')).toBeTruthy();
});


it('同店同原表预览确认只编码一次，换店与换文件重新编码且失败保留原结果',async()=>{
  let selected=new File(['first synthetic workbook'],'source.xlsx');
  const NativeFormData=FormData;
  vi.stubGlobal('FormData',class extends NativeFormData{constructor(form?:HTMLFormElement){super(form);if(form)this.set('brand',selected);}});
  const reads=vi.spyOn(FileReader.prototype,'readAsDataURL');
  const bodies:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method!=='POST')return Response.json({items:[]});
    bodies.push(JSON.parse(String(options.body)));
    if(path.includes('/preview?'))return Response.json({preview_sha256:'d'.repeat(64),preview:{sheet:'活动',column:'A'}});
    return Response.json({detail:'SERVICE_UNAVAILABLE'},{status:503});
  }));
  const other={...columbiaShop,shop_id:'other-shop',label:'第二店铺'};
  render(<EnrolledReview shops={[columbiaShop,other]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.change(screen.getByLabelText('店铺'),{target:{value:shop.shop_id}});
  fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:'coupon'}});
  fireEvent.change(screen.getByLabelText('品牌原表'),{target:{files:[selected]}});
  const form=screen.getByRole('button',{name:'预览原表范围'}).closest('form')!;
  fireEvent.submit(form);await screen.findByRole('button',{name:'确认预览并复核'});
  fireEvent.submit(form);await screen.findByRole('alert');
  expect(reads).toHaveBeenCalledTimes(1);
  expect(bodies[0].brand_xlsx).toBe(bodies[1].brand_xlsx);
  expect(screen.getByRole('button',{name:'确认预览并复核'})).toBeTruthy();
  fireEvent.change(screen.getByLabelText('店铺'),{target:{value:other.shop_id}});
  fireEvent.submit(form);await screen.findByRole('button',{name:'确认预览并复核'});
  expect(reads).toHaveBeenCalledTimes(2);
  selected=new File(['different synthetic workbook'],'source.xlsx');
  fireEvent.change(screen.getByLabelText('品牌原表'),{target:{files:[selected]}});
  fireEvent.submit(form);await screen.findByRole('button',{name:'确认预览并复核'});
  expect(reads).toHaveBeenCalledTimes(3);
  expect(bodies[3].brand_xlsx).not.toBe(bodies[0].brand_xlsx);
});

it('大量结果每页最多50条且末页人工处理保留原issue编号和回读',async()=>{
  const rows=Array.from({length:75},(_,i)=>({id:i+1,key:'SKU-'+(i+1),status:'不一致'}));
  let current={...task,operation:'listing_before',state:'COMPLETED',review_result:{result_sha256:'c'.repeat(64)},issue_handling_revision:0,result:{outcome:'FAIL',results:rows}};
  const writes:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(path.includes('/tasks?'))return Response.json({items:[current]});
    if(path.endsWith('/issue-handling')){writes.push(JSON.parse(String(options?.body)));current={...current,issue_handling_revision:1};}
    return Response.json(current);
  }));
  const deny=()=>{},ui=(suspended=false)=><EnrolledReview shops={[shop]} employee={task.employee_id} actions={actions} onDenied={deny} suspended={suspended}/>;
  const view=render(ui());
  fireEvent.click(await screen.findByRole('button',{name:/上架前复核 · aaaaaaaa/}));
  const details=(await screen.findByText('逐项复核结果（75条）')).closest('details')!;
  fireEvent.click(within(details).getByText('逐项复核结果（75条）'));
  expect(within(details).getAllByRole('listitem')).toHaveLength(50);
  expect(within(details).queryByText('SKU-51',{exact:true})).toBeNull();
  const pager=within(details).getByRole('navigation',{name:'逐项复核结果分页'});
  fireEvent.click(within(pager).getByRole('button',{name:'下一页'}));
  expect(within(details).getAllByRole('listitem')).toHaveLength(25);
  expect(within(details).getByText('SKU-75',{exact:true})).toBeTruthy();
  view.rerender(ui(true));view.rerender(ui());expect(details.isConnected).toBe(true);expect(within(details).getAllByRole('listitem')).toHaveLength(25);
  fireEvent.click(within(details).getByRole('checkbox',{name:'已处理／特殊要求 · SKU-51 · —'}));
  await waitFor(()=>expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({issue_id:'51',standard_sha256:task.standard_sha256,result_sha256:'c'.repeat(64),expected_revision:0});
  await waitFor(()=>expect(within(details).getByText('SKU-75',{exact:true})).toBeTruthy());
  fireEvent.click(within(pager).getByRole('button',{name:'上一页'}));
  expect(within(details).getByText('SKU-1',{exact:true})).toBeTruthy();
});

it('生成加工表分页只渲染可见行，下载与使用仍携带完整原文件',async()=>{
  const original={...task,operation:'listing_before',standard_files:[{role:'original',name:'原表.xlsx'}]};
  const generated={...generation,generated:{...generation.generated,count:75,sheets:[{name:'合成加工表',rows:[['商家编码'],...Array.from({length:75},(_,i)=>['GENERATED-'+(i+1)])]}]}};
  const captures:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(path.includes('/tasks?'))return Response.json({items:[original]});
    if(path.endsWith('/generate-products'))return Response.json(generated);
    if(path.endsWith('/captures')){captures.push(JSON.parse(String(options?.body)));return Response.json({...original,state:'COMPLETED',result:{outcome:'PASS'}});}
    return Response.json(original);
  }));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={[...actions,'file.download']} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/上架前复核 · aaaaaaaa/}));
  fireEvent.click(await screen.findByRole('button',{name:'按原三列表生成加工表'}));
  await screen.findByText('GENERATED-1');
  expect(screen.getAllByRole('row')).toHaveLength(51);
  const pager=screen.getByRole('navigation',{name:'合成加工表分页'});
  fireEvent.click(within(pager).getByRole('button',{name:'下一页'}));
  expect(screen.getAllByRole('row')).toHaveLength(26);
  expect(screen.getByText('GENERATED-75')).toBeTruthy();
  expect(screen.getByRole('columnheader',{name:'商家编码'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'下载生成加工表'}));
  await waitFor(()=>expect(saveReviewFile).toHaveBeenCalled());
  const blob=vi.mocked(saveReviewFile).mock.calls.at(-1)![0];expect(blob.size).toBe(atob(generated.processed.base64).length);
  fireEvent.click(screen.getByRole('button',{name:'使用生成表并复核'}));
  await waitFor(()=>expect(captures).toHaveLength(1));
  expect(captures[0]).toMatchObject({task_id:task.task_id,files:{processed:generated.processed},collection_complete:true});
});


it('临时核权取消在途提交但保留文件预览，恢复同提交键且不自动重发或永锁',async()=>{
  const keys:string[]=[],signals:AbortSignal[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method!=='POST')return Response.json({items:[]});
    if(path.includes('/preview?'))return Response.json({preview_sha256:'d'.repeat(64),preview:{sheet:'活动',column:'A'}});
    keys.push(new Headers(options?.headers).get('Idempotency-Key')!);signals.push(options!.signal!);
    if(keys.length===1)return new Promise<Response>((_resolve,reject)=>options!.signal!.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError'))));
    return Response.json({detail:'UNKNOWN'},{status:503});
  }));
  const deny=vi.fn(),ui=(suspended=false)=><EnrolledReview shops={[columbiaShop]} employee={task.employee_id} actions={actions} onDenied={deny} suspended={suspended}/>;
  const view=render(ui());fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:'coupon'}});
  const input=screen.getByLabelText('品牌原表') as HTMLInputElement,file=new File(['synthetic'],'same.xlsx');fireEvent.change(input,{target:{files:[file]}});
  const form=screen.getByRole('button',{name:'预览原表范围'}).closest('form')!;
  fireEvent.submit(form);await screen.findByRole('button',{name:'确认预览并复核'});
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(1));
  view.rerender(ui(true));expect(signals[0].aborted).toBe(true);
  fireEvent.submit(form);await Promise.resolve();expect(keys).toHaveLength(1);
  view.rerender(ui());expect(screen.getByLabelText('品牌原表')).toBe(input);expect(input.files?.[0]).toBe(file);
  expect(screen.getByRole('button',{name:'确认预览并复核'})).toBeTruthy();expect(keys).toHaveLength(1);
  fireEvent.submit(form);await waitFor(()=>expect(keys).toHaveLength(2));expect(keys[1]).toBe(keys[0]);
  await screen.findByRole('alert');expect(deny).toHaveBeenCalledTimes(1);
});

const registeredShop={...shop,brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review',shop_id:'sit-rapido-review'};
const recorded={...task,...registeredShop,execution_id:'exec1',state:'QUEUED',parameters:{coupon_ids:['C1','C2']}};
const employeeDetail=<EnrolledReview shops={[registeredShop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}
  openTask={task.task_id} expectedExecution={recorded.execution_id}/>;

it.each([true,false])('服务端确认采集过期后不再轮询或引导启动，预约 %s',async scheduled=>{
  vi.useFakeTimers();
  const fetcher=vi.fn(async()=>Response.json({...recorded,state:'EXPIRED',execution_state:'EXPIRED',
    schedule_id:scheduled?'schedule':undefined,scheduled_for:scheduled?'2099-01-01T01:00:00Z':undefined}));
  vi.stubGlobal('fetch',fetcher);
  await act(async()=>{render(employeeDetail);});
  expect(screen.getByText(scheduled?/预约采集已过期/:/本次采集授权已过期/)).toBeTruthy();
  expect(screen.queryByText('待核对')).toBeNull();
  await act(async()=>vi.advanceTimersByTimeAsync(12000));
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('原任务轮询从已登记到逐券核对再到结束，不重置未提交意见、不重复启动',async()=>{
  vi.useFakeTimers();
  const result={outcome:'UNKNOWN',records:[{key:'C1',status:'pending'},{key:'C2',status:'pending'}]};
  let current:Record<string,unknown>=recorded;
  const writes:Record<string,unknown>[]=[];
  const detail='/api/p4/v1/tasks/'+task.task_id;
  vi.stubGlobal('fetch',vi.fn(async(path:string,request:RequestInit)=>{
    if(path.endsWith('/automation/my-review-starts/exec1'))
      return Response.json({execution_id:'exec1',task_id:task.task_id,start_status:'AUTO'});
    if(path.endsWith('/coupon-reviews')){
      const body=JSON.parse(request.body as string);
      writes.push(body);
      const {coupon_id,status}=body.reviews[0];
      current={...current,coupon_review_revision:writes.length,
        coupon_checks:{...current.coupon_checks as Record<string,string>,[coupon_id]:status}};
      return Response.json({...current,state:'COMPLETED',execution_state:undefined});
    }
    if(path!==detail||request.method!=='GET')throw Error('只允许轮询原任务');
    return Response.json(current);
  }));
  await act(async()=>{render(employeeDetail);});
  expect(screen.getByText(/已登记自动采集/)).toBeTruthy();
  expect(screen.queryByText(/打开员工客户端/)).toBeNull();
  current={...current,state:'RUNNING',execution_state:'RUNNING',coupon_review_revision:0,
    coupon_checks:{C1:'pending',C2:'pending'},capture_sha256:'f'.repeat(64),result};
  await act(async()=>vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByText(/已人工复核 0 \/ 2/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('优惠券'),{target:{value:'C1'}});
  fireEvent.change(screen.getByLabelText('核对意见'),{target:{value:'passed'}});
  fireEvent.change(screen.getByLabelText('备注'),{target:{value:'已核实'}});
  await act(async()=>vi.advanceTimersByTimeAsync(5000));
  expect((screen.getByLabelText('备注') as HTMLInputElement).value).toBe('已核实');
  await act(async()=>{fireEvent.click(screen.getByText('保存意见'));});
  expect(screen.getByText(/已人工复核 1 \/ 2/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('优惠券'),{target:{value:'C2'}});
  expect((screen.getByLabelText('核对意见') as HTMLSelectElement).value).toBe('pending');
  fireEvent.change(screen.getByLabelText('核对意见'),{target:{value:'problem'}});
  await act(async()=>{fireEvent.click(screen.getByText('保存意见'));});
  expect(writes).toEqual(['C1','C2'].map((coupon_id,i)=>({standard_sha256:task.standard_sha256,capture_sha256:'f'.repeat(64),
    expected_revision:i,reviews:[{coupon_id,status:i?'problem':'passed',note:i?'':'已核实'}]})));
  expect(screen.getByText(/正在核对任务结束状态/)).toBeTruthy();
  current={...current,state:'COMPLETED',execution_state:'EXECUTION_COMPLETED'};
  await act(async()=>vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByText(/本单已结束/)).toBeTruthy();
  expect(screen.queryByText('保存意见')).toBeNull();
});

it('轮询其他执行的回执不覆盖原单，核实恢复前禁止保存',async()=>{
  vi.useFakeTimers();
  let execution='exec1';
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({...recorded,state:'RUNNING',execution_id:execution,
    coupon_checks:{C1:execution==='exec1'?'pending':'passed'},capture_sha256:'e'.repeat(64),coupon_review_revision:0})));
  await act(async()=>{render(employeeDetail);});
  execution='other';
  await act(async()=>vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByText(/原任务进度暂未核实/)).toBeTruthy();
  expect(screen.getByRole('option',{name:'C1 · 待人工核对'})).toBeTruthy();
  expect(screen.getByText('保存意见').closest('fieldset')?.disabled).toBe(true);
  execution='exec1';
  await act(async()=>vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByText('保存意见').closest('fieldset')?.disabled).toBe(false);
});

it.each([['MANUAL',true,true],['MANUAL',false,false],['AUTHORIZED',true,false],['AUTO',true,false],
  ['STORE_BUSY',true,false],['UNAVAILABLE',true,false]] as const)(
  '原客户端只在确认尚无派单且入口可用时恢复，状态 %s，客户端可用 %s',async(state,available,enabled)=>{
    vi.useFakeTimers();
    const reads:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(path:string)=>{
      reads.push(path);
      if(path.includes('/automation/my-review-resources?'))return Response.json({portable_review_available:available});
      if(path.endsWith('/automation/my-review-starts/exec1'))return Response.json({execution_id:'exec1',
        task_id:task.task_id,start_status:state,chrome_rapido_coupon:false});
      return Response.json(recorded);
    }));
    await act(async()=>{render(employeeDetail);});
    const link=screen.queryByRole('link',{name:'打开员工客户端采集'});
    expect(Boolean(link)).toBe(enabled);
    if(enabled)expect(link?.getAttribute('href')).toBe('ops-p4-review://start?'+new URLSearchParams({
      brand_id:registeredShop.brand_id,application_id:registeredShop.application_id,task_id:task.task_id}));
    expect(reads.some(url=>url.includes('/me/device-bindings'))).toBe(false);
    expect(screen.queryByLabelText('采集浏览器')).toBeNull();
});
it.each(['RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED'] as const)(
  '原单冻结后停止人工编辑，保留逐券判断和收尾状态 %s',async state=>{
    vi.useFakeTimers();
    let locked=false;
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({...recorded,
      state:locked?state:'RUNNING',execution_state:locked?state:'RUNNING',
      coupon_review_closed:locked&&state==='RUNNING'?true:undefined,coupon_checks:{C1:'passed',C2:'problem'},
      capture_sha256:'e'.repeat(64),coupon_review_revision:2,result:{outcome:'FAIL',records:[{key:'C1',status:'passed'},{key:'C2',status:'problem'}]}})));
    await act(async()=>{render(employeeDetail);});
    expect(screen.getByText('保存意见')).toBeTruthy();
    locked=true;
    await act(async()=>vi.advanceTimersByTimeAsync(5000));
    expect(screen.queryByText('保存意见')).toBeNull();
    expect(screen.getByText('已人工通过')).toBeTruthy();
    expect(screen.getByText('人工确认有问题')).toBeTruthy();
    expect(screen.getByText(state==='EXECUTION_COMPLETED'?/本单已结束/:/已锁定，正在核实收尾状态/)).toBeTruthy();
});

it.each([registeredShop,{...registeredShop,shop_id:'other'},{...registeredShop,tool:'columbia' as const}])(
  '按所选店铺及复核项目提示采集方式，准备时不授权 Chrome %#',async selected=>{
    const transport=vi.fn(async()=>Response.json({items:[]}));
    vi.stubGlobal('fetch',transport);
    render(<EnrolledReview shops={[selected]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
    await screen.findByText('暂无已读取的任务。');
    if(selected.tool==='columbia')expect(screen.getByText(/上传表格即可在工作台复核/)).toBeTruthy();
    else expect(screen.getByText(/后台采集仍需原环境/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('复核项目'),{target:{value:'coupon'}});
    if(selected===registeredShop)expect(screen.getByText(/若本单已开通 Chrome 采集/)).toBeTruthy();
    else {
      expect(screen.queryByText(/若本单已开通 Chrome 采集/)).toBeNull();
      expect(screen.getByText(/后台采集仍需原环境/)).toBeTruthy();
    }
    expect(screen.queryByLabelText('采集浏览器')).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  });
