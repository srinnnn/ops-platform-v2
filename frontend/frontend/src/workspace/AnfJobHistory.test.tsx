import React from 'react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {jobRequest, listJobs, type Job} from '../api/anfBrowserJobs';
import type {BrowserReview, PeriodCheck} from '../api/anfBrowserComparison';
import {reconnect} from './AnfBrowserComparison';
import AnfJobHistory, {JobResult} from './AnfJobHistory';

vi.mock('../api/anfBrowserJobs', () => ({jobRequest: vi.fn(), listJobs: vi.fn()}));
vi.mock('./AnfBrowserComparison', () => ({reconnect: vi.fn()}));

const queued: Job = {brand: 'HCO', activity_id: 'P1', task_name: '合成任务', preparation_id: 'prep',
  preview_sha256: 'b'.repeat(64), status: 'QUEUED', stage: 'QUEUED', read: 0, total: 0};
const running: Job = {...queued, status: 'RUNNING', stage: 'READ', read: 100, total: 101};
const cancelled: Job = {...running, status: 'CANCELLED', stage: 'CANCELLED'};
const failed: Job = {...running, status: 'FAILED', stage: 'FAILED'};
const complete: Job = {...queued, status: 'COMPLETED', stage: 'COMPLETED', read: 2, total: 2};
const activity = {id: 'P1', start: '2028-02-29 00:00:00', end: '2028-02-29 23:59:59',
  label: '示例活动', sharable: true, shareType: 'PRICE', kind: 1, all_products: false};
const sheet = {sheet_name: '工作表', status: 'MISMATCH' as const, file_unique_count: 2, backend_unique_count: 2,
  matched_count: 1, missing_in_activity: ['A'], extra_in_activity: ['B']};
const same = {...sheet, sheet_name: '相同表', status: 'MATCH' as const,
  matched_count: 2, missing_in_activity: [], extra_in_activity: []};
const peer = {...activity, id: 'P2', start: activity.end, end: '2028-03-01 12:00:00',
  label: '其他力度', same_label: false, shared_count: 2, rule_status: 'REVIEW_REQUIRED' as const};
const check = {pending_ids: ['P3', 'P4'], matches: [
  {id: peer.id, start: activity.end, end: activity.end, codes: ['B', 'C']}]};
const checked = {activity, elapsed_ms: 100, list_total: 5, label_validity: 'UNCONFIRMED' as const,
  overlaps: [peer, {...peer, id: 'P5', shared_count: 0}], duplicate_check: check};
const operations = () => vi.mocked(jobRequest).mock.calls.map(call => call[1]);
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', {name}));
function openEvidence() {
  const summary = screen.getByText('核对明细');
  const details = summary.closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  return within(details);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(window, 'open').mockImplementation(() => null);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('真实列表只有摘要时，进入可视范围就从原任务读取差异，无需先点查看', async () => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: {isIntersecting: boolean}[]) => void) {}
    observe() { this.callback([{isIntersecting: true}]); }
    disconnect() {}
  });
  vi.mocked(listJobs).mockResolvedValue([complete]);
  vi.mocked(jobRequest).mockResolvedValue({...complete, result:{sheets:[sheet],total:2}});
  render(<AnfJobHistory brand="HCO"/>);
  expect(await screen.findByText(/活动缺少 1 件/)).toBeTruthy();
  expect(operations()).toEqual(['get']);
  expect(screen.queryByText('核对明细')).toBeNull();
});

it('正式任务已经派发但尚未接单时可取消，必须再次确认，不能另建或重连',async()=>{
  const linked={...queued,execution_id:'only-execution'};
  vi.mocked(listJobs).mockResolvedValueOnce([linked]).mockResolvedValue([{...cancelled,execution_id:linked.execution_id}]);
  vi.mocked(jobRequest).mockResolvedValue({...cancelled,execution_id:linked.execution_id});
  render(<AnfJobHistory brand="HCO"/>);
  await click('取消任务');
  expect(screen.queryByText('连接原任务')).toBeNull();
  expect(jobRequest).not.toHaveBeenCalled();
  await click('确认取消');
  await waitFor(()=>expect(operations()).toEqual(['cancel']));
  expect(jobRequest).toHaveBeenCalledWith('HCO','cancel',linked,expect.any(AbortSignal));
});

it('取消需确认，回执丢失仅查询原任务并保留最后进度', async () => {
  vi.mocked(listJobs).mockResolvedValueOnce([running]).mockResolvedValue([cancelled]);
  vi.mocked(jobRequest).mockRejectedValueOnce(Error()).mockResolvedValueOnce(cancelled);
  render(<AnfJobHistory brand="HCO"/>);
  await click('取消任务');
  await click('保留任务');
  expect(operations()).toEqual([]);
  await click('取消任务');
  await click('确认取消');
  expect(await screen.findByText('已取消')).toBeTruthy();
  expect(screen.getByText('已读取 100 / 101 条')).toBeTruthy();
  expect(operations()).toEqual(['cancel', 'get']);
  expect(reconnect).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', {name:'恢复原任务'})).toBeNull();
});

it('恢复沿用原任务，在确认等待接单后连接，禁止重复提交或打开新页面', async () => {
  vi.mocked(listJobs).mockResolvedValueOnce([failed]).mockResolvedValue([running]);
  vi.mocked(jobRequest).mockResolvedValueOnce(queued);
  vi.mocked(reconnect).mockResolvedValueOnce(true);
  render(<AnfJobHistory brand="HCO"/>);
  expect(await screen.findByText(/重新核对全部商品/)).toBeTruthy();
  await click('恢复原任务');
  expect(await screen.findByText('正在读取活动商品')).toBeTruthy();
  expect(operations()).toEqual(['resume']);
  expect(reconnect).toHaveBeenCalledWith(queued, expect.any(AbortSignal));
  expect(window.open).not.toHaveBeenCalled();
  expect(screen.queryByText(/进度页/)).toBeNull();
});

it('恢复和读回均中断时只允许再次查询，不重新提交恢复', async () => {
  vi.mocked(listJobs).mockResolvedValueOnce([failed]).mockResolvedValue([queued]);
  vi.mocked(jobRequest).mockRejectedValueOnce(Error()).mockRejectedValueOnce(Error()).mockResolvedValueOnce(queued);
  vi.mocked(reconnect).mockResolvedValueOnce(false);
  render(<AnfJobHistory brand="HCO"/>);
  await click('恢复原任务');
  expect(await screen.findByText(/结果待确认/)).toBeTruthy();
  expect(screen.queryByRole('button', {name:'恢复原任务'})).toBeNull();
  expect(reconnect).not.toHaveBeenCalled();
  await click('核实原任务');
  expect(await screen.findByText(/暂未连接插件/)).toBeTruthy();
  expect(operations()).toEqual(['resume','get','get']);
  expect(reconnect).toHaveBeenCalledTimes(1);
});

it('读回已在执行的任务不再次接单', async () => {
  vi.mocked(listJobs).mockResolvedValueOnce([failed]).mockResolvedValue([running]);
  vi.mocked(jobRequest).mockRejectedValueOnce(Error()).mockResolvedValueOnce(running);
  render(<AnfJobHistory brand="HCO"/>);
  await click('恢复原任务');
  expect(await screen.findByText('正在读取活动商品')).toBeTruthy();
  expect(operations()).toEqual(['resume','get']);
  expect(reconnect).not.toHaveBeenCalled();
});

it('旧版只查生效中活动，保留时间、标签和共同商品，不推断重复促销或实际叠加', async () => {
  const review = {activity, elapsed_ms: 12345, list_total: 5, label_validity: 'UNCONFIRMED' as const,
    overlaps: [{...activity, id: 'P2', all_products: true, shared_count: 2,
      same_label: true, rule_status: 'REVIEW_REQUIRED' as const}]};
  vi.mocked(listJobs).mockResolvedValue([complete]);
  vi.mocked(jobRequest).mockResolvedValueOnce({...complete, result:{sheets:[sheet], total:2, review}});
  render(<AnfJobHistory brand="HCO"/>);
  await click('查看结果');
  expect(await screen.findByText('重复促销待核实')).toBeTruthy();
  expect(screen.getByText('活动缺少 1 件')).toBeTruthy();
  expect(screen.getByText('本次范围未列 1 件')).toBeTruthy();
  const evidence = openEvidence();
  expect(evidence.getByText(/耗时 12.345 秒/)).toBeTruthy();
  expect(evidence.getByText('P2')).toBeTruthy();
  expect(evidence.getByText(/未包含尚未开始的活动/)).toBeTruthy();
  expect(evidence.getByText(/共同商品 2 件.*与目标相同.*适用全部商品/)).toBeTruthy();
  expect(evidence.getByText(/有效期待确认.*实际结算优惠待确认/)).toBeTruthy();
  expect(screen.queryByText(/确认冲突|核对通过|重复促销风险|未发现同类重复促销/)).toBeNull();
  await click('收起结果');
  expect(screen.getByText('重复促销待核实').getAttribute('data-tone')).toBe('amber');
  expect(screen.getByText('活动缺少 1 件 · 本次范围未列 1 件')).toBeTruthy();
  await waitFor(() => expect(screen.queryByText('P2')).toBeNull());
});

it.each(['ANF', 'HCO'] as const)('%s 的原列表与报告同时保留重复风险、待核实活动和商品差异', async brand => {
  vi.mocked(listJobs).mockResolvedValue([{...complete, brand}]);
  vi.mocked(jobRequest).mockResolvedValueOnce({...complete, brand, result:{sheets:[sheet], total:2, review:checked}});
  render(<AnfJobHistory brand={brand}/>);
  expect(await screen.findByText('待查看结论')).toBeTruthy();
  await click('查看结果');
  expect(await screen.findByText('同类优惠 · 与 1 个同期活动有共同商品，请确认是否应同时参加。另有 2 个活动待核实')).toBeTruthy();
  expect(screen.queryByText('同类促销重复风险')).toBeNull();
  expect(screen.queryByText(/活动缺少 1 件 · 本次范围未列/)).toBeNull();
  fireEvent.click(screen.getByText('活动缺少 1 件'));
  expect(screen.getByRole('region', {name:'活动缺少'}).textContent).toBe('A');
  fireEvent.click(screen.getByText('本次范围未列 1 件'));
  expect(screen.getByRole('region', {name:'本次范围未列'}).textContent).toBe('B');
  const evidence = openEvidence();
  expect(evidence.getByText(/仅核对同店同类优惠（含未开始的活动），未核对不同类型的优惠/)).toBeTruthy();
  expect(evidence.getByText(/2 个活动待核实（P3、P4）/)).toBeTruthy();
  expect(evidence.getByText(/P1 · 活动时间（北京时间）/)).toBeTruthy();
  expect(evidence.getByText('P2')).toBeTruthy();
  expect(evidence.getByText('重叠时段 2028-02-29 23:59:59 至 2028-02-29 23:59:59')).toBeTruthy();
  expect(evidence.getByText(/共同商品 0 件/)).toBeTruthy();
  expect(evidence.getByText(/独立有效期待确认.*实际结算优惠待确认/)).toBeTruthy();
  expect(screen.queryByText(/未发现同类重复促销|未包含尚未开始|核对通过|已叠加/)).toBeNull();
  const details = evidence.getByText('共同商品 2 件');
  expect(details.getAttribute('aria-label')).toBe('P2 共同商品 2 件，查看全部编号');
  fireEvent.click(details);
  expect(screen.getByRole('region', {name:'P2 共同商品'}).textContent).toBe('B\nC');
  await click('收起结果');
  expect(screen.getByText('同类促销重复风险').getAttribute('data-tone')).toBe('amber');
  expect(screen.getByText('另有 2 个活动待核实 · 活动缺少 1 件 · 本次范围未列 1 件')).toBeTruthy();
  expect(screen.queryByText('P2')).toBeNull();
  expect(operations()).toEqual(['get']);
  expect(window.open).not.toHaveBeenCalled();
});

it.each(['ANF', 'HCO'] as const)('%s 在原入口同时标出跨类和同类活动，不把商品重合当成已叠加', async brand => {
  const discount = {kind: 2, offer: '满 2 件打 7.5 折'};
  const reduction = {kind: 0, offer: '满 600 元减 120 元'};
  const target = {...(brand === 'ANF' ? discount : reduction), phase: '生效中' as const};
  const other = {...(brand === 'ANF' ? reduction : discount), phase: '待生效' as const};
  const pairs = '折扣＋满减、' + (brand === 'ANF' ? '折扣＋折扣' : '满减＋满减');
  const review = {...checked, checked_at: '2028-02-29 10:00:00', item_activity: true, activity: {...activity, ...target},
    overlaps: [{...peer, ...other}, {...peer, id: 'P6', kind: target.kind, phase: '审核中' as const}],
    duplicate_check: {...check, matches: [...check.matches, {...check.matches[0], id:'P6'}]}};
  const receipt = {...complete, brand, result:{sheets:[sheet], total:2, review}};
  vi.mocked(listJobs).mockResolvedValue([receipt]);
  vi.mocked(jobRequest).mockResolvedValueOnce(receipt);
  render(<AnfJobHistory brand={brand}/>);
  expect((await screen.findByText('同期多活动待确认')).getAttribute('data-tone')).toBe('amber');
  expect(screen.getByText(pairs + ' · 另有 2 个活动待核实 · 活动缺少 1 件 · 本次范围未列 1 件')).toBeTruthy();
  await click('查看结果');
  expect(await screen.findByText(pairs + ' · 与 2 个同期活动有共同商品，请确认是否应同时参加。另有 2 个活动待核实')).toBeTruthy();
  expect(screen.getByText('活动缺少 1 件')).toBeTruthy();
  expect(screen.getByText('本次范围未列 1 件')).toBeTruthy();
  const evidence = openEvidence();
  expect(evidence.getByText(/核对时间（北京时间）2028-02-29 10:00:00 · 同店折扣和满减/)).toBeTruthy();
  expect(evidence.getByText(/2 个活动待核实（P3、P4）.*Pioneer/)).toBeTruthy();
  expect(evidence.getByText('满减 · 满 600 元减 120 元')).toBeTruthy();
  expect(evidence.getByText('折扣 · 满 2 件打 7.5 折')).toBeTruthy();
  expect(evidence.getByText(/活动时间 2028-02-29 00:00:00 至 2028-02-29 23:59:59/)).toBeTruthy();
  expect(evidence.getByText(/优惠券能否叠加待核实/)).toBeTruthy();
  const [cross, sameKind] = evidence.getAllByRole('listitem');
  expect(cross.textContent).toContain('P2 · 折扣＋满减 · ' + other.phase);
  expect(cross.textContent).toContain('活动时间 ' + peer.start + ' 至 ' + peer.end);
  expect(cross.textContent).toContain('重叠时段 ' + activity.end + ' 至 ' + activity.end);
  expect(sameKind.textContent).toContain('P6 · ' + pairs.split('、')[1] + ' · 审核中');
  expect(sameKind.textContent).toContain('优惠条件待核实');
  fireEvent.click(evidence.getByLabelText('P2 共同商品 2 件，查看全部编号'));
  expect(evidence.getByRole('region', {name:'P2 共同商品'}).textContent).toBe('B\nC');
  expect(screen.queryByText(/已叠加|已经同时参加|核对通过|未发现/)).toBeNull();
  expect(operations()).toEqual(['get']);
});

it('新版无同期活动也在明细保留优惠券和缺少的条件、状态，待核实时不显示无重合', () => {
  const review = {...checked, checked_at: activity.start, item_activity: true, activity: {...activity, kind: 0}, overlaps: [],
    duplicate_check: {matches: [], pending_ids: []}};
  const {rerender} = render(<JobResult job={{...complete, result:{total:2, sheets:[same], review}}}/>);
  expect(screen.getByText('未发现同期商品重合')).toBeTruthy();
  const evidence = openEvidence();
  expect(evidence.getByText(/状态待核实/)).toBeTruthy();
  expect(evidence.getByText(/优惠条件待核实/)).toBeTruthy();
  expect(evidence.getByText(/优惠券能否叠加待核实/)).toBeTruthy();
  rerender(<JobResult job={{...complete, result:{total:2, sheets:[same], review:{
    ...review, duplicate_check: {matches: [], pending_ids: ['P3']}}}}}/>);
  expect(screen.getByText('同期活动待核实 · 1 个活动')).toBeTruthy();
  expect(screen.queryByText(/未发现|已通过|已叠加/)).toBeNull();
});

it.each([[false, 0], [false, 2], [true, 3]] as const)('其他活动范围 %s 即使编号为 %s 也只展示同类核验', (item_activity, kind) => {
  const review = {...checked, checked_at: activity.start, item_activity, activity: {...activity, kind},
    overlaps: [{...peer, kind}]};
  render(<JobResult job={{...complete, result:{total:2, sheets:[same], review}}}/>);
  expect(screen.getByText(/同类优惠 · 与 1 个同期活动有共同商品/)).toBeTruthy();
  const evidence = openEvidence();
  expect(evidence.getByText(/同店同类优惠/)).toBeTruthy();
  expect(evidence.getByText(/同类优惠 · 状态待核实/)).toBeTruthy();
  expect(screen.queryByText(/折扣|满减|已叠加|未发现/)).toBeNull();
});

const allPromotions: BrowserReview = {...checked,checked_at:activity.start,item_activity:true,
  activity:{...activity,kind:2,sub_type:'ITEM_ACTIVITY',phase:'生效中'},
  overlaps:[],duplicate_check:{matches:[],pending_ids:[]}};

it.each([[0,'满减'],[2,'折扣'],[3,'满赠'],[11,'满送'],[9,'买免'],[17,'单品减'],[23,'第 N 件折扣']] as const)(
  '新版按已核实的商品促销类型 %s 展示%s，保留跨类核对范围', (kind,name) => {
    const review: BrowserReview = {...allPromotions,overlaps:[{...peer,kind,sub_type:'ITEM_ACTIVITY'}],
      duplicate_check:{matches:check.matches,pending_ids:[]}};
    render(<JobResult job={{...complete,result:{total:2,sheets:[same],review}}}/>);
    expect(screen.getByText('折扣＋'+name+' · 与 1 个同期活动有共同商品，请确认是否应同时参加')).toBeTruthy();
    const evidence=openEvidence();
    expect(evidence.getByText(/同店商品促销，含未开始的活动/)).toBeTruthy();
    expect(evidence.queryByText(/优惠券能否叠加待核实|独立有效期待确认|结算优惠待确认/)).toBeNull();
    expect(evidence.getByText(/未核验展示标签有效期和购物车实际优惠/)).toBeTruthy();
    expect(screen.queryByText(/已叠加|核对通过/)).toBeNull();
  });

it('未知优惠名称不猜，非商品类编号不借用满减折扣名称，时间和活动风险均保留', async () => {
  const review: BrowserReview = {...allPromotions,activity:{...allPromotions.activity,kind:5},
    overlaps:[{...peer,kind:0,sub_type:'BINDING_ACTIVITY'}], duplicate_check:check,
    period_check:[{value:'2/27–2/28',status:'MISMATCH',codes:['A','B']}]};
  const current={...complete,result:{total:2,sheets:[same],review}};
  vi.mocked(listJobs).mockResolvedValueOnce([current]);
  vi.mocked(jobRequest).mockResolvedValueOnce(current);
  render(<AnfJobHistory brand="HCO"/>);
  expect((await screen.findByText('同期多活动待确认')).getAttribute('data-tone')).toBe('amber');
  expect(screen.getByText(/促销时间不一致 2 款 · 多项商品促销 · 另有 2 个活动待核实/)).toBeTruthy();
  await click('查看结果');
  expect(await screen.findByText(/多项商品促销 · 与 1 个同期活动/)).toBeTruthy();
  expect(screen.getByText('促销时间不一致 2 款').className).toBe('anf-review-risk');
  const evidence=openEvidence();
  expect(evidence.getAllByText(/优惠类型待核实/)).toHaveLength(2);
  expect(screen.queryByText(/一口价|单品直降|折扣|满减|已叠加/)).toBeNull();
});

it('同款跨期在总计只计算一次，明细逐期保留原值、共同商品编号及北京时间',async()=>{
  const period_check: PeriodCheck[]=[
    {value:'2/29–2/29',status:'MATCH',codes:['A']},
    {value:'2/28–2/29',status:'MISMATCH',codes:['A']},
    {value:'2/27–2/29',status:'MISMATCH',codes:['A']},
    {value:'待定',status:'UNCONFIRMED',codes:['B']},
    {value:'',status:'NOT_PROVIDED',codes:['B']},
  ];
  const current={...complete,result:{total:2,sheets:[same],review:{...allPromotions,period_check}}};
  vi.mocked(listJobs).mockResolvedValueOnce([current]);
  vi.mocked(jobRequest).mockResolvedValueOnce(current);
  render(<AnfJobHistory brand="HCO"/>);
  expect((await screen.findByText('促销时间不一致')).getAttribute('data-tone')).toBe('amber');
  await click('查看结果');
  expect(await screen.findByText('促销时间不一致 1 款，待核实 1 款')).toBeTruthy();
  const evidence=openEvidence();
  expect(evidence.getByText(/原表促销生效时间按北京时间核对.*活动开始年（2028 年）/)).toBeTruthy();
  expect(evidence.getByText('Pioneer 活动时间 '+activity.start+' 至 '+activity.end)).toBeTruthy();
  const times=within(evidence.getByRole('list',{name:'原表促销生效时间'}));
  expect(times.getAllByRole('listitem')).toHaveLength(5);
  for (const group of period_check) {
    const date=group.value||'未填写';
    fireEvent.click(times.getByLabelText(date+' 参与商品 1 款，查看全部编号'));
    expect(times.getByRole('region',{name:date+' 参与商品'}).textContent).toBe(group.codes[0]);
  }
  expect(times.getByText('原表 未填写')).toBeTruthy();
  expect(screen.queryByText(/促销时间一致|核对通过/)).toBeNull();
});

it('促销时间只在共同商品全部一致时显示一致，无商品、无日期、无法识别和历史记录不显示通过',()=>{
  function detail(period_check?:PeriodCheck[]) {
    return <JobResult job={{...complete,result:{total:2,sheets:[same],review:{...allPromotions,period_check}}}}/>;
  }
  const codes=['A','B'];
  const {rerender}=render(detail());
  expect(screen.queryByText(/促销时间一致|促销时间未填写/)).toBeNull();
  rerender(detail([]));
  expect(screen.getByText('没有共同商品，未核对促销时间')).toBeTruthy();
  rerender(detail([{value:'',status:'NOT_PROVIDED',codes}]));
  expect(screen.getByText('未填写预期促销时间，已跳过 2 款').className).not.toBe('anf-review-risk');
  rerender(detail([{value:'',status:'NOT_PROVIDED',codes:['A','B']},{value:'2/29–2/29',status:'MATCH',codes:['A']}]));
  expect(screen.getByText('促销时间一致 1 款，未填写已跳过 1 款').className).not.toBe('anf-review-risk');
  rerender(detail([{value:'待通知',status:'UNCONFIRMED',codes}]));
  expect(screen.getByText('促销时间待核实 2 款').className).toBe('anf-review-risk');
  expect(screen.queryByText(/促销时间一致|核对通过/)).toBeNull();
  rerender(detail([{value:'2/29–2/29',status:'MATCH',codes}]));
  expect(screen.getByText('促销时间一致 · 2 款')).toBeTruthy();
});

it('列表同时保留多张原表的差异，商品一致也不把待核实活动标绿', async () => {
  const partial = {...checked, overlaps: [], duplicate_check: {pending_ids: ['P3'], matches: []}};
  const clear = {...partial, duplicate_check: {pending_ids: [], matches: []}};
  vi.mocked(listJobs).mockResolvedValue([
    {...complete, result: {total:2, sheets:[sheet, same], review: checked}},
    {...complete, preparation_id: 'prep2', result: {total:2, sheets:[same], review:partial}},
    {...complete, preparation_id: 'prep3', result: {total:2, sheets:[same], review:clear}},
    {...complete, preparation_id: 'prep4', result: {total:2, sheets:[sheet], review:clear}},
  ]);
  render(<AnfJobHistory brand="HCO"/>);
  expect(await screen.findByText('另有 2 个活动待核实 · 1 张工作表有商品差异')).toBeTruthy();
  expect(screen.getByText('同类促销重复风险').getAttribute('data-tone')).toBe('amber');
  expect(screen.getByText('同类促销待核实').getAttribute('data-tone')).toBe('amber');
  expect(screen.getByText('商品有差异').getAttribute('data-tone')).toBe('amber');
  expect(screen.getByText('未发现同类重复促销').getAttribute('data-tone')).toBe('neutral');
});

it('区分无风险、已核实部分没有共同商品、全部待核实，不替标签或结算下结论', () => {
  const renderResult = (pending_ids: string[], overlaps: typeof checked.overlaps) =>
    <JobResult job={{...complete, result:{total:2, sheets:[sheet], review: {
      ...checked, overlaps, duplicate_check: {pending_ids, matches: []}}}}}/>;
  const {rerender} = render(renderResult([], []));
  expect(screen.getByText('未发现同类重复促销')).toBeTruthy();
  expect(openEvidence().getByText(/独立有效期待确认/)).toBeTruthy();
  rerender(renderResult(['P3'], [checked.overlaps[1]]));
  expect(screen.getByText('同类促销待核实 · 1 个活动')).toBeTruthy();
  expect(screen.getByText('已核实的同期活动没有共同商品。')).toBeTruthy();
  expect(screen.getByText(/1 个活动待核实（P3）/)).toBeTruthy();
  expect(screen.queryByText(/未发现同类重复促销|重复促销风险/)).toBeNull();
  rerender(renderResult(['P3'], []));
  expect(screen.getByText('同类促销待核实 · 1 个活动')).toBeTruthy();
  expect(screen.queryByText(/未发现同类重复促销|共同商品|核对通过/)).toBeNull();
});

it('旧结果不补造标签、活动范围和耗时', () => {
  render(<JobResult job={{...complete, result:{total:2, sheets:[same]}}}/>);
  expect(screen.getByText('重复促销待核实')).toBeTruthy();
  expect(screen.getByText('商品编号一致')).toBeTruthy();
  expect(openEvidence().getByText(/仅核对商品编号/)).toBeTruthy();
  expect(screen.queryByText(/耗时|未发现同类重复促销|标签有效期|核对通过|活动缺少|本次范围未列/)).toBeNull();
});

it('同商品命中两个不同活动时按活动数提示，风险活动排在无共同商品的活动之前', () => {
  const review = {...checked, overlaps: [checked.overlaps[1], peer, {...peer, id:'P6'}],
    duplicate_check: {pending_ids: [], matches: [...check.matches, {...check.matches[0], id:'P6'}]}};
  render(<JobResult job={{...complete, result: {total:2, sheets:[same], review}}}/>);
  expect(screen.getByText('同类优惠 · 与 2 个同期活动有共同商品，请确认是否应同时参加')).toBeTruthy();
  expect(screen.getByText('商品编号一致')).toBeTruthy();
  expect(screen.queryByText(/个活动待核实|商品差异|活动缺少|本次范围未列|已叠加/)).toBeNull();
  const evidence = openEvidence();
  expect(evidence.getAllByRole('listitem').map(row => row.querySelector('strong')?.textContent)).toEqual(['P2','P6','P5']);
  for (const id of ['P2','P6']) {
    fireEvent.click(evidence.getByLabelText(id + ' 共同商品 2 件，查看全部编号'));
    expect(evidence.getByRole('region', {name:id + ' 共同商品'}).textContent).toBe('B\nC');
  }
});

it('按工作表直接查看缺少的编号，不汇总重复编号，不显示空方向和一致表', () => {
  const missing = {...sheet, sheet_name: '男装', file_unique_count: 3, matched_count: 2, extra_in_activity: []};
  const extra = {...sheet, sheet_name: '女装', file_unique_count: 1, missing_in_activity: []};
  const sheets = [same, missing, {...missing, sheet_name:'童装'}, extra];
  const review = {...checked, overlaps: [], duplicate_check: {pending_ids: [], matches: []}};
  render(<JobResult job={{...complete, result:{total:2, sheets, review}}}/>);
  expect(screen.getByText('未发现同类重复促销')).toBeTruthy();
  expect(screen.getAllByText('活动缺少 1 件')).toHaveLength(2);
  expect(screen.getByText('本次范围未列 1 件')).toBeTruthy();
  expect(screen.queryByText(/缺少 [02] 件|商品编号一致/)).toBeNull();
  const evidence = screen.getByText('核对明细').closest('details')!;
  expect(evidence.open).toBe(false);
  expect(within(evidence).getByText('相同表')).toBeTruthy();
  for (const [name, code] of [['男装 活动缺少','A'], ['童装 活动缺少','A'], ['女装 本次范围未列','B']]) {
    const summary = screen.getByLabelText(name + ' 1 件，查看全部编号');
    expect(evidence.contains(summary)).toBe(false);
    fireEvent.click(summary);
    expect(screen.getByRole('region', {name}).textContent).toBe(code);
  }
  expect(openEvidence().getByText('活动去重后 2 件商品')).toBeTruthy();
});

it('无差异且未发现同类重复促销时只显示两项结论，明细保留标签待确认和去重数', () => {
  const review = {...checked, overlaps: [], duplicate_check: {pending_ids: [], matches: []}};
  render(<JobResult job={{...complete, result:{total:2, sheets:[same], review}}}/>);
  expect(screen.getByText('未发现同类重复促销')).toBeTruthy();
  expect(screen.getByText('商品编号一致')).toBeTruthy();
  expect(screen.queryByText(/缺少|共同商品 0 件|核对通过/)).toBeNull();
  const evidence = openEvidence();
  expect(evidence.getByText(/标签的独立有效期待确认/)).toBeTruthy();
  expect(evidence.getByText(/本次范围去重后 2 件，与活动相同 2 件/)).toBeTruthy();
});
