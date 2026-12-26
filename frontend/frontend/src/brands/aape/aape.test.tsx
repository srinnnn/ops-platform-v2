import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {aapeWorkbenchRegistration} from './registration';
import {aapeReviewApi, loadConfig, AapeReviewError, sha256Hex} from './api';
import {AAPE_APPLICATION_ID, AAPE_EXECUTION_CONTRACT} from './constants';
import {columnLetters, parseColumnRef, suggestInitialChoices, validateMappingChoices} from './mapping';
import {canCancelAapeTask, resolveResumeAction, ledgerKey, prepare, recover, runReview} from './recovery';
import {downloadCaptureBlobViaChunks} from './collector';
import AapeLaunchPanel from './AapeLaunchPanel';
import AapeMappingForm from './AapeMappingForm';
import AapeResultView from './AapeResultView';
import type {Task} from './types';

const inspection = {sha256: 'a'.repeat(64), mapping_confirmation_required: true, sheets: [
  {name: '说明', rows: [{number: 1, values: ['使用说明']}]},
  {name: '核价', rows: [{number: 2, values: ['SKU编码', '目标价', '商品编码', '折率', '=1', '吊牌价']}]},
]};
const mapping = {sheet: '核价', header_row: 2, grain: 'SKU' as const, code_column: 1, price_column: 2};
const employee = 'employee-1';
const scope = {brand_id: 'demo', application_id: AAPE_APPLICATION_ID, shop_id: '735', store_name: '测试商城',
  execution_contract: AAPE_EXECUTION_CONTRACT, read_only: true} as const;
const task: Task = {...scope, task_id: 'task-1', employee_id: employee, state: 'PREPARED',
  execution_contract: AAPE_EXECUTION_CONTRACT};
const inventory = {operator_id: '100', submitted_after: '2026-12-26T01:00:00Z', expected_products: 1,
  expected_skus: 2, expected_parts: 1, baseline_ids: ['9'], inventory_sha256: 'a'.repeat(64),
  selling_count: 1, warehouse_count: 0, selling_ids_sha256: 'b'.repeat(64)};
const identity = {shopId: scope.shop_id, shopName: scope.store_name, operatorId: '100'};
const signal = new AbortController().signal;
const api = aapeReviewApi(scope, signal);
const zip = new Uint8Array(24);
zip.set([80, 75]);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function openLaunch() {
  render(<AapeLaunchPanel employee={employee} brandId={task.brand_id} entry="PORTABLE_REVIEW" isSuperadmin={false}
    application={{application_id: task.application_id, module_id: 'P4', actions: ['view', 'execute'], name: '核价', active: true, revision: 1}}
    plannedTime={null} reminderTime={null} sensitive={false} taskName="" templateId="" notify={false}/>);
}

function bridge(responses: Record<string, object>, actions: string[]) {
  vi.spyOn(window, 'postMessage').mockImplementation(message => {
    const {namespace, requestId, action} = message;
    expect(message.payload).toMatchObject({expectedShopId: scope.shop_id, expectedStoreName: scope.store_name});
    if (action === 'downloadExport') expect(message.payload.taskId).toBe(task.task_id);
    actions.push(action);
    window.dispatchEvent(new MessageEvent('message', {source: window, origin: location.origin,
      data: {kind: 'OPS_WORKSTATION_RPC_RESULT_V1', namespace, requestId, ok: true,
        data: responses[action] ? {ok: true, ...responses[action]} : {ok: false}}}));
  });
}

describe('工作台范围', () => {
  it('仅在本应用的两种复查入口加载', () => {
    const match = aapeWorkbenchRegistration.matchEntry!;
    const entry = {brandId: scope.brand_id, applicationId: scope.application_id, moduleId: 'P4', entry: 'PORTABLE_REVIEW'};
    expect(match(entry)).toBe(true);
    expect(match({...entry, entry: 'P4_COLLECTOR_REVIEW'})).toBe(true);
    expect(match({...entry, entry: 'UNKNOWN'})).toBe(false);
    expect(match({...entry, moduleId: 'P3'})).toBe(false);
    expect(match({...entry, applicationId: 'other'})).toBe(false);
  });

  it('工作台配置必须是当前品牌的只读店铺', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const patch of [{shop_id: '0'}, {store_name: ' '}, {brand_id: 'other'}, {read_only: false}]) {
      fetch.mockResolvedValueOnce(json({...scope, ...patch}));
      await expect(loadConfig(scope.brand_id, signal)).rejects.toThrow('店铺配置');
    }
  });
});

describe('原表与映射', () => {
  it('识别工作表和表头，拒绝重复列、公式、吊牌价和折扣', () => {
    const choices = suggestInitialChoices(inspection);
    expect(validateMappingChoices(inspection, choices).mapping).toEqual(mapping);
    for (const price of ['A', 'D', 'E', 'F', 'XFE', '16385']) {
      expect(validateMappingChoices(inspection, {...choices, price, confirmed: true}).error).toBeTruthy();
    }
    expect(validateMappingChoices(inspection, {...choices, grain: 'PLU', product: 'C'}).error).toContain('仅按 SKU');
    expect(columnLetters(16384)).toBe('XFD');
    expect(parseColumnRef('xfd')).toBe(16384);
    const manual = {...choices, header: '100', product: 'XFD'};
    expect(validateMappingChoices(inspection, manual).mapping).toBeUndefined();
    expect(validateMappingChoices(inspection, {...manual, confirmed: true}).mapping?.product_column).toBe(16384);
  });

  it('更改已确认的列后需重新确认', () => {
    const confirm = vi.fn();
    render(<AapeMappingForm inspection={inspection} disabled={false} onConfirm={confirm}/>);
    const start = screen.getByText('开始核价');
    fireEvent.click(start);
    const check = screen.getByRole('checkbox');
    fireEvent.click(check);
    fireEvent.change(screen.getByLabelText(/辅助列/), {target: {value: 'C'}});
    fireEvent.click(start);
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(check);
    fireEvent.click(start);
    expect(confirm).toHaveBeenCalledWith({...mapping, product_column: 3});
  });

  it('原表更换后即使预览相同也必须重新确认', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(scope))
      .mockResolvedValueOnce(json({items: []})).mockImplementation(async () => json(inspection));
    openLaunch();
    const input = await screen.findByLabelText(/选择目标价原表/);
    expect(fetch.mock.calls[0][0]).toBe('/api/p4/v1/aape/price-verifications/config');
    for (const name of ['first.xlsx', 'second.xlsx']) {
      fireEvent.change(input, {target: {files: [new File(['x'], name)]}});
      await screen.findByText(name);
      const check = screen.getByRole('checkbox') as HTMLInputElement;
      expect(check.checked).toBe(false);
      fireEvent.click(check);
    }
    expect(fetch.mock.calls.slice(2).every(([url]) => String(url).endsWith('/inspection'))).toBe(true);
  });

  it('本地拦截错误类型和超限文件，解析服务端预览行号', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({...inspection, sheets: [
      {name: '价格', rows: [{number: 3, values: ['PLU', '目标价']}]},
    ]}));
    await expect(api.inspectWorkbook(new File(['x'], 'a.xls'))).rejects.toThrow('20 MiB');
    await expect(api.inspectWorkbook({name: 'a.xlsx', size: 20971521} as File)).rejects.toThrow('20 MiB');
    expect(fetch).not.toHaveBeenCalled();
    expect(suggestInitialChoices(await api.inspectWorkbook(new File(['x'], 'a.xlsx'))).header).toBe('3');
  });
});

describe('原单恢复', () => {
  it.each([
    ['PREPARED', 'RUN_INVENTORY', true], ['INVENTORY_READY', 'SUBMIT_EXPORT', true],
    ['EXPORT_SUBMITTING', 'POLL_AND_CAPTURE', false], ['EXPORT_SUBMITTED', 'POLL_AND_CAPTURE', false],
    ['COMPLETED', 'NONE', false], ['UNKNOWN', 'NONE', false],
  ] as const)('%s 仅允许对应操作', (state, action, cancel) => {
    expect(resolveResumeAction({...task, state})).toBe(action);
    expect(canCancelAapeTask({...task, state})).toBe(cancel);
  });

  it('建单响应丢失后只按原键查询', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(json({status: 'FOUND', task}));
    await expect(prepare(api, employee, new File(['x'], 'a.xlsx'), inspection.sha256, mapping, signal)).resolves.toEqual(task);
    expect(fetch).toHaveBeenCalledTimes(2);
    const key = new Headers(fetch.mock.calls[0][1]?.headers).get('Idempotency-Key');
    expect(key).toBeTruthy();
    expect(fetch.mock.calls[1][0]).toContain('/preparations?idempotency_key=' + key);
    expect(fetch.mock.calls[1][1]?.method).toBe('GET');
  });

  it('建单中断仅查原键，未查到时保留台账，刷新后找回同一单', async () => {
    const create = vi.spyOn(api, 'createPreparation').mockRejectedValue(new Error());
    const lookup = vi.spyOn(api, 'lookupPreparation').mockRejectedValueOnce(new Error('未确认')).mockResolvedValue(task);
    vi.spyOn(api, 'listTasks').mockResolvedValue([]);
    await expect(prepare(api, employee, new File(['x'], 'a.xlsx'), inspection.sha256, mapping, signal)).rejects.toThrow('未确认');
    const pending = JSON.parse(localStorage.getItem(ledgerKey(employee, scope))!);
    expect(pending.source).toBe(inspection.sha256);
    expect(pending.mapping).toHaveLength(64);
    expect((await recover(api, employee, signal)).active).toEqual(task);
    expect(create).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls).toEqual([[pending.key], [pending.key]]);
    lookup.mockResolvedValueOnce({...task, parameters: {mapping: {...mapping, price_column: 4}}});
    await expect(recover(api, employee, signal)).rejects.toThrow('字段映射不符');
    lookup.mockResolvedValueOnce({...task, standard_sha256: 'b'.repeat(64)});
    await expect(recover(api, employee, signal)).rejects.toThrow('原表');
    expect(localStorage.getItem(ledgerKey(employee, scope))).toBeTruthy();
  });

  it('历史旧单可查，跨页在途单阻止新建和取消', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(scope)).mockResolvedValueOnce(json({
      items: [{...task, execution_contract: undefined, state: 'QUEUED', task_id: 'old'}], next_cursor: '2',
    })).mockResolvedValueOnce(json({items: [{...task, state: 'EXPORT_SUBMITTING'}]}));
    openLaunch();
    expect(await screen.findByText('继续原单核价')).toBeTruthy();
    expect(screen.getByText(/核价历史（2/)).toBeTruthy();
    expect(screen.queryByText('取消本次核价')).toBeNull();
    expect(screen.queryByLabelText(/选择目标价原表/)).toBeNull();
  });

  it('重开工作台自动核对在途导出，无法唯一匹配时保留原单', async () => {
    const actions: string[] = [];
    bridge({preflight: identity, pollExport: {state: 'AMBIGUOUS'}}, actions);
    vi.stubGlobal('navigator', {locks: {request: (_key: string, _options: LockOptions, run: LockGrantedCallback<void>) =>
      run({name: 'test', mode: 'exclusive'})}});
    const active = {...task, state: 'EXPORT_SUBMITTING', inventory};
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(scope))
      .mockResolvedValueOnce(json({items: [active]})).mockResolvedValueOnce(json({items: [active]}))
      .mockResolvedValueOnce(json(active));
    openLaunch();
    expect(await screen.findByText(/人工核实/)).toBeTruthy();
    expect(actions).toEqual(['preflight', 'pollExport']);
    expect(fetch.mock.calls.every(([, opts]) => !opts?.method || opts.method === 'GET')).toBe(true);
    expect(screen.queryByText('取消本次核价')).toBeNull();
    expect(screen.queryByLabelText(/选择目标价原表/)).toBeNull();
  });

  it.each(['EXPORT_SUBMITTING', 'EXPORT_SUBMITTED'])('%s 遇到多条记录只轮询不重发', async state => {
    const actions: string[] = [];
    bridge({preflight: identity, pollExport: {state: 'AMBIGUOUS'}}, actions);
    const change = vi.spyOn(api, 'updateExportState');
    await expect(runReview(api, {...task, state, inventory}, signal, vi.fn())).rejects.toThrow('人工核实');
    expect(actions).toEqual(['preflight', 'pollExport']);
    expect(change).not.toHaveBeenCalled();
  });

  it('先落盘再导出，唯一匹配后才提交已校验文件', async () => {
    const actions: string[] = [];
    const sha256 = await sha256Hex(zip.buffer);
    bridge({preflight: identity, submitExport: identity, pollExport: {state: 'COMPLETE',
      record: {id: '10', fileName: 'catalog.zip', createTime: '2026-12-26 09:00:05'}},
      downloadExport: {transferId: 't', totalChunks: 1, size: zip.length, sha256},
      readChunk: {index: 0, totalChunks: 1, dataBase64: btoa(String.fromCharCode(...zip))}, releaseTransfer: {}}, actions);
    vi.spyOn(api, 'updateExportState').mockImplementation(async (_, update) => {
      actions.push(update.phase);
      return {...task, ...update, state: update.phase, inventory};
    });
    const capture = vi.spyOn(api, 'uploadCapture').mockResolvedValue({...task, state: 'COMPLETED'});
    await runReview(api, {...task, state: 'INVENTORY_READY', inventory}, signal, vi.fn());
    expect(actions).toEqual(['preflight', 'EXPORT_SUBMITTING', 'submitExport', 'pollExport', 'EXPORT_SUBMITTED',
      'downloadExport', 'readChunk', 'releaseTransfer']);
    expect(capture).toHaveBeenCalledWith(task.task_id, expect.any(Blob),
      expect.objectContaining({shop_id: scope.shop_id, sha256, export_task_id: '10', operator_id: '100', size: 24}));
  });

  it('分片摘要不符仍释放插件内存', async () => {
    const actions: string[] = [];
    bridge({downloadExport: {transferId: 't', totalChunks: 1, size: zip.length, sha256: '0'.repeat(64)},
      readChunk: {index: 0, totalChunks: 1, dataBase64: btoa(String.fromCharCode(...zip))}, releaseTransfer: {}}, actions);
    await expect(downloadCaptureBlobViaChunks(scope, task.task_id, '10', '100', signal)).rejects.toThrow('校验失败');
    expect(actions.at(-1)).toBe('releaseTransfer');
  });
});

describe('历史核价结论与下载', () => {
  const meta = {name: 'aape-verification.zip', size: zip.length, sha256: 'a'.repeat(64)};
  it('每次下载重新申请员工授权，空内容和同长度错误内容均中止', async () => {
    const row = {...task, original_file: {...meta, file_id: 'file-1', sha256: await sha256Hex(zip.buffer)}};
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const bytes of [zip, new Uint8Array(), new Uint8Array(zip.length)]) {
      fetch.mockResolvedValueOnce(json({file_id: 'file-1', authorization_id: 'grant'}))
        .mockResolvedValueOnce(new Response(bytes));
      if (bytes === zip) expect((await api.downloadOriginal(row)).blob.size).toBe(zip.length);
      else await expect(api.downloadOriginal(row)).rejects.toThrow('完整性');
    }
    const keys = new Set<string | null>();
    for (const i of [0, 2, 4]) {
      expect(fetch.mock.calls[i][0]).toBe('/api/core/v1/files/file-1/access-authorizations');
      expect(fetch.mock.calls[i][1]?.method).toBe('POST');
      keys.add(new Headers(fetch.mock.calls[i][1]?.headers).get('Idempotency-Key'));
      expect(fetch.mock.calls[i+1][0]).toBe('/api/core/v1/files/file-1/content?brand_id=demo&authorization_id=grant');
    }
    expect(keys.has(null)).toBe(false);
    expect(keys.size).toBe(3);
  });

  it('无文件编号时回退，长度不符拒绝保存', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    const result_file = {...meta, sha256: await sha256Hex(zip.buffer)};
    expect((await api.downloadReport({...task, result_file})).blob.size).toBe(zip.length);
    expect(fetch.mock.calls[0][0]).toContain('/tasks/task-1/report?');
    await expect(api.downloadReport({...task, result_file: {...result_file, size: 1}})).rejects.toThrow('完整性');
  });
  it('授权与文件不符不请求内容，过期后禁用对应下载', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({file_id: 'other', authorization_id: 'auth'}))
      .mockResolvedValue(json({error: {code: 'FILE_RETENTION_EXPIRED'}}, 410));
    const row = {...task, file_archive: {outputs: {files: [{...meta, file_id: 'file-1'}]}}};
    await expect(api.downloadReport(row)).rejects.toBeInstanceOf(AapeReviewError);
    expect(fetch).toHaveBeenCalledTimes(1);
    render(<AapeResultView scope={scope} row={row}/>);
    const download = screen.getByText('下载完整核价报告包') as HTMLButtonElement;
    fireEvent.click(download);
    await waitFor(() => expect(download.disabled).toBe(true));
    expect(await screen.findByText(/180 天/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('切换差异和异常，过期仅显示核心结果', () => {
    const row = {...task, state: 'COMPLETED', review_result: {verification_result: 'INCOMPLETE'},
      differences_preview: [{sku_code: '001'}], exceptions_preview: [{reason: 'NOT_FOUND'}], result_file: meta};
    const view = render(<AapeResultView scope={scope} row={row}/>);
    expect(screen.getByText('001')).toBeTruthy();
    fireEvent.click(screen.getByText(/异常预览/));
    expect(screen.getByText('未找到对应商品或规格')).toBeTruthy();
    view.rerender(<AapeResultView scope={scope} row={{...row, retention_state: 'DETAIL_PRUNED'}}/>);
    expect(screen.getByText(/核验未完整/)).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
