import React from 'react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import * as anf from '../api/anfReview';
import * as starts from '../api/anfReviewStart';
import AnfReviewPreparation from './AnfReviewPreparation';
import AnfBrowserComparison, {checkBrowserPlugin} from './AnfBrowserComparison';
import release from '../downloads/chromeRelease.json';
import AnfJobHistory from './AnfJobHistory';
import {jobRequest, listJobs} from '../api/anfBrowserJobs';

const scope: anf.AnfScope = {brand_id: 'e4df136a99874a164cf5910e8f8921c9', employee_id: 'fixture-user',
  application_id: anf.anfApplication, shop_id: 'ANF0S01'};
const activityId = 'P33659';
const preparation: anf.AnfPreparation = {task_id: 'fixture-task', key: 'fixture-key',
  employee_id: scope.employee_id, original_state: 'VERIFIED'};
const preview: anf.AnfPreview = {
  scope: {brand: 'ANF', brand_id: scope.brand_id, application_id: scope.application_id, shop_id: scope.shop_id},
  preparation, preview_sha256: 'a'.repeat(64), standard_sha256: 'b'.repeat(64),
  file_name: 'fixture.xlsx', file_size: 12, additive_checked: false,
  sheets: [{sheet_name: '原表', data_rows: 3, matched_rows: 3, unique_count: 3, is_baseline: false,
    price_flags: ['RL'], applied_filters: []}],
};
const sheet = {sheet_name: '原表', file_product_rows: 3, file_unique_count: 3, backend_record_count: 3,
  backend_unique_count: 3, matched_count: 3, missing_in_activity: [], extra_in_activity: [], status: 'MATCH'};
const result = {activity_id: activityId, preview_sha256: preview.preview_sha256, label_status: 'NOT_CHECKED',
  official: false, total: 3, sheets: [sheet]};
const props = {scope, preview, activityId, taskName: '复查', onSubmitted: vi.fn(), busy: false, suspended: false, onRunning: vi.fn(), onDenied: vi.fn()};
const fetcher = vi.fn();
const button = () => screen.getByRole('button', {name: '创建商品核对任务'}) as HTMLButtonElement;
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), {status});

function store(source = scope) {
  localStorage.setItem('ops-anf-workbook:' + anf.anfCanonical(source), JSON.stringify({
    scope: source, key: preparation.key, attempted: true, preparation,
    file: {name: preview.file_name, size: preview.file_size, sha256: preview.standard_sha256},
  }));
}
beforeEach(() => {
  vi.clearAllMocks();
  store();
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-ops-core-csrf=fixture');
  vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  vi.stubGlobal('fetch', fetcher.mockReset().mockImplementation(async () => response(result)));
});
afterEach(() => {
  cleanup(); localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function sent(type: string) {
  const [message, target] = vi.mocked(window.postMessage).mock.calls.at(-1)!;
  expect(target).toBe(window.location.origin);
  expect(message).toMatchObject({type: 'OPS_ANF_' + type + '_V2', requestId: expect.stringMatching(/^[a-f0-9]{32}$/)});
  return message.requestId as string;
}
function receive(type: string, requestId: string, fields = {}, options: MessageEventInit = {}) {
  act(() => { window.dispatchEvent(new MessageEvent('message', {origin: window.location.origin, source: window,
    data: {type: 'OPS_ANF_' + type + '_V2', requestId, ...fields}, ...options})); });
}

const binding = {activity_id:activityId, preparation_id:preparation.task_id, preview_sha256:preview.preview_sha256!};
const queued = {...binding, task_name:'复查', brand:'ANF', status:'QUEUED', stage:'QUEUED', read:0, total:0};
const running = {...queued, status:'RUNNING', stage:'READ', read:100, total:8137};
const completed = {...queued, status:'COMPLETED', stage:'COMPLETED', read:3, total:3};
const signal = () => new AbortController().signal;
const flush = () => act(async () => {});
async function start() {
  fireEvent.click(button());
  receive('READY', sent('PING'), {version:'0.2.4'});
  await flush();
  return sent('JOB');
}

async function prepare(plannedTime: string|null = null) {
  vi.spyOn(anf, 'prepareAnfWorkbook').mockResolvedValue({...preview, sheets: [{name: '原表', valid: true,
    fields: {}, headers: [], estimated_rows: 3, error: null, price_flag_options: [{value: 'RL', count: 3}]}]});
  vi.spyOn(anf, 'previewAnfWorkbook').mockResolvedValue(preview);
  vi.spyOn(starts, 'reviewComputers').mockResolvedValue([]);
  render(<AnfReviewPreparation scope={scope} taskName="复查" plannedTime={plannedTime}
    notification={{enabled:true,kind:'person',recipient_id:'12345678-1234-1234-1234-123456789012'}}
    onSubmitted={props.onSubmitted} onBack={vi.fn()} onDenied={props.onDenied}/>);
  fireEvent.change(screen.getByLabelText('Excel 原表'), {target:{files:[new File(['fixture'], 'fixture.xlsx')]}});
  fireEvent.click(screen.getByRole('button', {name:'读取原表'}));
  fireEvent.click(await screen.findByRole('checkbox', {name:'原表'}));
  fireEvent.change(screen.getByLabelText('活动编号'), {target:{value:activityId}});
  fireEvent.click(screen.getByRole('button', {name:'核对原表范围'}));
  await screen.findByRole('region', {name:'原表范围预览'});
}

it('无需在线电脑，真实建单只提交原表引用和任务名，接单前隐藏正式任务，服务端接单后关闭', async () => {
  const freeze = vi.spyOn(anf, 'freezeAnfWorkbook');
  fetcher.mockResolvedValueOnce(response(queued)).mockResolvedValueOnce(response(running));
  vi.spyOn(starts, 'reviewComputers').mockResolvedValue([]);
  render(<AnfBrowserComparison {...props}/>);
  expect(screen.getByRole('link', {name:'下载浏览器插件'}).getAttribute('href')).toBe('/downloads');
  expect(screen.queryByRole('group', {name:'员工机执行'})).toBeNull();
  expect(starts.reviewComputers).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', {name:'使用员工机创建正式复查任务'})).toBeNull();
  expect(screen.getByText('AF · P33659')).toBeTruthy();
  expect(screen.getByText(/原表（3 件）/)).toBeTruthy();
  const id = await start();
  expect(screen.queryByRole('button', {name:'确认原表并创建任务'})).toBeNull();
  expect(screen.queryByRole('button', {name:'刷新电脑列表'})).toBeNull();
  expect(props.onRunning).toHaveBeenCalledWith(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [path, init] = fetcher.mock.calls[0];
  expect(path).toBe('/api/p4/v1/anf/browser-comparisons?' + anf.anfScopeQuery(scope));
  expect(init).toMatchObject({method:'POST', credentials:'same-origin', cache:'no-store'});
  expect(init.headers.get('X-CSRF-Token')).toBe('fixture');
  expect(init.headers.get('X-Anf-Job')).toBe('create');
  expect(JSON.parse(init.body)).toEqual({...binding, task_name:'复查'});
  expect(window.postMessage).toHaveBeenLastCalledWith({type:'OPS_ANF_JOB_V2', requestId:id,
    brand:'ANF', activityId, preparation_id:preparation.task_id, preview_sha256:preview.preview_sha256},window.location.origin);
  expect(props.onSubmitted).not.toHaveBeenCalled();
  receive('JOB_ACK', id, {ok:true});
  await flush();
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [, get] = fetcher.mock.calls[1];
  expect(get.method).toBe('GET');
  expect(get.headers.get('X-Anf-Job')).toBe('get');
  expect(get.headers.get('X-Anf-Preparation')).toBe(preparation.task_id);
  expect(props.onSubmitted).toHaveBeenCalledOnce();
  expect(freeze).not.toHaveBeenCalled();
  expect(localStorage.getItem('ops-anf-workbook:' + anf.anfCanonical(scope))).toBeNull();
});

it('计划任务保留原有员工机入口，不创建即时核对', async () => {
  await prepare('2035-02-01T15:00:00Z');
  expect(screen.queryByRole('button',{name:'创建商品核对任务'})).toBeNull();
  expect(screen.getByRole('button',{name:'确认原表并创建任务'})).toBeTruthy();
  expect(fetcher).not.toHaveBeenCalled();
});

it('只接入支持促销时段核验的统一插件，拒绝旧活动插件及独立设备包', async () => {
  const supported = ['0.2.13','0.2.12','0.2.11','0.2.10','0.2.9','0.2.8','0.2.7','0.2.6','0.2.5','0.2.4'];
  expect(release.version).toBe(supported[0]);
  for (const version of [...supported,'0.2.14','0.2.0','0.2.1','0.2.2','0.2.3','1.0.0','1.0.1','1.0.2']) {
    const ready=checkBrowserPlugin(new AbortController().signal);
    receive('READY',sent('PING'),{version});
    expect(await ready).toBe(supported.includes(version));
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it('缺失、旧版、异源或重复消息不会创建任务', async () => {
  vi.useFakeTimers();
  render(<AnfBrowserComparison {...props}/>);
  fireEvent.click(button());
  const ping = sent('PING');
  receive('READY',ping,{version:'0.2.4'},{origin:'https://other.invalid'});
  receive('READY',ping,{version:'0.2.4'},{source:null});
  receive('READY','other',{version:'0.2.4'});
  await act(async()=>{await vi.advanceTimersByTimeAsync(4000);});
  expect(screen.getByRole('alert').textContent).toContain('安装或更新');
  fireEvent.click(button());
  receive('READY',sent('PING'),{version:'0.1.0'});
  await flush();
  receive('READY',ping,{version:'0.2.4'});
  expect(screen.getByRole('alert').textContent).toContain('安装或更新');
  expect(fetcher).not.toHaveBeenCalled();
});

it('ACK 不代表接单，服务端 QUEUED 留在本页并继续读取状态，收到 RUNNING 才关闭', async () => {
  vi.useFakeTimers();
  fetcher.mockResolvedValueOnce(response(queued)).mockResolvedValueOnce(response(queued)).mockResolvedValueOnce(response(running));
  render(<AnfBrowserComparison {...props}/>);
  const id = await start();
  receive('JOB_ACK',id,{ok:true},{source:null});
  receive('JOB_ACK','other',{ok:true});
  await flush();
  expect(fetcher).toHaveBeenCalledTimes(1);
  receive('JOB_ACK',id,{ok:true});
  await flush();
  expect(props.onSubmitted).not.toHaveBeenCalled();
  expect(screen.getByText(/等待插件接单/)).toBeTruthy();
  await act(async()=>{await vi.advanceTimersByTimeAsync(1200);});
  expect(props.onSubmitted).toHaveBeenCalledOnce();
});

it('送达失败只能连接原任务，禁止重建', async () => {
  fetcher.mockResolvedValueOnce(response(queued)).mockResolvedValueOnce(response(queued)).mockResolvedValueOnce(response(running));
  render(<AnfBrowserComparison {...props}/>);
  receive('JOB_ACK',await start(),{ok:false});
  await flush();
  expect(props.onSubmitted).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'查回并连接原任务'}));
  receive('READY',sent('PING'),{version:'0.2.4'});
  await flush();
  expect(props.onSubmitted).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls.map(([,init])=>init.method)).toEqual(['POST','GET','GET']);
});

it('创建响应丢失只查回同一任务，不再 POST', async () => {
  fetcher.mockRejectedValueOnce(new TypeError('connection')).mockResolvedValueOnce(response(running));
  render(<AnfBrowserComparison {...props}/>);
  fireEvent.click(button());
  receive('READY',sent('PING'),{version:'0.2.4'});
  await flush();
  expect(fetcher.mock.calls.map(([,init])=>init.method)).toEqual(['POST','GET']);
  expect(props.onSubmitted).toHaveBeenCalledOnce();
});

it('中台重新核权时等待，原表变化后不提交', async () => {
  const view = render(<AnfBrowserComparison {...props}/>);
  fireEvent.click(button());
  const ping = sent('PING');
  view.rerender(<AnfBrowserComparison {...props} suspended/>);
  receive('READY',ping,{version:'0.2.4'});
  await flush();
  localStorage.clear();
  view.rerender(<AnfBrowserComparison {...props}/>);
  expect((await screen.findByRole('alert')).textContent).toContain('重新读取原表');
  expect(fetcher).not.toHaveBeenCalled();
});

it.each(['unmount','pagehide','portal-auth-expired','brand','preview'])(
  '离开建单或授权变化后不再响应旧消息 %s', async reason => {
    const view = render(<AnfBrowserComparison {...props}/>);
    fireEvent.click(button());
    const ping = sent('PING');
    if (reason==='unmount') view.unmount();
    else if (reason==='brand') view.rerender(<AnfBrowserComparison {...props} scope={{...scope,brand_id:'other'}}/>);
    else if (reason==='preview') view.rerender(<AnfBrowserComparison {...props} preview={{...preview,preview_sha256:'c'.repeat(64)}}/>);
    else act(()=>{window.dispatchEvent(new Event(reason));});
    receive('READY',ping,{version:'0.2.4'});
    await flush();
    expect(fetcher).not.toHaveBeenCalled();
    expect(props.onRunning).toHaveBeenLastCalledWith(false);
  });

it('接单凭据只从 claim 响应传给执行页，不从 get 或 list 透出',async()=>{
  const claim_id='c'.repeat(32);
  fetcher.mockResolvedValueOnce(response({...running,claim_id})).mockResolvedValueOnce(response({...running,claim_id}))
    .mockResolvedValueOnce(response({jobs:[{...running,claim_id}]}));
  expect((await jobRequest('ANF','claim',{...binding,claim_id},signal())).claim_id).toEqual(claim_id);
  expect((await jobRequest('ANF','get',binding,signal())).claim_id).toBeUndefined();
  expect((await listJobs('ANF',signal()))[0].claim_id).toBeUndefined();
});

it('HCO 工作台真实条数、等待登录、完成和失败分开显示，点击后才读取商品差异', async () => {
  const hco = {...completed,brand:'HCO'};
  const rows=[hco,{...running,preparation_id:'p2',brand:'HCO'},{...running,preparation_id:'p3',brand:'HCO',
    stage:'LOGIN_REQUIRED',read:0,total:0},{...queued,stage:'FAILED',status:'FAILED',brand:'HCO',preparation_id:'p4'}];
  fetcher.mockResolvedValueOnce(response({jobs:rows})).mockResolvedValueOnce(response({...hco,
    result:{...result,sheets:[{...sheet,status:'MISMATCH',matched_count:1,missing_in_activity:['0004','0005'],
      extra_in_activity:['0001','0003']}]}}));
  render(<AnfJobHistory brand="HCO"/>);
  const bar = await screen.findByRole('progressbar',{name:'Pioneer 商品读取进度'}) as HTMLProgressElement;
  expect(bar.value).toBe(100);
  expect(bar.max).toBe(8137);
  expect(screen.getByText('核对未完成')).toBeTruthy();
  expect(screen.getByText('等待登录 Pioneer')).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toContain('shop_id=HCO0S01');
  expect(fetcher.mock.calls[0][1].headers.get('X-Anf-Job')).toBe('list');
  fireEvent.click(screen.getByRole('button',{name:'查看结果'}));
  fireEvent.click(await screen.findByText('活动缺少 2 件'));
  fireEvent.click(screen.getByText('本次范围未列 2 件'));
  expect(screen.getByRole('region',{name:'活动缺少'}).textContent).toBe('0004\n0005');
  expect(screen.getByRole('region',{name:'本次范围未列'}).textContent).toBe('0001\n0003');
  act(()=>{ window.dispatchEvent(new Event('portal-auth-expired')); });
  expect(screen.queryByText('活动缺少 2 件')).toBeNull();
});

it.each([{brand:'HCO'},{activity_id:'P7'},{total:0},{stage:'READ'},{preparation_id:'other'},
  {preview_sha256:'c'.repeat(64)},{read:2},{status:'RUNNING'}])('拒绝错店、错任务或进度不完整 %j',async patch=>{
  fetcher.mockResolvedValueOnce(response({...completed,result,...patch}));
  await expect(jobRequest('ANF','get',binding,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
});

it.each([{official:true},{label_status:'CHECKED'},{total:9},{activity_id:'P7'},{preview_sha256:'c'.repeat(64)},
  {sheets:[]},{sheets:[{...sheet,matched_count:0}]},{sheets:[{...sheet,status:'MISMATCH'}]},
  {sheets:[{...sheet,missing_in_activity:['0001']}]}])('拒绝未经核实的商品结果 %j', async patch=>{
  fetcher.mockResolvedValueOnce(response({...completed,result:{...result,...patch}}));
  await expect(jobRequest('ANF','get',binding,signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
});

it('明确拒绝建单且查无记录时解除提交占用',async()=>{
  fetcher.mockResolvedValueOnce(response({detail:'INVALID_BROWSER_JOB'},422))
    .mockResolvedValueOnce(response({detail:'BROWSER_JOB_NOT_FOUND'},404));
  render(<AnfBrowserComparison {...props}/>);
  fireEvent.click(button());
  receive('READY',sent('PING'),{version:'0.2.4'});
  await flush();
  expect(screen.getByText(/任务未创建/)).toBeTruthy();
  expect(button().disabled).toBe(false);
  expect(props.onRunning).toHaveBeenLastCalledWith(false);
  expect(props.onSubmitted).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.map(([,init])=>init.method)).toEqual(['POST','GET']);
});

it.each([0,503,409])('建单结果不确定或查询返回通用 404 时不允许再次 POST %i',async status=>{
  if (status) fetcher.mockResolvedValueOnce(response({detail:'CONFLICT'},status));
  else fetcher.mockRejectedValueOnce(new TypeError('lost response'));
  fetcher.mockResolvedValueOnce(response({detail:status===409?'NOT_FOUND':'BROWSER_JOB_NOT_FOUND'},404))
    .mockResolvedValueOnce(response({detail:'BROWSER_JOB_NOT_FOUND'},404));
  render(<AnfBrowserComparison {...props}/>);
  fireEvent.click(button());
  receive('READY',sent('PING'),{version:'0.2.4'});
  await flush();
  fireEvent.click(screen.getByRole('button',{name:'查回并连接原任务'}));
  receive('READY',sent('PING'),{version:'0.2.4'});
  await flush();
  expect(fetcher.mock.calls.map(([,init])=>init.method)).toEqual(['POST','GET','GET']);
  expect(props.onRunning).toHaveBeenLastCalledWith(status!==409);
  expect(props.onSubmitted).not.toHaveBeenCalled();
});

it('领取回执丢失时 GET 仅凭本次领取编号查回，普通查询不携带，格式异常直接拒绝',async()=>{
  const claim_id='c'.repeat(32);
  fetcher.mockResolvedValueOnce(response(running)).mockResolvedValueOnce(response(running));
  await jobRequest('ANF','get',{...binding,claim_id},signal());
  await jobRequest('ANF','get',binding,signal());
  await expect(jobRequest('ANF','get',{...binding,claim_id:'bad'},signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0][1].headers.get('X-Anf-Claim')).toBe(claim_id);
  expect(fetcher.mock.calls[1][1].headers.get('X-Anf-Claim')).toBeNull();
  fetcher.mockResolvedValueOnce(response({...running,claim_id:'d'.repeat(32)}));
  await expect(jobRequest('ANF','claim',{...binding,claim_id},signal())).rejects.toMatchObject({code:'INVALID_RESPONSE'});
});

it('旧插件核对中断只通知原任务处理，不再次建单',async()=>{
  fetcher.mockResolvedValueOnce(response(queued)).mockResolvedValueOnce(response({...queued,stage:'FAILED',status:'FAILED'}));
  const onFailed=vi.fn();
  render(<AnfBrowserComparison {...props} onFailed={onFailed}/>);
  receive('JOB_ACK',await start(),{ok:true});
  await flush();
  expect(onFailed).toHaveBeenCalledWith(expect.stringContaining('商品核对已中断'));
  expect(props.onSubmitted).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.map(([,init])=>init.method)).toEqual(['POST','GET']);
});

const simpleSheet = {name:'原表',valid:true,fields:{},headers:[],estimated_rows:3,error:null,
  price_flag_options:[{value:'RL',count:3}]};
function browserUpload(sheets: typeof simpleSheet[]) {
  vi.spyOn(anf,'prepareAnfWorkbook').mockResolvedValue({...preview,sheets});
  vi.spyOn(anf,'previewAnfWorkbook').mockResolvedValue(preview);
  vi.spyOn(starts,'reviewComputers').mockResolvedValue([]);
  render(<AnfReviewPreparation device="browser" scope={scope} taskName="活动复查" plannedTime={null}
    onSubmitted={props.onSubmitted} onBack={vi.fn()} onDenied={props.onDenied}/>);
  fireEvent.change(screen.getByLabelText('Excel 原表'), {target:{files:[new File(['fixture'], 'fixture.xlsx')]}});
}
it.each([true,false])('单表上传即预览本品牌全量，不自动套用 RL（有价格标记 %s）',async hasPriceFlag=>{
  browserUpload([hasPriceFlag ? simpleSheet : {...simpleSheet,price_flag_options:[]}]);
  await screen.findByText(/已选 原表/);
  expect(anf.previewAnfWorkbook).toHaveBeenCalledWith(scope,expect.any(File),
    expect.objectContaining({sheets:['原表'],filters:[{sheet_name:'原表',price_flags:[],columns:[]}]}),
    expect.any(AbortSignal),preparation,undefined);
  expect(screen.queryByRole('button',{name:'创建商品核对任务'})).toBeNull();
  const submit=screen.getByRole('button',{name:'确认原表并创建任务'}) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('活动编号'),{target:{value:' p33659 '}});
  expect(submit.disabled).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
  expect(starts.reviewComputers).not.toHaveBeenCalled();
});
for(const sheets of [[simpleSheet,{...simpleSheet,name:'另一表'}],
  [{...simpleSheet,price_flag_options:[...simpleSheet.price_flag_options,{value:'OTHER',count:2}]}]]) {
  it('多工作表或多价格标记时不默认代选 '+sheets.length,async()=>{
    browserUpload(sheets);
    expect((await screen.findByRole('checkbox',{name:'原表'}) as HTMLInputElement).checked).toBe(false);
    expect(anf.previewAnfWorkbook).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
}
