import {createHash, webcrypto} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import EmployeeTaskDetail from '../../workspace/EmployeeTaskDetail';
import {defaultWorkbenchRegistrations, resolveLaunchRegistration} from '../../workspace/appRegistry';
import {AF_BRAND_ID, HCO_BRAND_ID, scopeFor} from './constants';
import {afHcoWorkbenchRegistrations} from './registration';
import CopyMissingCodesButton from './CopyMissingCodesButton';
import ReviewResult from './ReviewResult';
import {copyTextWithClipboard} from './missingCodes';

vi.mock('../../auth/AuthProvider.jsx', () => ({useAuth: () => ({user: {employee_id: 'owner', revision: 1, is_superadmin: false}})}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const scope = scopeFor(AF_BRAND_ID);
const row = {...scope, task_id: 't1', execution_id: 'e1', state: 'EXECUTION_COMPLETED', created_at: '2026-12-25'};
const sheet = {sheet_name: '冬季', status: 'MISMATCH', missing_in_activity: ['001', '002'], matched_count: 4};
const activity = {id: 'P9', end: '2026-12-22 23:59:59'};
const result = {activity_id: 'P9', total: 9, sheets: [sheet], review: {activity}};
function detail(actions = ['view','file.download'], state = row.state) {
  const app = {application_id: row.application_id, module_id: 'P4', name: '活动复查', active: true, actions, revision: 1};
  const brand = {brand_id: AF_BRAND_ID, name: 'AF', status: 'ACTIVE', access_epoch: 1, revision: 1};
  render(<EmployeeTaskDetail row={{...row, state}} apps={[app]} brands={[brand]} registrations={afHcoWorkbenchRegistrations}/>);
}

it('仅宿主显式标记深色时覆盖浅色工作台主题', () => {
  const reviewCss = readFileSync('src/brands/af-hco/af-hco-review.css', 'utf8');
  expect(reviewCss).not.toMatch(/prefers-color-scheme/i);
  const {container} = render(<div className="digital-workspace">
    <style>{reviewCss}</style><div className="af-review"/>
  </div>);
  const host = container.firstElementChild!;
  const panel = host.querySelector('.af-review')!;
  expect(getComputedStyle(panel).getPropertyValue('--dw-white')).toBe('');
  host.setAttribute('data-theme', 'dark');
  expect(getComputedStyle(panel).colorScheme).toBe('dark');
  host.removeAttribute('data-theme');
  host.classList.add('dark');
  expect(getComputedStyle(panel).getPropertyValue('--dw-white')).toBeTruthy();
});

it('只在两个品牌的指定应用启用，拒绝未授权详情', () => {
  expect(Object.isFrozen(afHcoWorkbenchRegistrations)).toBe(true);
  expect(defaultWorkbenchRegistrations).toEqual([]);
  for (const brandId of [AF_BRAND_ID, HCO_BRAND_ID, 'other']) {
    const launch = {brandId, applicationId: scope.application_id, moduleId: 'P4', entry: 'PAIRED_REVIEW'};
    expect(!!resolveLaunchRegistration(launch, afHcoWorkbenchRegistrations)).toBe(brandId !== 'other');
    expect(resolveLaunchRegistration({...launch, applicationId: 'other'}, afHcoWorkbenchRegistrations)).toBeNull();
  }
  const get = vi.spyOn(globalThis, 'fetch');
  detail([]);
  expect(screen.getByRole('alert').textContent).toContain('无权');
  expect(get).not.toHaveBeenCalled();
});

it('确认定时关闭时保留原预期、原截止时间和生效时间', () => {
  const {container} = render(<ReviewResult complete result={{review: {
    activity: {...activity, original_end: '2026-12-24 23:59:59', timing_end: activity.end, deadline_status: 'SCHEDULED_CLOSE_CONFIRMED'},
    period_check: [{value: '12/01-12/24', status: 'MISMATCH'}],
  }}}/>);
  expect(container.querySelector('s')?.textContent).toBe('2026-12-24 23:59:59');
  expect(screen.getByText(/定时关闭生效时间/).textContent).toContain(activity.end);
  expect(container.textContent).toContain('12/01-12/24');
  expect(container.textContent).toContain('有差异');
});

it.each([
  {activity: {...activity, deadline_status: 'UNCONFIRMED'}},
  {activity, deadline_review_status: 'UNCONFIRMED'},
  {activity, duplicate_check: {unconfirmed_deadline_ids: ['P9']}},
  {activity, overlaps: [{id: 'P9', deadline_status: 'UNCONFIRMED'}]},
])('待核实时不显示误导性结论 %j', review => {
  const {container} = render(<ReviewResult complete result={{review: {
    overlaps: [], period_check: [{value: '12/01-12/22', status: 'MATCH'}], ...review,
  }}}/>);
  expect(container.textContent).toContain('待核实');
  expect(container.textContent).not.toMatch(/一致|无重叠/);
  if (!('deadline_review_status' in review)) expect(container.textContent).toContain('P9');
});

it('历史旧字段仍显示原 end 与结论，缺少下载权限不能下载', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({...row, review_result: {activity, status: 'MATCH'}}));
  detail(['view']);
  expect(await screen.findByText(/原单结论 · 一致/)).toBeTruthy();
  expect(screen.getByText(/结束时间/).textContent).toContain(activity.end);
  expect(screen.getByRole<HTMLButtonElement>('button', {name: /下载/}).disabled).toBe(true);
});

it.each([true,false])('历史 products.sheets 清单核对实际数量，截断时禁止复制 %s', async truncated => {
  const legacySheet = {...sheet, missing_in_activity: {total: truncated ? 10 : 2, items: ['0002','0001'], truncated}};
  const legacy = {outcome: 'FAIL', complete: true,
    products: {complete: true, sheets_total: 1, truncated: false, sheets: [legacySheet]}};
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({...row, review_result: legacy}));
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', {clipboard: {writeText}});
  detail();
  const button = await screen.findByRole<HTMLButtonElement>('button', {name: /复制/});
  expect(button.disabled).toBe(truncated);
  fireEvent.click(button);
  if (truncated) {
    expect(screen.getByText(/清单已截断/)).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
  } else {
    await screen.findByText('已复制 2 个商品编号');
    expect(writeText).toHaveBeenCalledWith('0002\n0001');
  }
});

const legacy = {...row, execution_contract: 'af-hco-review-v1', state: 'INCOMPLETE'};
const job = {status: 'COMPLETED', read: 9, total: 9};
it('历史浏览器任务读完且列表已完成时，直接复制明细且不再请求网络', async () => {
  const get = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    ...legacy, browser_job: job, result, review_result: {total: 99},
  }));
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', {clipboard: {writeText}});
  detail();
  fireEvent.click(await screen.findByRole('button', {name: /复制/}));
  expect(await screen.findByText('已复制 2 个商品编号')).toBeTruthy();
  expect(writeText).toHaveBeenCalledExactlyOnceWith('001\n002');
  expect(get).toHaveBeenCalledOnce();
});

it.each([
  {state: 'CANCELLED'}, {state: 'FAILED'}, {browser_job: {...job, read: 8}},
  {browser_job: {...job, read: 0, total: 0}}, {browser_job: {...job, status: 'RUNNING'}},
  {state: 'COMPLETED', browser_job: {...job, read: 8}},
  {execution_contract: 'paired-review-v1'}, {execution_contract: undefined},
  {result: {...result, complete: false}}, {result: {...result, truncated: true}},
  {rowState: 'RUNNING'},
])('不足以证明历史浏览器任务完整时禁止复制 %j', async ({rowState, ...changes}) => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({...legacy, browser_job: job, result, ...changes}));
  detail(undefined, rowState);
  expect((await screen.findByRole<HTMLButtonElement>('button', {name: /复制/})).disabled).toBe(true);
});

it.each([true, false, undefined])('桌面归档中优先展示复查明细，仅明确完整时允许复制 %s', async complete => {
  const products = {complete: true, truncated: false, sheets_total: 1, sheets: [sheet]};
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    ...legacy, state: 'ARCHIVE_PENDING', result: {complete: true}, review_result: {complete, products},
  }));
  detail();
  expect((await screen.findByRole<HTMLButtonElement>('button', {name: /复制/})).disabled).toBe(complete !== true);
});

it('清理后没有摘要也不回退显示任何明细', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    ...row, retention_state: 'DETAIL_PRUNED', result, review_result: result,
  }));
  detail();
  expect(await screen.findByText(/180 天/)).toBeTruthy();
  expect(screen.queryByText(/冬季/)).toBeNull();
  expect(screen.queryByRole('button', {name: /复制/})).toBeNull();
});

it('已清理记录显示永久统计，不请求原表', async () => {
  const get = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({...row, retention_state: 'DETAIL_PRUNED',
    summary: {activity, total: 42, sheets: [{...sheet, missing_in_activity: undefined, missing_count: 6}],
      overlap_count: 3, match_count: 2, unconfirmed_deadline_count: 1, period_status_counts: {MATCH: 3}}}));
  detail();
  expect(await screen.findByText(/活动商品 42 个/)).toBeTruthy();
  expect(screen.getByText(/商品重复 2 个活动/)).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('180 天');
  expect(screen.getByRole<HTMLButtonElement>('button', {name: /复制.*6 个/}).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', {name: /下载/}));
  expect(get).toHaveBeenCalledTimes(1);
});

it('原表 410 后保留统计并同步禁用下载和复制', async () => {
  const summary = {sheets: [{...sheet, missing_in_activity: undefined, missing_count: 2}]};
  const get = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({...row, result, summary}))
    .mockResolvedValueOnce(Response.json({detail: 'FILE_RETENTION_EXPIRED'}, {status: 410}));
  detail();
  fireEvent.click(await screen.findByRole('button', {name: /下载/}));
  expect((await screen.findByRole('status')).textContent).toContain('180 天');
  expect(screen.getByText(/匹配 4/)).toBeTruthy();
  expect(screen.getAllByRole<HTMLButtonElement>('button').every(b => b.disabled)).toBe(true);
  expect(get.mock.calls[1][0]).toContain('/tasks/t1/original?');
  expect(screen.queryByRole('alert')).toBeNull();
});

const original = {name: '原表.xlsx', size: 5, sha256: createHash('sha256').update('sheet').digest('hex')};
it.each([
  {original_file: original, files: [{...original, size: 1}], header: 'book.xlsx', expected: 'book.xlsx'},
  {files: [original], expected: original.name},
  {files: [{...original, name: undefined}], expected: 't1.xlsx'},
])('下载校验原单文件并按响应、归档、任务编号取名 $expected', async ({original_file, files, header, expected}) => {
  vi.stubGlobal('crypto', webcrypto);
  const headers = new Headers();
  if (header) headers.set('Content-Disposition', "attachment; filename*=UTF-8''" + header);
  const get = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    ...row, original_file, file_archive: {inputs: {files}},
  })).mockResolvedValueOnce(new Response('sheet', {headers}));
  let filename = '';
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function(this: HTMLAnchorElement) {
    filename = this.download;
  });
  vi.stubGlobal('URL', class extends URL {static createObjectURL() {return 'blob:test';} static revokeObjectURL() {}});
  detail();
  fireEvent.click(await screen.findByRole('button', {name: /下载/}));
  await vi.waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(filename).toBe(expected);
  expect(get.mock.calls[1][0]).toContain('shop_id=ANF0S01');
});

it.each([
  {files: [original], body: 'fake!'}, {files: [{...original, size: 6}]},
  {files: [{...original, sha256: undefined}]}, {files: [{...original, size: undefined}]},
  {files: []}, {files: [original, original]}, {files: [original], original_file: {...original, size: 0}},
])('拒绝内容不符、元数据不全或无法唯一确定的原表 %#', async ({files, body, original_file}) => {
  vi.stubGlobal('crypto', webcrypto);
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    ...legacy, original_file, file_archive: {inputs: {files}},
  })).mockResolvedValueOnce(new Response(body ?? 'sheet'));
  detail();
  fireEvent.click(await screen.findByRole('button', {name: /下载/}));
  expect((await screen.findByRole('alert')).textContent).toContain('原表完整性');
  expect(click).not.toHaveBeenCalled();
});

const coreFile = {...original, file_id: 'file-1', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'};
const authorization = {file_id: coreFile.file_id, authorization_id: 'auth-1'};
const pairedTask = {...row, execution_contract: 'paired-review-v1', original_file: coreFile};
function mockDownload(task: object) {
  vi.stubGlobal('crypto', webcrypto);
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('意外请求')).mockResolvedValueOnce(Response.json(task));
  return {fetch, click};
}

it.each([
  {...legacy, file_archive: {inputs: {files: [coreFile]}}},
  {...pairedTask, file_archive: {inputs: {files: [{...coreFile, file_id: 'other'}]}}},
])('$execution_contract 每次下载都按当前品牌重新授权并核验原表', async task => {
  const {fetch, click} = mockDownload(task);
  const create = vi.fn((_file: Blob) => 'blob:core');
  vi.stubGlobal('URL', class extends URL {static createObjectURL = create; static revokeObjectURL() {}});
  const path = '/api/core/v1/files/' + coreFile.file_id;
  detail();
  const button = await screen.findByRole<HTMLButtonElement>('button', {name: /下载/});
  const keys = new Set<string>();
  for (const n of [1, 2]) {
    const authorization_id = 'auth-' + n;
    fetch.mockResolvedValueOnce(Response.json({...authorization, authorization_id}, {status: 201}))
      .mockResolvedValueOnce(new Response('sheet', {headers: {'Content-Type': 'application/octet-stream'}}));
    fireEvent.click(button);
    await vi.waitFor(() => expect(click).toHaveBeenCalledTimes(n));
    expect(button.disabled).toBe(false);
    const [url, init] = fetch.mock.calls[2 * n - 1];
    expect(url).toBe(path + '/access-authorizations');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({brand_id: AF_BRAND_ID, operation: 'DOWNLOAD', reason: '活动复查原表下载'});
    const key = new Headers(init?.headers).get('Idempotency-Key');
    expect(key).toBeTruthy();
    keys.add(key!);
    expect(fetch.mock.calls[2 * n][0]).toBe(path + '/content?brand_id=' + AF_BRAND_ID + '&authorization_id=' + authorization_id);
    expect(create.mock.calls[n - 1][0].type).toBe(coreFile.mime);
  }
  expect(keys.size).toBe(2);
  expect(fetch).toHaveBeenCalledTimes(5);
});

it.each(['授权', '内容'])('Core %s返回 410 时显示保留提示并禁用下载和复制', async step => {
  const {fetch, click} = mockDownload({...pairedTask, result, summary: {sheets: [{...sheet, missing_count: 2}]}});
  if (step === '内容') fetch.mockResolvedValueOnce(Response.json(authorization, {status: 201}));
  fetch.mockResolvedValueOnce(Response.json({error: {code: 'FILE_RETENTION_EXPIRED'}}, {status: 410}));
  detail();
  fireEvent.click(await screen.findByRole('button', {name: /下载/}));
  expect((await screen.findByRole('status')).textContent).toContain('180 天');
  expect(screen.queryByRole('alert')).toBeNull();
  for (const name of [/下载/, /复制/]) expect(screen.getByRole<HTMLButtonElement>('button', {name}).disabled).toBe(true);
  expect(click).not.toHaveBeenCalled();
});

it.each(['', ' ', '../file', 'a/b'])('原表编号非法时不请求下载也不回退 %j', async file_id => {
  const {fetch, click} = mockDownload({...pairedTask, original_file: {...coreFile, file_id}});
  detail();
  fireEvent.click(await screen.findByRole('button', {name: /下载/}));
  expect((await screen.findByRole('alert')).textContent).toContain('不符');
  expect(fetch).toHaveBeenCalledOnce();
  expect(click).not.toHaveBeenCalled();
});

it.each([
  {auth: {...authorization, file_id: 'other'}, message: '不符'},
  {auth: {...authorization, authorization_id: '../auth'}, message: '不符'},
  {status: 401, message: '重新登录'},
  {status: 403, message: '品牌权限'},
  {body: 'fake!', message: '原表完整性'},
  {body: 'shorter', message: '原表完整性'},
])('拒绝 Core 授权异常或原表内容不符 %#', async ({auth, status, body, message}) => {
  const {fetch, click} = mockDownload(pairedTask);
  fetch.mockResolvedValueOnce(Response.json(auth ?? authorization, {status: status ?? 201}));
  if (body) fetch.mockResolvedValueOnce(new Response(body));
  detail();
  fireEvent.click(await screen.findByRole('button', {name: /下载/}));
  expect((await screen.findByRole('alert')).textContent).toContain(message);
  expect(fetch).toHaveBeenCalledTimes(body ? 3 : 2);
  expect(click).not.toHaveBeenCalled();
});

it('详情跨店铺响应不展示', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({...row, ...scopeFor(HCO_BRAND_ID), result}));
  detail();
  expect((await screen.findByRole('alert')).textContent).toContain('不符');
  expect(screen.queryByText(/冬季/)).toBeNull();
});

it('仅复制选中的工作表，保留 5005 个编号顺序和前导零，不请求网络', async () => {
  const codes = Array.from({length: 5005}, (_, i) => String(i).padStart(8, '0')).reverse();
  const writeText = vi.fn().mockResolvedValue(undefined);
  const get = vi.spyOn(globalThis, 'fetch');
  vi.stubGlobal('navigator', {clipboard: {writeText}});
  render(<ReviewResult complete result={{...result, sheets: [sheet, {...sheet, sheet_name: '春季', missing_in_activity: codes}]}}/>);
  fireEvent.click(within(screen.getByRole('region', {name: '春季'})).getByRole('button'));
  expect(await screen.findByText('已复制 5005 个商品编号')).toBeTruthy();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(codes.join('\n'));
  expect(get).not.toHaveBeenCalled();
});

it.each([
  [[], true, false, '', '无缺少商品'],
  [['01'], false, false, '', '结果未完整'],
  [['01'], true, true, '', '清单已截断'],
  [['01'], true, false, 'DETAIL_PRUNED', '180 天'],
] as const)('禁用残缺或不可用清单 %j', (codes, complete, truncated, retentionState, reason) => {
  const writeText = vi.fn();
  render(<CopyMissingCodesButton sheetName="冬季" missingCodes={codes} complete={complete}
    truncated={truncated} retentionState={retentionState} clipboard={{writeText}}/>);
  const button = screen.getByRole<HTMLButtonElement>('button');
  expect(button.disabled).toBe(true);
  expect(screen.getByText(new RegExp(reason))).toBeTruthy();
  fireEvent.click(button);
  expect(writeText).not.toHaveBeenCalled();
});

it('剪贴板不可用或被拒绝时只给出只读完整清单', async () => {
  vi.stubGlobal('navigator', {});
  expect((await copyTextWithClipboard('001')).ok).toBe(false);
  render(<CopyMissingCodesButton sheetName="冬季" complete missingCodes={['001','002']}
    clipboard={{writeText: vi.fn().mockRejectedValue(Error())}}/>);
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').readOnly).toBe(true);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('001\n002');
  expect(screen.queryByText(/已复制/)).toBeNull();
});
