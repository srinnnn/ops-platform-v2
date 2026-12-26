import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {resolveDetailRegistration, resolveLaunchRegistration, type WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {RAPIDO_APPLICATION_ID, RAPIDO_BRAND_ID, RAPIDO_EXECUTION_CONTRACT, RAPIDO_SHOP_ID, retentionMessage} from './constants';
import {downloadCoreEmployeeFile, rapidoReviewApi, RapidoReviewError, sha256Hex} from './api';
import {rapidoCollector} from './collector';
import {
  canCancelRapidoTask, createOnce, fingerprintOf, getOrCreateIdempotencyKey, isActiveRapidoTask,
  recover, standardFingerprint,
} from './recovery';
import {rapidoWorkbenchRegistrations} from './registration';
import RapidoLaunchPanel from './RapidoLaunchPanel';
import RapidoResultView from './RapidoResultView';
import type {Activity, StandardContent, Task} from './types';

vi.mock('../../api/http.js', async original => ({
  ...await original<typeof import('../../api/http.js')>(), csrfValue: () => 'synthetic',
}));

const employee = 'operator-1';
const application = {module_id: 'P4', application_id: RAPIDO_APPLICATION_ID, revision: 1, active: true,
  name: 'RAPIDO', actions: ['view', 'execute', 'file.upload']};
const launch: WorkbenchLaunchContext = {
  employee, application, brandId: RAPIDO_BRAND_ID, isSuperadmin: false, entry: 'P4_COLLECTOR_REVIEW',
  taskName: '', plannedTime: null, reminderTime: null, notify: false, sensitive: false, templateId: '',
};
const task: Task = {
  task_id: 'task-1', brand_id: RAPIDO_BRAND_ID, application_id: RAPIDO_APPLICATION_ID, employee_id: employee,
  shop_id: RAPIDO_SHOP_ID, execution_contract: RAPIDO_EXECUTION_CONTRACT, state: 'PREPARED', operation: 'coupon',
  revision: 1, coupon_ids: ['101', '102'], standard_sha256: 'd'.repeat(64),
};
const scope: Activity = {
  rule_id: '93', kind: 'AMOUNT_OFF', name: '冬季满减', starts_at: '2026-12-21 12:30:00', ends_at: '2026-12-31 23:59:59',
};
const content: StandardContent = {
  standard: {...scope, scope: 'SELECTED', codes: ['001'], tiers: [{threshold: '300', value: '50'}]},
  exclusion: 'LIST', excluded_codes: ['002'],
};
const standard: Task = {...task, operation: 'promotion_standard', task_id: 'version-3', state: 'CONFIRMED',
  version: 3, coverage: 'RAPIDO', scope, content};
const reviewing: Task = {...task, state: 'REVIEWING', revision: 4, result: {
  timeReview: {fixedCount: 2, relativeCount: 0, pendingCount: 0, overlapCount: 1, boundaryCount: 0, unpublishedCount: 0},
  records: ['101', '102'].map(key => ({key, record: {fields: {'优惠券名称': '满减 ' + key,
    '样式': {items: [{url: 'https://innoimage.innourl.cn/c.png?private=1'}, {url: 'https://invalid.example/c.png'}]},
  }}, checks: [{field: '叠加', status: 'different', expected: '否', actual: '是'}]})),
}};

const api = () => rapidoReviewApi(employee, new AbortController().signal);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status});
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', {name});
const input = (name: RegExp, value: string) => fireEvent.change(screen.getByLabelText(name), {target: {value}});
const file = new File(['file'], '原表.xlsx');
const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
beforeEach(() => {
  Object.defineProperty(navigator, 'locks', {configurable: true, value: {
    request: (_name: string, _options: object, job: (lock: object) => Promise<void>) => job({}),
  }});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
  else Reflect.deleteProperty(navigator, 'locks');
});

describe('工作台接入与原单恢复', () => {
  it('仅匹配当前品牌、应用与入口，历史详情仍可查', () => {
    const entry = {brandId: launch.brandId, entry: launch.entry, applicationId: RAPIDO_APPLICATION_ID, moduleId: 'P4'};
    expect(resolveLaunchRegistration(entry, rapidoWorkbenchRegistrations)?.LaunchPanel).toBe(RapidoLaunchPanel);
    expect(resolveLaunchRegistration({...entry, entry: 'OTHER'}, rapidoWorkbenchRegistrations)).toBeNull();
    const row = {...task, execution_id: 'run-1', created_at: ''};
    expect(resolveDetailRegistration(row, application, rapidoWorkbenchRegistrations)?.TaskDetailPanel).toBeTruthy();
    expect(resolveDetailRegistration({...row, brand_id: 'other'}, application, rapidoWorkbenchRegistrations)).toBeNull();
    expect(isActiveRapidoTask({...task, execution_contract: undefined})).toBe(false);
    expect(isActiveRapidoTask({...task, operation: 'listing_before'})).toBe(false);
    expect(isActiveRapidoTask({...task, operation: 'promotion_review', state: 'OUTCOME_UNKNOWN'})).toBe(true);
    expect(canCancelRapidoTask(task)).toBe(true);
    expect(canCancelRapidoTask(reviewing)).toBe(false);
  });

  it('请求超时且查无结果时保留幂等键，跨刷新只能查询原单，查实后恢复', async () => {
    const fp = await fingerprintOf(task.coupon_ids);
    const submit = vi.fn().mockRejectedValue(new TypeError('timeout'));
    await expect(createOnce(api(), employee, 'coupon', fp, submit)).rejects.toThrow('timeout');
    const key = submit.mock.calls[0][0];
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: []}));
    await expect(recover(api(), employee)).rejects.toThrow(RapidoReviewError);
    expect(getOrCreateIdempotencyKey(employee, 'coupon', fp)).toBe(key);
    await expect(createOnce(api(), employee, 'coupon', fp, submit)).rejects.toThrow(RapidoReviewError);
    expect(submit).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(json({items: [task]})).mockResolvedValueOnce(json(reviewing))
      .mockResolvedValueOnce(json({items: [reviewing]}));
    expect((await recover(api(), employee)).selected?.state).toBe('REVIEWING');
    expect(fetch.mock.calls[0][0]).toBe('/api/p4/v1/rapido/tasks?idempotency_key=' + key);
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('按活动、版本和完整摘要找回原确认，绝不再次确认', async () => {
    const fp = standardFingerprint(scope.rule_id, 3, standard.standard_sha256!);
    getOrCreateIdempotencyKey(employee, 'promotion_standard', fp);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: [{...standard, content: undefined}]}))
      .mockResolvedValueOnce(json(standard)).mockResolvedValueOnce(json({items: [standard]}));
    expect((await recover(api(), employee)).selected?.content).toEqual(content);
    expect(fetch.mock.calls[0][0]).toBe('/api/p4/v1/rapido/promotions/standards?rule_id=93');
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('遍历历史游标，忽略旧任务，在途原单优先，续审时没有取消入口', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({items: [{...task, task_id: 'legacy', execution_contract: 'old'}], next_cursor: '1'}))
      .mockResolvedValueOnce(json({items: [reviewing]})).mockResolvedValueOnce(json(reviewing));
    render(<RapidoLaunchPanel {...launch}/>);
    await screen.findByText('确认定稿');
    expect(screen.queryByText('取消任务')).toBeNull();
    expect(screen.queryByText('建单并读取优惠券')).toBeNull();
    expect(fetch.mock.calls[1][0]).toBe('/api/p4/v1/rapido/tasks?cursor=1');
    expect(fetch.mock.calls[2][0]).toBe('/api/p4/v1/rapido/tasks/task-1');
  });
});

describe('只读插件与人工确认', () => {
  it('以原单冻结清单完成只读采集，回传包仅包含采集内容', async () => {
    const packet = {
      operation: 'coupon', task_id: task.task_id, standard_sha256: task.standard_sha256, collection_complete: true,
      records: reviewing.result!.records!.map(item => item.record),
      platform_identity: {subject: '三星法绅', coupon_ids: task.coupon_ids},
    };
    const post = vi.spyOn(window, 'postMessage').mockImplementation(message => {
      const data = message.action === 'preflight' ? {subject: '三星法绅'} : packet;
      window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window, data: {
        ...message, kind: 'OPS_WORKSTATION_RPC_RESULT_V1', ok: true, data: {ok: true, ...data},
      }}));
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: [task]}))
      .mockResolvedValueOnce(json(task)).mockResolvedValueOnce(json(task)).mockResolvedValueOnce(json(reviewing));
    render(<RapidoLaunchPanel {...launch}/>);
    fireEvent.click(await screen.findByText('继续原单取数'));
    await screen.findByText('确认定稿');
    expect(post.mock.calls.map(([message]) => message.action)).toEqual(['preflight', 'collectCoupons']);
    expect(post.mock.calls[1][0].payload).toEqual({couponIds: task.coupon_ids, taskId: task.task_id,
      standardSha256: task.standard_sha256});
    expect(fetch.mock.calls[3][0]).toBe('/api/p4/v1/rapido/coupons/tasks/task-1/capture');
    expect(JSON.parse(String(fetch.mock.calls[3][1]?.body))).toEqual({packet});
  });

  it.each([
    ['SITE_PERMISSION_REQUIRED', '选项页'], ['MERCHANT_TAB_REFRESH_REQUIRED', '刷新'],
    ['LOGIN_REQUIRED', '重新登录'], ['MERCHANT_TAB_REQUIRED', '打开'],
  ])('预检只接收本窗口同源同请求回包并解释 %s', async (code, hint) => {
    vi.spyOn(window, 'postMessage').mockImplementation(message => {
      expect(message).toMatchObject({namespace: 'rapido-review', action: 'preflight'});
      const send = (origin: string, data: object) => window.dispatchEvent(new MessageEvent('message', {
        origin, source: window, data: {...message, kind: 'OPS_WORKSTATION_RPC_RESULT_V1', ok: true, data},
      }));
      send('https://invalid.example', {ok: true, subject: '三星法绅'});
      send(location.origin, {ok: false, code});
    });
    await expect(rapidoCollector.preflight(new AbortController().signal)).rejects.toThrow(hint);
  });

  it('去重并冻结券号，预检失败保留原单，取消前核对最新状态', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({items: []})).mockResolvedValueOnce(json({items: []}))
      .mockResolvedValueOnce(json(task, 201)).mockResolvedValueOnce(json(reviewing));
    vi.spyOn(rapidoCollector, 'preflight').mockRejectedValue(new RapidoReviewError('请在选项页授权'));
    const collect = vi.spyOn(rapidoCollector, 'collectCoupons');
    render(<RapidoLaunchPanel {...launch}/>);
    fireEvent.click(await screen.findByText('优惠券复查'));
    const create = button('建单并读取优惠券');
    expect(create.disabled).toBe(true);
    input(/优惠券 ID/, Array.from({length: 501}, (_, i) => i).join(' '));
    expect(create.disabled).toBe(true);
    input(/优惠券 ID/, '101，101\n102');
    fireEvent.click(create);
    await screen.findByText(/请在选项页授权/);
    const [path, init] = fetch.mock.calls[2];
    expect(path).toBe('/api/p4/v1/rapido/coupons/tasks');
    expect(JSON.parse(String(init?.body))).toEqual({coupon_ids: ['101', '102']});
    expect(new Headers(init?.headers).get('Idempotency-Key')).toBeTruthy();
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('synthetic');
    expect(collect).not.toHaveBeenCalled();
    fireEvent.click(button('取消任务'));
    await screen.findByText('确认定稿');
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('白名单图片去掉签名，未全部确认不可定稿，保存时携带修订号', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: [reviewing]}))
      .mockResolvedValueOnce(json(reviewing)).mockResolvedValueOnce(json({...reviewing, revision: 5, state: 'COMPLETED'}));
    render(<RapidoLaunchPanel {...launch}/>);
    const finish = await screen.findByRole<HTMLButtonElement>('button', {name: '确认定稿'});
    expect(screen.getAllByRole('img', {hidden: true}).map(item => item.getAttribute('src')))
      .toEqual(['https://innoimage.innourl.cn/c.png', 'https://innoimage.innourl.cn/c.png']);
    fireEvent.click(screen.getAllByLabelText('通过')[0]);
    expect(finish.disabled).toBe(true);
    fireEvent.click(screen.getAllByLabelText('有问题')[1]);
    fireEvent.change(screen.getAllByLabelText('备注')[1], {target: {value: '时段有误'}});
    expect(finish.disabled).toBe(false);
    fireEvent.click(finish);
    await waitFor(() => expect(screen.queryByText('确认定稿')).toBeNull());
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({
      expected_revision: 4, finalize: true, reviews: [
        {coupon_id: '101', status: 'passed', note: ''}, {coupon_id: '102', status: 'problem', note: '时段有误'},
      ],
    });
  });
});

describe('常规促销', () => {
  it('恢复旧版本在途单时先核对最新标准，已换版不再采集或创建', async () => {
    const prepared = {...task, operation: 'promotion_review', scope, expected_standard_version: 2};
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: [prepared]}))
      .mockResolvedValueOnce(json(prepared)).mockResolvedValueOnce(json(prepared)).mockResolvedValueOnce(json({items: [standard]}));
    const read = vi.spyOn(rapidoCollector, 'collectPromotion');
    render(<RapidoLaunchPanel {...launch}/>);
    fireEvent.click(await screen.findByText('继续原单取数'));
    await screen.findByText(/标准已更新为新版/);
    expect(read).not.toHaveBeenCalled();
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('模板和文件预览只使用本场活动及适用品牌，超限定稿文件不发请求', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('PK'))
      .mockResolvedValueOnce(json({content, standard_sha256: task.standard_sha256, next_version: 3}));
    const client = api();
    await client.template(scope, 'RAPIDO_BEANPOLE');
    await client.previewFile(scope, 'RAPIDO_BEANPOLE', file);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({scope, coverage: 'RAPIDO_BEANPOLE'});
    const body = fetch.mock.calls[1][1]?.body as FormData;
    expect(JSON.parse(String(body.get('scope')))).toEqual(scope);
    expect(body.get('coverage')).toBe('RAPIDO_BEANPOLE');
    expect((body.get('file') as File).name).toBe(file.name);
    const large = new File([new Uint8Array(2 * 1024 ** 2 + 1)], '定稿.xlsx');
    expect(() => client.previewFile(scope, 'RAPIDO', large)).toThrow(/2 MiB/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('按编号区分同名活动，读取标准详情，先准备再取数，换版后不生成结果或重发', async () => {
    const order: string[] = [];
    const prepared = {...task, operation: 'promotion_review', scope, expected_standard_version: 3};
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = String(url).split('/rapido/')[1];
      if (path === 'tasks') return json({items: []});
      if (path === 'promotions/standards?rule_id=93') return json({items: [{...standard, content: undefined}]});
      if (path === 'tasks/version-3') return json(standard);
      if (path === 'tasks/task-1') return json(prepared);
      order.push(path);
      const body = JSON.parse(String(init?.body));
      expect(body.scope.rule_id).toBe('93');
      if (path === 'promotions/reviews/prepare') return json(prepared, 201);
      return json({detail: 'STANDARD_VERSION_CHANGED'}, 409);
    });
    vi.spyOn(rapidoCollector, 'preflight').mockResolvedValue(undefined);
    vi.spyOn(rapidoCollector, 'listPromotions').mockResolvedValue([{...scope, rule_id: '92'}, scope]);
    vi.spyOn(rapidoCollector, 'collectPromotion').mockImplementation(async activity => {
      order.push('collectPromotion');
      return {scope: activity, listing: {total: 2, pages: 1}, evidence: null, packet: {before: {}, after: {}, selection: null}};
    });
    render(<RapidoLaunchPanel {...launch}/>);
    fireEvent.click(await screen.findByText('常规促销'));
    fireEvent.click(button('读取常规促销活动列表'));
    fireEvent.change(await screen.findByLabelText(/按活动编号选场/), {target: {value: '93'}});
    await screen.findByText(/最新已确认标准 · 第 3 版/);
    fireEvent.click(button('取数并复查'));
    await screen.findByText(/取数期间标准已更新为新版，请按新版重新取数/);
    expect(order).toEqual(['promotions/reviews/prepare', 'collectPromotion', 'promotions/reviews/task-1/capture']);
    expect(screen.queryByText(/核心结论.*通过/)).toBeNull();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
  });

  it('手工预览的时间、品牌、货号和阶梯与确认内容一致', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: []})).mockResolvedValueOnce(json({items: []}))
      .mockResolvedValueOnce(json({content, standard_sha256: standard.standard_sha256, next_version: 3}))
      .mockResolvedValueOnce(json(standard, 201));
    vi.spyOn(rapidoCollector, 'preflight').mockResolvedValue(undefined);
    vi.spyOn(rapidoCollector, 'listPromotions').mockResolvedValue([scope]);
    render(<RapidoLaunchPanel {...launch}/>);
    fireEvent.click(await screen.findByText('常规促销'));
    fireEvent.click(button('读取常规促销活动列表'));
    fireEvent.change(await screen.findByLabelText(/按活动编号选场/), {target: {value: '93'}});
    fireEvent.click(await screen.findByText('手工填写标准'));
    input(/满减阶梯/, '300 50');
    input(/参加货号/, '001');
    input(/排除货号/, '002');
    fireEvent.click(button('手工填写预览'));
    fireEvent.click(await screen.findByText('确认生成新版本'));
    await screen.findByText(/最新已确认标准 · 第 3 版/);
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({
      scope, coverage: 'RAPIDO', starts_at: '2026-12-21T12:30:00+08:00', ends_at: '2026-12-31T23:59:59+08:00',
      tiers: [{threshold: '300', value: '50'}], product_scope: 'SELECTED', codes: ['001'], excluded_codes: ['002'], exclusion: 'LIST',
    });
    expect(JSON.parse(String(fetch.mock.calls[3][1]?.body))).toEqual({
      scope, coverage: 'RAPIDO', content, standard_sha256: standard.standard_sha256, expected_version: 3,
    });
  });
});

describe('表格复核与原表留存', () => {
  it('生表仅提交原始表、规则表与尺码模式，返回未决问题和下载入口', async () => {
    const bytes = new Uint8Array([80, 75, 3, 4]);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: []}))
      .mockResolvedValueOnce(json({count: 1, content_base64: btoa(String.fromCharCode(...bytes)), sha256: await sha256Hex(bytes),
        issues: [{sheet: '商品', row: 2, sku: '0001', field: '尺寸', reason: '未命中尺码'}]}));
    render(<RapidoLaunchPanel {...launch}/>);
    const form = await screen.findByRole('form', {name: '生成导入商品表'});
    for (const label of ['原始商品三列表', '规则表']) {
      fireEvent.change(within(form).getByLabelText(label), {target: {files: [file]}});
    }
    fireEvent.change(within(form).getByLabelText(/尺码模式/), {target: {value: 'old'}});
    fireEvent.submit(form);
    await screen.findByText(/未命中尺码/);
    expect(button('下载导入商品表 .xlsx')).toBeTruthy();
    expect(fetch.mock.calls[1][0]).toBe('/api/p4/v1/rapido/listing-before/generate-products');
    const body = fetch.mock.calls[1][1]?.body as FormData;
    expect([...body.keys()]).toEqual(['size_mode', 'original', 'rules']);
    expect(body.get('size_mode')).toBe('old');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('缺失款号纳入筛选与导出范围，分钟级时段差异可搜索', () => {
    const result = {sourceOnly: ['001'], results: [{sku: '002', status: '不一致', field: '促销开始时间',
      expected: '2026-12-26 12:10', actual: '2026-12-26 12:11'}]};
    render(<RapidoResultView task={{...task, state: 'COMPLETED', operation: 'price', result}}
      run={vi.fn()} editable onTask={vi.fn()}/>);
    input(/筛选结论/, '缺失');
    expect(screen.getByRole('cell', {name: '001'})).toBeTruthy();
    expect(button('导出 CSV').disabled).toBe(false);
    input(/筛选结论/, '');
    input(/搜索明细/, '12:11');
    expect(screen.getByRole('cell', {name: '2026-12-26 12:10'})).toBeTruthy();
    expect(screen.queryByRole('cell', {name: '001'})).toBeNull();
  });

  it('老任务仍可从 Core 申请原表，过期时转为永久摘要', async () => {
    const old = {...task, state: 'PREPARED', execution_contract: undefined, operation: 'listing_before',
      summary: {outcome: 'PASS'}, files: {original: {file_id: 'file-1', size: 10, sha256: '0'.repeat(64), name: '历史.xlsx'}}};
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: [old]}))
      .mockResolvedValueOnce(json(old)).mockResolvedValueOnce(json({detail: 'FILE_RETENTION_EXPIRED'}, 410));
    render(<RapidoLaunchPanel {...launch}/>);
    fireEvent.click(await screen.findByText('任务历史（1）'));
    fireEvent.click(button(/上架前复核.*task-1/));
    fireEvent.click(await screen.findByText(/下载原表 · 历史/));
    await screen.findByText(retentionMessage);
    expect(screen.queryByText(/下载原表 · 历史/)).toBeNull();
    expect(screen.getByText(/核心结论.*通过/)).toBeTruthy();
    expect(fetch.mock.calls[2][0]).toBe('/api/core/v1/files/file-1/access-authorizations');
  });

  it('上架后校验至少一份依据，按自定义映射提交，勾选已处理不改原始差异', async () => {
    const reviewed = {...task, operation: 'listing_after', state: 'COMPLETED',
      result: {results: [{id: 1, sku: '001', field: '折扣', status: '不一致', expected: '跟随规则'}]}};
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({items: []})).mockResolvedValueOnce(json(reviewed))
      .mockResolvedValueOnce(json({...reviewed, issue_handling: {'001|折扣': {handled: true, note: ''}}}));
    render(<RapidoLaunchPanel {...launch}/>);
    fireEvent.click(await screen.findByText('上架后复核'));
    const form = screen.getByRole('form', {name: '上架后复核'});
    fireEvent.change(within(form).getByLabelText('后台商品导出表'), {target: {files: [file]}});
    fireEvent.submit(form);
    await screen.findByText(/至少选择一份核对依据/);
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.change(within(form).getByLabelText('跟随规则'), {target: {files: [file]}});
    input(/跟随规则映射/, '1=跟随规则\n0=其他');
    fireEvent.submit(form);
    const handled = await screen.findByRole<HTMLInputElement>('checkbox');
    expect((fetch.mock.calls[1][1]?.body as FormData).get('mapping')).toBe('{"0":"其他","1":"跟随规则"}');
    fireEvent.click(handled);
    await waitFor(() => expect(handled.checked).toBe(true));
    expect(screen.getByRole('cell', {name: '不一致'})).toBeTruthy();
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({item_key: '001|折扣', handled: true, note: ''});
  });

  it('裁剪后只保留永久结论，不显示原表或人工复核操作', () => {
    render(<RapidoResultView task={{...reviewing, retention_state: 'DETAIL_PRUNED', summary: {outcome: 'FAIL', problems: 1},
      files: {original: {file_id: 'f1', size: 8, sha256: '0'.repeat(64)}}}} run={vi.fn()} editable onTask={vi.fn()}/>);
    expect(screen.getByText(retentionMessage)).toBeTruthy();
    expect(screen.getByText(/核心结论.*有问题/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('每次下载独立授权，大小、摘要或文件身份不符均拦截', async () => {
    const payload = new Uint8Array([80, 75, 3, 4]);
    const params = {brandId: RAPIDO_BRAND_ID, fileId: 'file-1', expectedSize: 4, expectedSha256: await sha256Hex(payload)};
    const keys = new Set<string>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/access-authorizations')) {
        keys.add(new Headers(init?.headers).get('Idempotency-Key')!);
        return json({file_id: keys.size === 3 ? 'other' : params.fileId, authorization_id: 'grant'}, 201);
      }
      return new Response(payload);
    });
    await expect(downloadCoreEmployeeFile({...params, expectedSize: 5})).rejects.toThrow(/停止下载/);
    await expect(downloadCoreEmployeeFile({...params, expectedSha256: '0'.repeat(64)})).rejects.toThrow(/停止下载/);
    await expect(downloadCoreEmployeeFile(params)).rejects.toThrow(/不匹配/);
    expect(keys.size).toBe(3);
  });
});
