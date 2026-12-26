import {BAPE_EXECUTION_CONTRACT, bapeScope} from './constants';
import {BapeReviewError, MappingRejectedError, sha256Hex, type ReviewApi} from './api';
import {bapeRpc, collectInventory, downloadCaptureBlobViaChunks, preflight} from './collector';
import type {Mapping, Task} from './types';

type Stage = Pick<Task, 'execution_contract' | 'state'>;
export function isActiveBapeTask(task: Stage) {
  return task.execution_contract === BAPE_EXECUTION_CONTRACT &&
    !['COMPLETED', 'EXECUTION_COMPLETED', 'FAILED', 'CANCELLED'].includes(task.state);
}
export function resolveResumeAction(task: Stage) {
  if (!isActiveBapeTask(task)) return 'NONE';
  switch (task.state) {
    case 'PREPARED': return 'RUN_INVENTORY';
    case 'INVENTORY_READY': return 'SUBMIT_EXPORT';
    case 'EXPORT_SUBMITTING':
    case 'EXPORT_SUBMITTED': return 'POLL_AND_CAPTURE';
    default: return 'NONE';
  }
}
export function canCancelBapeTask(task: Stage) {
  return isActiveBapeTask(task) && ['PREPARED', 'INVENTORY_READY'].includes(task.state);
}

const uncertain = '原单结果待核实，请核对智慧商城导出记录并联系管理员，勿重复提交。';
const storageError = '无法核对本机原单记录，请检查浏览器存储权限并联系管理员，勿重复创建。';
export const ledgerKey = (employee: string) => JSON.stringify([employee, ...Object.values(bapeScope)]);
interface Pending {key: string; source: string; mapping: string}

function readPending(employee: string): Pending | null {
  try {
    const raw = localStorage.getItem(ledgerKey(employee));
    if (raw === null) return null;
    const pending = JSON.parse(raw);
    if (/^[a-f0-9-]{36}$/.test(pending.key) && /^[a-f0-9]{64}$/.test(pending.source) &&
        /^[a-f0-9]{64}$/.test(pending.mapping)) return pending;
  } catch { /* A missing receipt cannot establish that a request failed. */ }
  throw new BapeReviewError(storageError);
}

function owned(row: Task, employee: string) {
  if (row.employee_id !== employee || row.execution_contract !== BAPE_EXECUTION_CONTRACT) {
    throw new BapeReviewError(uncertain);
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
    throw new BapeReviewError('原单与本机记录的原表或字段映射不符，请联系管理员核实，勿重复创建。');
  }
  return row;
}

export async function recover(api: ReviewApi, employee: string, signal: AbortSignal) {
  const pending = readPending(employee);
  let original: Task | undefined;
  if (pending) {
    original = await verifyOriginal(await api.lookupPreparation(pending.key), pending, employee);
    signal.throwIfAborted();
    if (readPending(employee)?.key !== pending.key) throw new BapeReviewError(storageError);
    if (!isActiveBapeTask(original)) localStorage.removeItem(ledgerKey(employee));
  }
  const history = await api.listTasks();
  if (history.some(row => row.employee_id !== employee)) throw new BapeReviewError(uncertain);
  const active = original && isActiveBapeTask(original) ? original : history.find(isActiveBapeTask);
  return {history, active, original};
}

export async function prepare(api: ReviewApi, employee: string, file: File, source: string, mapping: Mapping, signal: AbortSignal) {
  const digest = await mappingDigest(mapping);
  const pending = {key: crypto.randomUUID(), source, mapping: digest};
  if (readPending(employee)) throw new BapeReviewError(uncertain);
  signal.throwIfAborted();
  try {
    localStorage.setItem(ledgerKey(employee), JSON.stringify(pending));
    if (readPending(employee)?.key !== pending.key) throw new Error();
  } catch { throw new BapeReviewError(storageError); }
  try {
    return verifyOriginal(await api.createPreparation(file, mapping, pending.key), pending, employee);
  } catch (error) {
    signal.throwIfAborted();
    // These validation errors precede workspace creation. Unknown outcomes always retain the key.
    if (error instanceof MappingRejectedError && readPending(employee)?.key === pending.key) {
      localStorage.removeItem(ledgerKey(employee));
      throw error;
    }
    try {
      return verifyOriginal(await api.lookupPreparation(pending.key), pending, employee);
    } catch (lookupError) {
      throw error instanceof BapeReviewError ? error : lookupError;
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
  const {task_id: taskId, employee_id: employee} = initial;
  let row = owned(initial, employee);
  if (resolveResumeAction(row) === 'NONE') throw new BapeReviewError(uncertain);
  progress(row, '正在核对插件授权、店铺和操作员…');
  const expectedOperatorId = await preflight(row.inventory?.operator_id, signal);
  if (resolveResumeAction(row) === 'RUN_INVENTORY') {
    progress(row, '正在盘点全部商品与规格…');
    const inventory = await collectInventory(expectedOperatorId, signal);
    row = owned(await api.saveInventory(taskId, inventory), employee);
  }
  const inv = row.inventory;
  if (!inv || inv.operator_id !== expectedOperatorId || !Array.isArray(inv.baseline_ids) ||
      !Number.isFinite(Date.parse(inv.submitted_after))) throw new BapeReviewError(uncertain);
  const criteria = {taskId, expectedOperatorId, submittedAfter: inv.submitted_after, baselineIds: inv.baseline_ids};
  if (resolveResumeAction(row) === 'SUBMIT_EXPORT') {
    progress(row, '正在记录导出请求…');
    row = owned(await api.updateExportState(taskId, {phase: 'EXPORT_SUBMITTING'}), employee);
    if (row.state !== 'EXPORT_SUBMITTING') throw new BapeReviewError(uncertain);
    progress(row, '正在提交一次全量导出…');
    await bapeRpc('submitExport', {taskId, expectedOperatorId}, signal);
  }
  if (resolveResumeAction(row) !== 'POLL_AND_CAPTURE') throw new BapeReviewError(uncertain);
  progress(row, '正在核对原单的导出记录，请保留智慧商城标签页…');
  // The submit receipt only identifies the operator. The unique history match supplies the export identity.
  for (;;) {
    const {state, record} = await bapeRpc<PollResult>('pollExport', criteria, signal);
    if (state === 'AMBIGUOUS') throw new BapeReviewError('匹配到多条导出记录，已保留原单，请联系管理员人工核实，勿重复导出。');
    if (state === 'FAILED') throw new BapeReviewError('智慧商城导出失败，请联系管理员核对原单导出记录。');
    if (state !== 'PENDING' && state !== 'COMPLETE') throw new BapeReviewError(uncertain);
    if (record && (row.export_task_id && row.export_task_id !== record.id || inv.baseline_ids.includes(record.id))) {
      throw new BapeReviewError(uncertain);
    }
    if (record?.id && record.fileName && record.createTime && row.state === 'EXPORT_SUBMITTING') {
      row = owned(await api.updateExportState(taskId, {phase: 'EXPORT_SUBMITTED', export_task_id: record.id,
        export_file_name: record.fileName, export_created_at: exportTime(record.createTime)}), employee);
      if (row.state !== 'EXPORT_SUBMITTED') throw new BapeReviewError(uncertain);
      progress(row, '已找到原单导出记录，正在等待导出完成…');
    }
    if (state === 'PENDING') {
      await waitForExport(signal);
      continue;
    }
    if (!record || row.state !== 'EXPORT_SUBMITTED' || !record.fileName || !record.createTime ||
        !/^[1-9]\d*$/.test(record.id) || row.export_task_id && row.export_task_id !== record.id) {
      throw new BapeReviewError(uncertain);
    }
    progress(row, '正在下载并校验导出包…');
    const {blob, size, sha256} = await downloadCaptureBlobViaChunks(record.id, expectedOperatorId, signal);
    signal.throwIfAborted();
    progress(row, '正在上传导出包并核价…');
    return owned(await api.uploadCapture(taskId, blob, {
      export_task_id: record.id, file_name: record.fileName, size, sha256, created_at: exportTime(record.createTime),
      downloaded_at: new Date().toISOString(), workbook_count: inv.expected_parts, operator_id: expectedOperatorId,
    }), employee);
  }
}
