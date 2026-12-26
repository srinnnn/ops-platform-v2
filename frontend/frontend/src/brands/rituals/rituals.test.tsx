import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {RetentionExpiredError, RitualsReviewError, ritualsReviewApi, sha256Hex} from './api';
import {collectOriginal, describePauseMessage, ritualsRpc} from './collector';
import {channels, RITUALS_APPLICATION_ID, RITUALS_BRAND_ID, RITUALS_EXECUTION_CONTRACT, RITUALS_SHOP_ID} from './constants';
import {canCancelRitualsTask, isActiveRitualsTask, preparationKey, prepareOnce, resolveRitualsResumeAction} from './recovery';
import RitualsLaunchPanel from './RitualsLaunchPanel';
import RitualsResultView from './RitualsResultView';
import RitualsStandardForm from './RitualsStandardForm';
import {RitualsTaskRecord} from './RitualsTaskDetailPanel';
import {buildConfirmationReview, collectCandidates, formatMinorYuan, parseDecimalFen, validateBatchId, validatePdfs} from './standard';
import type {ConfirmationReview, ReviewDocument, RitualsTask, StandardRow} from './types';

const scope = {employee: 'employee', brandId: RITUALS_BRAND_ID};
const props: WorkbenchLaunchContext = {
  ...scope, isSuperadmin: false, taskName: '', entry: 'RITUALS_REVIEW', templateId: '',
  application: {module_id: 'P4', application_id: RITUALS_APPLICATION_ID, active: true,
    name: '上新核价', revision: 1, actions: ['view', 'execute', 'file.upload']},
  plannedTime: null, reminderTime: null, notify: false, sensitive: false,
};
const sha = '1'.repeat(64);
const row: StandardRow = {
  code: '123456', name: '沐浴露', specification: '100 ml', channels: [...channels], price_minor: 1005,
  currency: 'CNY', price_field: 'base_sale_price', confirmation_note: '已核对',
  source_regions: [{document_sha256: sha, page: 1, bbox: [0, 0, 1, 1], method: 'text', text: '123456 10.05'}],
};
const doc: ReviewDocument = {
  sha256: sha, name: 'launch.pdf', page_count: 2, selected_pages: [1, 2],
  page_reviews: [
    {page: 1, reasons: [], candidate_count: 1, image_count: 1, text_chars: 80},
    {page: 2, reasons: [], candidate_count: 0, image_count: 0, text_chars: 0},
  ],
  candidates: [{code: row.code, suggested_name: row.name, suggested_specification: row.specification,
    suggested_price_minor: row.price_minor, regions: row.source_regions}],
};
const review: ConfirmationReview = {
  batch_id: 'batch-1', documents: [sha], rows: [row], selected_pages: {[sha]: [1, 2]},
  page_reviews: {[sha]: [1, 2]}, scope_attested: {[sha]: true}, page_notes: {[sha]: {1: '已看图片', 2: '空白页'}},
  excluded_codes: {},
};
const config = {
  brand_id: scope.brandId, application_id: RITUALS_APPLICATION_ID, shop_id: RITUALS_SHOP_ID,
  execution_contract: RITUALS_EXECUTION_CONTRACT,
  channel_shops: {mini_program: '0'.repeat(4), wechat_shop: 'wx' + '0'.repeat(16)},
};
const prepared: RitualsTask = {
  ...config, employee_id: scope.employee, task_id: 't1', state: 'PREPARED', batch_id: review.batch_id,
  standard_sha256: sha, rows: [row], revision: 2, file_archive: {inputs: {state: 'VERIFIED'}},
};
const source = {file_id: 'original', name: 'launch.pdf', sha256: sha, size: 20};
const api = ritualsReviewApi(scope);
const key = preparationKey(scope);
const reply = (task: RitualsTask) => Response.json({task});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem(key);
});

describe('逐页与逐款复核', () => {
  it('按分解析，拒绝超限、非十进制、非法批次和超量文件', () => {
    expect(parseDecimalFen('0.29')).toBe(29);
    expect(parseDecimalFen('10000000000.00')).toBe(10 ** 12);
    for (const value of ['-1', '1e3', '1.', '0.001', ' 5', '10000000000.01']) expect(parseDecimalFen(value)).toBeNull();
    expect(formatMinorYuan(-9)).toBe('-0.09');
    expect(validateBatchId('甲'.repeat(160))).toBe('');
    for (const id of ['', '甲'.repeat(161), '批　次']) expect(validateBatchId(id)).toBeTruthy();
    const file = (size: number) => ({size: size * 1024 ** 2, name: 'launch.PDF'} as File);
    expect(validatePdfs([file(20), file(5)])).toBe('');
    for (const files of [[], [file(21)], [file(20), file(6)], Array(11).fill(file(1)), [new File(['x'], 'x.txt')]])
      expect(validatePdfs(files)).toBeTruthy();
  });

  it('按所选原件核对人工说明、逐款决定、来源及渠道', () => {
    const input = {
      batchId: review.batch_id, documents: [doc], selectedPages: review.selected_pages,
      reviewedPages: review.page_reviews, pageNotes: review.page_notes, scopeAttested: review.scope_attested,
      candidateCodes: [row.code], decisions: {[row.code]: {kind: 'include' as const, row}},
    };
    expect(buildConfirmationReview(input).review).toEqual(review);
    for (const patch of [{reviewedPages: {[sha]: [1]}}, {scopeAttested: {}}, {selectedPages: {[sha]: [2]}},
      {pageNotes: {[sha]: {1: '已看图片', 2: ' '}}}, {decisions: {}},
      {decisions: {[row.code]: {kind: 'exclude' as const, reason: ' '}}}])
      expect(buildConfirmationReview({...input, ...patch}).error).toBeTruthy();
    for (const patch of [{channels: []}, {price_minor: 1.2}, {source_regions: [{...row.source_regions[0], page: 3}]}])
      expect(buildConfirmationReview({...input, decisions: {[row.code]: {kind: 'include', row: {...row, ...patch}}}}).error).toBeTruthy();
    const conflict = {...doc.candidates![0], suggested_price_minor: 459};
    const combined = collectCandidates([doc, {...doc, candidates: [conflict]}]);
    expect(combined).toHaveLength(1);
    expect(combined[0].regions).toHaveLength(2);
    expect(combined[0].suggested_price_minor).toBeNull();
  });

  it('显示原图后才允许确认，切换页面和卸载时释放图片地址', async () => {
    const bytes = new TextEncoder().encode('%PDF-probe');
    const file = new File([bytes], doc.name);
    Object.defineProperty(file, 'arrayBuffer', {value: async () => bytes.buffer});
    const hash = await sha256Hex(bytes.buffer);
    const uploaded = {...doc, sha256: hash, candidates: [{...doc.candidates![0],
      regions: [{...row.source_regions[0], document_sha256: hash}]}]};
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn().mockReturnValueOnce('blob:one').mockReturnValueOnce('blob:two');
      static revokeObjectURL = revoke;
    });
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const form = init.body as FormData;
      if (url.endsWith('/pdf-inspections')) {
        expect(form.get('page_ranges')).toBe('{"0":"1-2"}');
        return Response.json({documents: [uploaded]});
      }
      expect(url).toContain('/pdf-page-render');
      return new Response('image', {headers: {'Content-Type': 'image/png'}});
    });
    vi.stubGlobal('fetch', fetch);
    const submit = vi.fn();
    const view = render(<RitualsStandardForm scope={scope} initialBatch="batch-1" busy={false} onPrepare={submit}/>);
    fireEvent.change(screen.getByLabelText('原始文件'), {target: {files: [file]}});
    fireEvent.change(screen.getByLabelText(/的页码/), {target: {value: '1-2'}});
    fireEvent.click(screen.getByText('预解析 PDF'));
    await screen.findByText('已核对并纳入');
    for (const n of [1, 2]) {
      fireEvent.click(screen.getByText(new RegExp('第 ' + n + ' 页 · 需说明')));
      const img = await screen.findByRole('img');
      const button = screen.getByText('标记本页已查看') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      fireEvent.load(img);
      expect(button.disabled).toBe(true);
      fireEvent.change(screen.getByLabelText(/人工核对说明/), {target: {value: '已复核原图'}});
      fireEvent.click(button);
    }
    expect(revoke).toHaveBeenCalledWith('blob:one');
    fireEvent.click(screen.getByLabelText(/已确认选全/));
    fireEvent.click(screen.getByLabelText('已核对并纳入'));
    fireEvent.click(screen.getByText('确认并冻结标准'));
    expect(submit).toHaveBeenCalledWith([file], expect.objectContaining({
      page_reviews: {[hash]: [1, 2]}, rows: [expect.objectContaining({channels: [...channels], price_minor: 1005})],
    }));
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:two');
  });
});

describe('在途原单保护和历史兼容', () => {
  it('只有新契约在途单占用入口，提交后禁止取消或续采', () => {
    for (const state of ['PREPARED', 'COLLECTING', 'PAUSED']) {
      const task = {...prepared, state};
      expect(isActiveRitualsTask(task)).toBe(true);
      expect(isActiveRitualsTask({...task, execution_contract: undefined})).toBe(false);
      expect(canCancelRitualsTask(task)).toBe(state !== 'COLLECTING');
      expect(canCancelRitualsTask({...task, capture_sha256: sha})).toBe(false);
      expect(resolveRitualsResumeAction({...task, result: {status: 'FAIL'}})).toBe('WAIT_COLLECTING');
    }
    for (const state of ['COMPLETED', 'INCOMPLETE', 'CANCELLED'])
      expect(resolveRitualsResumeAction({...prepared, state})).toBe('NONE');
  });

  it('冻结断网后重开只查同一编号，未找到也不释放，采集中只允许查原单', async () => {
    let saved = '', found = false;
    const task = {...prepared, state: 'COLLECTING'};
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        saved = new Headers(init.headers).get('Idempotency-Key')!;
        throw new TypeError('offline');
      }
      if (url.endsWith('/tasks')) return Response.json({items: []});
      expect(url).toContain('/preparations?idempotency_key=' + saved);
      return Response.json({found, task: found ? task : null});
    });
    vi.stubGlobal('fetch', fetch);
    await expect(prepareOnce(api, key, new AbortController().signal, [], review)).rejects.toThrow(/查询原单/);
    expect(saved).toBeTruthy();
    render(<RitualsLaunchPanel {...props}/>);
    fireEvent.click(await screen.findByText('查询原单'));
    await screen.findByText('查询原单');
    expect(localStorage.getItem(key)).toBe(saved);
    found = true;
    fireEvent.click(screen.getByText('查询原单'));
    await screen.findByText(/勿重新采集/);
    expect(localStorage.getItem(key)).toBeNull();
    expect(screen.queryByText('取消原单')).toBeNull();
    expect(screen.queryByLabelText('原始文件')).toBeNull();
    expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  });

  it('历史单仍可读取归档，不能阻塞新建', async () => {
    const legacy = {...prepared, execution_contract: undefined, file_archive: {inputs: {files: [source]}}};
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/tasks') ? Response.json({items: [legacy]}) : reply(legacy)));
    render(<RitualsLaunchPanel {...props}/>);
    await screen.findByLabelText('原始文件');
    fireEvent.click(screen.getByText(/历史核价记录/));
    fireEvent.change(screen.getByLabelText(/选择原单/), {target: {value: legacy.task_id}});
    await screen.findByText(/下载 launch.pdf/);
    expect(screen.queryByText('取消原单')).toBeNull();
  });

  it('在途单位于第二页时仍优先恢复，取消前若已开始采集则不发取消请求', async () => {
    let collecting = false;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      if (url.endsWith('/tasks')) return Response.json({items: [], next_cursor: 'next'});
      if (url.endsWith('?cursor=next')) return Response.json({items: [prepared]});
      return reply(collecting ? {...prepared, state: 'COLLECTING'} : prepared);
    });
    vi.stubGlobal('fetch', fetch);
    render(<RitualsLaunchPanel {...props}/>);
    const cancel = await screen.findByText('取消原单');
    collecting = true;
    fireEvent.click(cancel);
    await screen.findByText(/勿重新采集/);
    expect(screen.queryByText('取消原单')).toBeNull();
    expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
  });
});

describe('双渠道插件', () => {
  function bridge(respond: (request: {action: string; payload: unknown}) => unknown) {
    return vi.spyOn(window, 'postMessage').mockImplementation(request => {
      const data = {...request, kind: 'OPS_WORKSTATION_RPC_RESULT_V1', ok: true, data: respond(request)};
      window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window, data: {...data, namespace: 'unrelated'}}));
      window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window, data}));
    });
  }
  it('只传递白名单暂停字段，区分拒绝、限流、登录失效和旧页签', async () => {
    bridge(() => ({ok: false, channel: 'wechat_shop', reason: 'ACCESS', stage: 'products',
      issue: 'FORBIDDEN', message: 'private-data'}));
    const result = await ritualsRpc('preflight', {}, new AbortController().signal);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(describePauseMessage(result.pause)).toMatch(/微信小店.*403/);
      expect(JSON.stringify(result)).not.toContain('private-data');
    }
    expect(describePauseMessage({reason: 'LIMIT', issue: 'RATE', retryAt: Date.now() + 60000})).toMatch(/429.*秒/);
    expect(describePauseMessage({reason: 'TAB_NOT_READY'})).toContain('刷新');
    expect(describePauseMessage({reason: 'LOGIN'})).toContain('登录');
  });

  it('原单与服务端店铺不一致时不会启动插件', async () => {
    const post = bridge(() => ({ok: true}));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(config)));
    const different = {...prepared, channel_shops: {...config.channel_shops, mini_program: '0'}};
    await expect(collectOriginal(api, different, new AbortController().signal, vi.fn())).rejects.toThrow(/店铺配置/);
    expect(post).not.toHaveBeenCalled();
  });

  it('插件遇限流只记录脱敏暂停信息，倒计时期间不能重新启动', async () => {
    const retryAt = Date.now() + 60_000;
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/tasks')) return Response.json({items: [prepared]});
      if (url.endsWith('/config')) return Response.json(config);
      if (init.method === 'GET') return reply(prepared);
      const change = JSON.parse(String(init.body));
      writes.push(change);
      return reply({...prepared, state: change.phase, collection_state: change});
    }));
    const post = bridge(({action}) => action === 'preflight' ? {ok: true} : {
      ok: false, reason: 'LIMIT', issue: 'RATE', channel: 'wechat_shop', stage: 'products', retryAt, message: 'private-data',
    });
    render(<RitualsLaunchPanel {...props}/>);
    fireEvent.click(await screen.findByText('开始原单采集'));
    await screen.findByText(/微信小店.*429.*秒/);
    expect((screen.getByText('继续原单采集') as HTMLButtonElement).disabled).toBe(true);
    expect(post).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([{phase: 'COLLECTING'},
      {phase: 'PAUSED', channel: 'wechat_shop', stage: 'products', reason: 'LIMIT', issue: 'RATE', retry_at: retryAt}]);
  });

  it('先核对店铺，再按渠道采集所选款号，提交中断不重发也不清锁', async () => {
    const steps: string[] = [];
    const captures = channels.map(channel => ({channel, requested_codes: [row.code]}));
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      steps.push(url.split('/').pop()!);
      if (url.endsWith('/config')) return Response.json(config);
      if (url.endsWith('/collection-state')) {
        expect(JSON.parse(String(init.body))).toEqual({phase: 'COLLECTING'});
        return reply({...prepared, state: 'COLLECTING'});
      }
      if (url.endsWith('/captures')) {
        expect(JSON.parse(String(init.body))).toEqual({standard_sha256: sha, captures});
        throw new TypeError('offline');
      }
      return reply(prepared);
    });
    vi.stubGlobal('fetch', fetch);
    bridge(({action, payload}) => {
      steps.push(action);
      expect(payload).toMatchObject({channel_shops: config.channel_shops});
      if (action === 'preflight') return {ok: true};
      expect(payload).toMatchObject({codes: {mini_program: [row.code], wechat_shop: [row.code]}});
      return {ok: true, captures};
    });
    await expect(collectOriginal(api, prepared, new AbortController().signal, vi.fn())).rejects.toThrow('offline');
    expect(steps).toEqual(['config', 'preflight', 't1', 'collection-state', 'collect', 'captures']);
  });
});

describe('按款号展示和原件下载', () => {
  it('按结论筛选并保留 SKU、负差额和规格提示', () => {
    render(<RitualsResultView result={{status: 'FAIL', rows: [
      {...row, status: 'FAIL', channels: {mini_program: {status: 'FAIL', matches: [
        {sku_id: 88, product_id: 99, status: 'FAIL', actual_minor: 1000, difference_minor: -5},
      ]}}},
      {...row, code: '567890', status: 'INCOMPLETE', channels: {wechat_shop: {
        status: 'INCOMPLETE', reasons: ['NOT_LIVE'], matches: [],
      }}},
    ]}}/>);
    expect(screen.getByText(/SKU 88/)).toBeTruthy();
    expect(screen.getByText(/差额 ¥-0.05/)).toBeTruthy();
    expect(screen.getByText(/规格待核对/)).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox'), {target: {value: 'NOT_LIVE'}});
    expect(screen.queryByText(/SKU 88/)).toBeNull();
    expect(screen.getByText(/567890/)).toBeTruthy();
  });
  it('每次重新授权，长度或摘要不符时阻断，内容接口过期时保留摘要', async () => {
    const keys: string[] = [];
    let expired = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/access-authorizations')) {
        keys.push(new Headers(init.headers).get('Idempotency-Key')!);
        return Response.json({file_id: source.file_id, authorization_id: 'access'});
      }
      expect(url).toContain('/content?brand_id=' + scope.brandId + '&authorization_id=access');
      return expired ? Response.json({error: {code: 'FILE_RETENTION_EXPIRED'}}, {status: 410}) : new Response('x');
    }));
    await expect(api.downloadArchivedFile(source)).rejects.toBeInstanceOf(RitualsReviewError);
    await expect(api.downloadArchivedFile({...source, size: 1})).rejects.toBeInstanceOf(RitualsReviewError);
    expect(new Set(keys).size).toBe(2);
    expired = true;
    await expect(api.downloadArchivedFile(source)).rejects.toBeInstanceOf(RetentionExpiredError);
    render(<RitualsTaskRecord scope={scope} task={{...prepared, state: 'COMPLETED',
      result: {status: 'PASS', total: 1, counts: {PASS: 1}}, file_archive: {inputs: {files: [source]},
        output: {files: [{...source, file_id: 'report', name: 'report.zip'}]}}}}/>);
    fireEvent.click(screen.getByText(/下载 launch.pdf/));
    await waitFor(() => expect(screen.getByText(/180 天保留期/)).toBeTruthy());
    expect(screen.getByText('价格一致')).toBeTruthy();
    expect(screen.getByText(/下载 report.zip/)).toBeTruthy();
  });
});
