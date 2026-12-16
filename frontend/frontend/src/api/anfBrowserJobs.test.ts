import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {jobRequest, listJobs} from './anfBrowserJobs';
import {readBrowserReview} from './anfBrowserComparison';

const binding = {activity_id: 'P1', preparation_id: 'draft', preview_sha256: 'a'.repeat(64)};
const job = {...binding, brand: 'HCO', task_name: '示例', status: 'COMPLETED', stage: 'COMPLETED', read: 2, total: 2};
const activity = {id: 'P1', start: '2028-02-29 00:00:00', end: '2028-02-29 23:59:59',
  label: '示例', sharable: true, shareType: 'PRICE', kind: 1, all_products: false};
const peer = {...activity, id: 'P2', start: activity.end, end: '2028-03-01 00:00:00',
  same_label: true, shared_count: 1, rule_status: 'REVIEW_REQUIRED'};
const review = {activity, list_total: 12, elapsed_ms: 80, overlaps: [peer], label_validity: 'UNCONFIRMED'};
const result = {...binding, label_status: 'NOT_CHECKED', official: false, total: 2,
  sheets: [{sheet_name: '工作表', status: 'MATCH', file_unique_count: 2, matched_count: 2,
    backend_unique_count: 2, backend_record_count: 2, missing_in_activity: [], extra_in_activity: []}]};
const signal = new AbortController().signal;
const fetchMock = vi.fn();
function reply(data: unknown) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(data)));
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock.mockReset());
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-ops-core-csrf=synthetic');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('读回完整复查证据并兼容仅核对商品的历史记录', async () => {
  reply({...job, result: {...result, review}});
  expect((await jobRequest('HCO', 'get', binding, signal)).result?.review).toEqual(review);
  reply({...job, result});
  expect((await jobRequest('HCO', 'get', binding, signal)).result).not.toHaveProperty('review');
});

it('空标签不视为同标签，支持无同期活动及全商品交集', () => {
  const blank = {...activity, label: ''};
  const other = {...peer, label: '', same_label: false, all_products: true, shared_count: 2};
  expect(readBrowserReview({...review, activity: blank, overlaps: [other]}, 'P1', 2).overlaps).toEqual([other]);
  expect(readBrowserReview({...review, list_total: 1, overlaps: []}, 'P1', 2).overlaps).toEqual([]);
});

it('拒绝异常复查结论、数量、日期和活动绑定，保留商品结果契约', async () => {
  for (const invalid of [
    {review: null}, {official: true}, {label_status: 'CONFIRMED'},
    ...[{activity: {...activity, id: 'P2'}}, {activity: {...activity, kind: '1'}},
      {activity: {...activity, end: '2028-02-30 12:00:00'}}, {activity: {...activity, sharable: 0}},
      {activity: {...activity, shareType: ''}}, {activity: {...activity, label: null}},
      {list_total: 1}, {list_total: 2.5}, {elapsed_ms: -1}, {elapsed_ms: '0'},
      {label_validity: 'CONFIRMED'}, {overlaps: [peer, peer]}, {overlaps: null},
    ].map(change => ({review: {...review, ...change}})),
    ...[{shared_count: -1}, {shared_count: 0.5}, {shared_count: 3}, {all_products: true},
      {id: 'P1'}, {id: ''}, {start: '2028-03-01 00:00:00'}, {end: '2028-02-29 00:00:00'},
      {rule_status: 'OK'}, {same_label: false}, {same_label: 'true'}
    ].map(change => ({review: {...review, overlaps: [{...peer, ...change}]}})),
  ]) {
    reply({...job, result: {...result, ...invalid}});
    await expect(jobRequest('HCO', 'get', binding, signal)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
  }
});

it('取消和恢复只提交原任务绑定，保留已取消进度，恢复后等待重新领取', async () => {
  const cancelled = {...job, status: 'CANCELLED', stage: 'CANCELLED', read: 1};
  const queued = {...job, status: 'QUEUED', stage: 'QUEUED', read: 0, total: 0};
  for (const [op, receipt] of [['cancel', cancelled], ['resume', queued]] as const) {
    reply(receipt);
    expect(await jobRequest('HCO', op, {...job, claim_id: 'ignored'}, signal)).toEqual(receipt);
    const [, options] = fetchMock.mock.calls.at(-1)!;
    expect(options.headers.get('X-Anf-Job')).toBe(op);
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual(binding);
  }
  reply({jobs: [cancelled, queued]});
  expect(await listJobs('HCO', signal)).toEqual([cancelled, queued]);
});

it('错误任务、未确认回执和错配状态不可作为取消或恢复成功', async () => {
  for (const status of ['cancel', 'resume'] as const) {
    for (const invalid of [
      {status: 'FAILED', stage: 'FAILED'}, {status: 'RUNNING', stage: 'CANCELLED'},
      {status: 'CANCELLED', stage: 'CANCELLED', activity_id: 'P2'},
      {status: 'CANCELLED', stage: 'CANCELLED', result},
      {status: 'QUEUED', stage: 'QUEUED'}, {status: 'CANCELLED', stage: 'READ'}
    ]) {
      reply({...job, ...invalid});
      await expect(jobRequest('HCO', status, binding, signal)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
    }
  }
});
