import {AAPE_EXECUTION_CONTRACT} from './constants';
import {AapeReviewError, MappingRejectedError, sha256Hex, type ReviewApi} from './api';
import {aapeRpc, collectInventory, downloadCaptureBlobViaChunks, preflight} from './collector';
import type {Mapping, ReviewConfig, Task} from './types';

type Stage = Pick<Task, 'execution_contract' | 'state'>;
export function isActiveAapeTask(task: Stage) {
  return task.execution_contract === AAPE_EXECUTION_CONTRACT &&
    !['COMPLETED', 'EXECUTION_COMPLETED', 'FAILED', 'EXPORT_FAILED', 'CANCELLED'].includes(task.state);
}
export function resolveResumeAction(task: Stage) {
  if (!isActiveAapeTask(task)) return 'NONE';
  switch (task.state) {
    case 'PREPARED': return 'RUN_INVENTORY';
    case 'INVENTORY_READY': return 'SUBMIT_EXPORT';
    case 'EXPORT_SUBMITTING':
    case 'EXPORT_SUBMITTED': return 'POLL_AND_CAPTURE';
    default: return 'NONE';
  }
}
export function canCancelAapeTask(task: Stage) {
  return isActiveAapeTask(task) && ['PREPARED', 'INVENTORY_READY'].includes(task.state);
}

const uncertain = '原单结果待核实，请核对智慧商城导出记录并联系管理员，勿重复提交。';
const storageError = '无法核对本机原单记录，请检查浏览器存储权限并联系管理员，勿重复创建。';
export const ledgerKey = (employee: string, scope: ReviewConfig) =>
  JSON.stringify([employee, scope.brand_id, scope.application_id, scope.shop_id]);
interface Pending {key: string; source: string; mapping: string}

function readPending(employee: string, scope: ReviewConfig): Pending | null {
  try {
    const raw = localStorage.getItem(ledgerKey(employee, scope));
    if (raw === null) return null;
    const pending = JSON.parse(raw);
    if (/^[a-f0-9-]{36}$/.test(pending.key) && /^[a-f0-9]{64}$/.test(pending.source) &&
        /^[a-f0-9]{64}$/.test(pending.mapping)) return pending;
  } catch { /* A missing receipt cannot establish that a request failed. */ }
  throw new AapeReviewError(storageError);
}

function owned(row: Task, employee: string) {
  if (row.employee_id !== employee || row.execution_contract !== AAPE_EXECUTION_CONTRACT) {
    throw new AapeReviewError(uncertain);
  }
  return row;
}

function mappingDigest(mapping: Mapping) {
  const {sheet, header_row, code_column, price_column, grain, product_column} = mapping;
  const canonical = JSON.stringify({sheet, header_row, code_column, price_column, grain, product_column: product_column ?? undefined});
  return sha256Hex(new TextEncoder().encode(canonical).buffer);
}

async function verifyOriginal(row: Task, pending: Pending, employee: string) {
  owned(row, employee);
  const mapping = row.parameters?.mapping;
  if (row.standard_sha256 && row.standard_sha256 !== pending.source ||
      mapping && await mappingDigest(mapping) !== pending.mapping) {
    throw new AapeReviewError('原单与本机记录的原表或字段映射不符，请联系管理员核实，勿重复创建。');
  }
  return row;
}

export async function recover(api: ReviewApi, employee: string, signal: AbortSignal) {
  const pending = readPending(employee, api.scope);
  let original: Task | undefined;
  if (pending) {
    original = await verifyOriginal(await api.lookupPreparation(pending.key), pending, employee);
    signal.throwIfAborted();
    if (readPending(employee, api.scope)?.key !== pending.key) throw new AapeReviewError(storageError);
    if (!isActiveAapeTask(original)) localStorage.removeItem(ledgerKey(employee, api.scope));
  }
  const history = await api.listTasks();
  signal.throwIfAborted();
  if (history.some(row => row.employee_id !== employee)) throw new AapeReviewError(uncertain);
  const active = original && isActiveAapeTask(original) ? original : history.find(isActiveAapeTask);
  // 旧记录只供查看。存在无法核实的在途单时也不能另开一单。
  const unresolved = history.some(row => row.execution_contract !== AAPE_EXECUTION_CONTRACT &&
    ['PREPARED', 'INVENTORY_READY', 'EXPORT_SUBMITTING', 'EXPORT_SUBMITTED'].includes(row.state));
  if (unresolved || history.some(row => isActiveAapeTask(row) && row.task_id !== active?.task_id)) {
    throw new AapeReviewError(uncertain);
  }
  return {history, active, original};
}

export async function prepare(api: ReviewApi, employee: string, file: File, source: string, mapping: Mapping, signal: AbortSignal) {
  const digest = await mappingDigest(mapping);
  const pending = {key: crypto.randomUUID(), source, mapping: digest};
  if (readPending(employee, api.scope)) throw new AapeReviewError(uncertain);
  signal.throwIfAborted();
  try {
    localStorage.setItem(ledgerKey(employee, api.scope), JSON.stringify(pending));
    if (readPending(employee, api.scope)?.key !== pending.key) throw new Error();
  } catch { throw new AapeReviewError(storageError); }
  try {
    return verifyOriginal(await api.createPreparation(file, mapping, pending.key), pending, employee);
  } catch (error) {
    signal.throwIfAborted();
    // These validation errors precede workspace creation. Unknown outcomes always retain the key.
    if (error instanceof MappingRejectedError && readPending(employee, api.scope)?.key === pending.key) {
      localStorage.removeItem(ledgerKey(employee, api.scope));
      throw error;
    }
    try {
      return verifyOriginal(await api.lookupPreparation(pending.key), pending, employee);
    } catch (lookupError) {
      throw error instanceof AapeReviewError ? error : lookupError;
    }
  }
}

function waitForExport(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, 3000);
    function stop() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', stop, {once: true});
  });
}

interface PollResult {state: string; record?: {id: string; fileName: string; createTime: string}}
function exportTime(value: string) {
  const iso = value.replace(' ', 'T');
  return new Date(/(Z|[+-]\d\d:\d\d)$/.test(iso) ? iso : iso + '+08:00').toISOString();
}

export async function runReview(api: ReviewApi, initial: Task, signal: AbortSignal,
  progress: (row: Task, message: string) => void) {
  const {scope} = api;
  const {task_id: taskId, employee_id: employee} = initial;
  let row = owned(initial, employee);
  if (row.shop_id !== scope.shop_id || row.brand_id !== scope.brand_id || row.application_id !== scope.application_id ||
      resolveResumeAction(row) === 'NONE') throw new AapeReviewError(uncertain);
  progress(row, '正在核对插件授权、店铺和操作员…');
  const expectedOperatorId = await preflight(scope, row.inventory?.operator_id, signal);
  if (resolveResumeAction(row) === 'RUN_INVENTORY') {
    progress(row, '正在盘点全部商品与规格…');
    const inventory = await collectInventory(scope, expectedOperatorId, signal);
    row = owned(await api.saveInventory(taskId, inventory), employee);
  }
  const inv = row.inventory;
  if (!inv || inv.operator_id !== expectedOperatorId || !Array.isArray(inv.baseline_ids) ||
      !Number.isFinite(Date.parse(inv.submitted_after))) throw new AapeReviewError(uncertain);
  const criteria = {taskId, expectedOperatorId, submittedAfter: inv.submitted_after, baselineIds: inv.baseline_ids};
  if (resolveResumeAction(row) === 'SUBMIT_EXPORT') {
    progress(row, '正在记录导出请求…');
    row = owned(await api.updateExportState(taskId, {phase: 'EXPORT_SUBMITTING'}), employee);
    if (row.state !== 'EXPORT_SUBMITTING') throw new AapeReviewError(uncertain);
    progress(row, '正在提交一次全量导出…');
    const receipt = await aapeRpc<{operatorId: string}>(scope, 'submitExport', {taskId, expectedOperatorId}, signal);
    if (receipt.operatorId !== expectedOperatorId) throw new AapeReviewError(uncertain);
  }
  if (resolveResumeAction(row) !== 'POLL_AND_CAPTURE') throw new AapeReviewError(uncertain);
  progress(row, '正在核对原单的导出记录，请保留智慧商城标签页…');
  // The submit receipt only identifies the operator. The unique history match supplies the export identity.
  for (;;) {
    const {state, record} = await aapeRpc<PollResult>(scope, 'pollExport', criteria, signal);
    if (state === 'AMBIGUOUS') throw new AapeReviewError('匹配到多条导出记录，已保留原单，请联系管理员人工核实，勿重复导出。');
    if (state === 'FAILED') throw new AapeReviewError('智慧商城导出失败，请联系管理员核对原单导出记录。');
    if (state !== 'PENDING' && state !== 'COMPLETE') throw new AapeReviewError(uncertain);
    if (record && (row.export_task_id && row.export_task_id !== record.id || inv.baseline_ids.includes(record.id))) {
      throw new AapeReviewError(uncertain);
    }
    if (record?.id && record.fileName && record.createTime && row.state === 'EXPORT_SUBMITTING') {
      if (Date.parse(exportTime(record.createTime)) < Date.parse(inv.submitted_after)) throw new AapeReviewError(uncertain);
      row = owned(await api.updateExportState(taskId, {phase: 'EXPORT_SUBMITTED', export_task_id: record.id,
        export_file_name: record.fileName, export_created_at: exportTime(record.createTime)}), employee);
      if (row.state !== 'EXPORT_SUBMITTED') throw new AapeReviewError(uncertain);
      progress(row, '已找到原单导出记录，正在等待导出完成…');
    }
    if (state === 'PENDING') {
      await waitForExport(signal);
      continue;
    }
    if (!record || row.state !== 'EXPORT_SUBMITTED' || !record.fileName || !record.createTime ||
        !/^[1-9]\d*$/.test(record.id) || row.export_task_id !== record.id) {
      throw new AapeReviewError(uncertain);
    }
    progress(row, '正在下载并校验导出包…');
    const {blob, size, sha256} = await downloadCaptureBlobViaChunks(scope, taskId, record.id, expectedOperatorId, signal);
    signal.throwIfAborted();
    progress(row, '正在上传导出包并核价…');
    return owned(await api.uploadCapture(taskId, blob, {
      shop_id: scope.shop_id, export_task_id: record.id, file_name: record.fileName, size, sha256, created_at: exportTime(record.createTime),
      downloaded_at: new Date().toISOString(), workbook_count: inv.expected_parts, operator_id: expectedOperatorId,
    }), employee);
  }
}
