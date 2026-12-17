import React from 'react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {jobRequest, listJobs, type Job} from '../api/anfBrowserJobs';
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
const operations = () => vi.mocked(jobRequest).mock.calls.map(call => call[1]);
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', {name}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(window, 'open').mockImplementation(() => null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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

it('只展示真实时间、标签和共同商品，叠加及标签有效期待确认', async () => {
  const review = {activity, elapsed_ms: 12345, list_total: 5, label_validity: 'UNCONFIRMED' as const,
    overlaps: [{...activity, id: 'P2', all_products: true, shared_count: 2,
      same_label: true, rule_status: 'REVIEW_REQUIRED' as const}]};
  vi.mocked(listJobs).mockResolvedValue([complete]);
  vi.mocked(jobRequest).mockResolvedValueOnce({...complete, result:{sheets:[sheet], total:2, review}});
  render(<AnfJobHistory brand="HCO"/>);
  await click('查看结果');
  expect(await screen.findByText(/耗时 12.345 秒/)).toBeTruthy();
  expect(screen.getByText('P2')).toBeTruthy();
  expect(screen.getByText(/未包含尚未开始的活动/)).toBeTruthy();
  expect(screen.getByText(/共同商品 2 件.*与目标相同/)).toBeTruthy();
  expect(screen.getByText(/有效期待确认.*叠加待确认/)).toBeTruthy();
  expect(screen.getByText(/原表有，活动缺少 1 件/)).toBeTruthy();
  expect(screen.queryByText(/确认冲突|核对通过|未核对标签/)).toBeNull();
  expect(screen.getByText('商品有差异').getAttribute('data-tone')).toBe('amber');
  await click('收起结果');
  expect(screen.getByText('商品有差异')).toBeTruthy();
  await waitFor(() => expect(screen.queryByText('P2')).toBeNull());
});

it('旧结果不补造标签、活动范围和耗时', () => {
  render(<JobResult job={{...complete, result:{total:2, sheets:[sheet]}}}/>);
  expect(screen.getByText(/仅核对商品编号/)).toBeTruthy();
  expect(screen.queryByText(/耗时/)).toBeNull();
});
