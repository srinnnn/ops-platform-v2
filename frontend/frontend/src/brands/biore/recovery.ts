import {MappingRejected, ReviewError, uncertain, type ReviewApi} from './api';
import {BIORE_BRAND_ID, BIORE_REVIEW_APPLICATION_ID} from './constants';
import {collect, CollectionFailure} from './collector';
import type {Mapping, Task} from './types';

export const ledgerKey = (employee: string) => JSON.stringify([employee, BIORE_BRAND_ID, BIORE_REVIEW_APPLICATION_ID]);
const storageError = '无法核实本机原单记录，请检查浏览器存储权限并联系管理员，勿重复创建。';
export const terminal = (row: Task) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(row.state);
export const prepared = (row: Task) => row.state === 'PREPARED' && row.original_ready === true &&
  !row.received_at && !row.capture_sha256 && row.retention_state !== 'DETAIL_PRUNED';
const reading = (row: Task) => row.state === 'COLLECTING' && !row.received_at && !row.capture_sha256 &&
  row.retention_state !== 'DETAIL_PRUNED';

interface Receipt {
  key?: string;
  taskId?: string;
  phase: 'CREATING' | 'READING' | 'WRITING';
}

function read(employee: string): Receipt | null {
  try {
    const raw = localStorage.getItem(ledgerKey(employee));
    if (raw === null) return null;
    const value: Receipt = JSON.parse(raw);
    if (value.key != null && !/^[a-f0-9-]{36}$/.test(value.key)) throw new Error();
    if (value.phase === 'CREATING' && value.key && !value.taskId) return value;
    if (['READING', 'WRITING'].includes(value.phase) && typeof value.taskId === 'string' &&
        /^[A-Za-z0-9_-]{1,128}$/.test(value.taskId)) return value;
  } catch { /* 存储不可读时不能当作空记录。 */ }
  throw new ReviewError(storageError);
}

function save(employee: string, receipt: Receipt | null) {
  try {
    const key = ledgerKey(employee);
    if (receipt) localStorage.setItem(key, JSON.stringify(receipt));
    else localStorage.removeItem(key);
    if (JSON.stringify(read(employee)) !== JSON.stringify(receipt)) throw new Error();
  } catch { throw new ReviewError(storageError); }
}

export async function recover(api: ReviewApi, employee: string, signal: AbortSignal) {
  const pending = read(employee);
  const history = await api.list();
  const original = pending?.key ? await api.lookup(pending.key) :
    pending?.taskId ? await api.getTask(pending.taskId) : undefined;
  if (pending?.taskId && original?.task_id !== pending.taskId) throw new ReviewError(uncertain);
  const other = history.find(row => row.task_id !== original?.task_id && !terminal(row));
  const current = original && !terminal(original) ? original : other && await api.getTask(other.task_id);
  const active = current && !terminal(current) ? current : undefined;
  signal.throwIfAborted();
  if (JSON.stringify(read(employee)) !== JSON.stringify(pending)) throw new ReviewError(storageError);
  if (original && terminal(original)) save(employee, null);
  // 仅凭清单恢复采集中任务时，记住任务号供下次只读核对，不能假定尚未回传。
  if (active && active.task_id !== original?.task_id && active.state === 'COLLECTING') {
    save(employee, {taskId: active.task_id, phase: 'WRITING'});
  }
  const canRead = active && reading(active) && pending?.phase === 'READING' && active.task_id === pending.taskId;
  const canStart = active && prepared(active) && (!pending?.taskId || pending.taskId !== active.task_id);
  return {history, original: active ? original : current ?? original, active, canRead, canStart};
}

export async function prepare(api: ReviewApi, employee: string, file: File, mapping: Mapping, signal: AbortSignal) {
  if (read(employee)) throw new ReviewError(uncertain);
  const key = crypto.randomUUID();
  save(employee, {key, phase: 'CREATING'});
  try {
    return await api.create(file, mapping, key);
  } catch (error) {
    signal.throwIfAborted();
    if (read(employee)?.key !== key) throw new ReviewError(storageError);
    if (error instanceof MappingRejected) {
      save(employee, null);
      throw error;
    }
    return api.lookup(key);
  }
}

export async function runReview(api: ReviewApi, initial: Task, signal: AbortSignal,
  action: 'start' | 'resume' | 'cancel', progress: (row: Task, message: string, writing: boolean) => void) {
  const {employee_id: employee, task_id: taskId} = initial;
  const receipt = read(employee);
  if (receipt?.taskId && receipt.taskId !== taskId) throw new ReviewError(uncertain);
  const mark = (phase: 'READING' | 'WRITING') => {
    signal.throwIfAborted();
    save(employee, {key: receipt?.key, taskId, phase});
  };
  if (action === 'resume') {
    if (receipt?.phase !== 'READING' || !reading(initial)) throw new ReviewError(uncertain);
  } else if (!prepared(initial) || receipt?.taskId) throw new ReviewError(uncertain);
  if (action === 'cancel') {
    mark('WRITING');
    return api.transition(taskId, {phase: 'CANCELLED'});
  }
  // 只有尚未发起回传的只读阶段可以在刷新后自动接续。
  mark('READING');
  const row = action === 'resume' ? initial : await api.transition(taskId, {phase: 'COLLECTING'});
  signal.throwIfAborted();
  if (!reading(row) || !row.plan?.entries.length) throw new ReviewError(uncertain);
  let packet;
  try {
    packet = await collect(row.plan.entries, signal, message => progress(row, message, false));
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof CollectionFailure)) throw error;
    mark('WRITING');
    progress(row, '正在记录采集失败原因…', true);
    return api.transition(taskId, {phase: 'FAILED', reason: error.reason});
  }
  mark('WRITING');
  progress(row, '正在回传采集结果并核验…', true);
  return api.capture(taskId, packet);
}
