import {InvalidInput, ReviewError, uncertain, type ReviewApi} from './api';
import {COLUMBIA_APPLICATION_ID, COLUMBIA_BRAND_ID, operations} from './constants';
import type {Operation, Submission, Task} from './types';

const storageError = '无法核对本机原单记录，请检查浏览器存储权限并联系管理员，勿重复提交。';
interface Pending {
  operation: Operation;
  key?: string;
  id?: string;
  sending?: 'capture' | 'cancel' | 'start';
}
const ledger = (employee: string) => JSON.stringify([employee, COLUMBIA_BRAND_ID, COLUMBIA_APPLICATION_ID]);

export function terminal(task: Task) {
  return ['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.state);
}

export function canCancel(task: Task) {
  return task.state === 'PREPARED' && (task.operation === 'coupon' || task.operation === 'web') &&
    task.retention_state !== 'DETAIL_PRUNED';
}

function read(employee: string): Pending | undefined {
  try {
    const stored = localStorage.getItem(ledger(employee));
    if (stored === null) return;
    const pending = JSON.parse(stored);
    if ((pending.key || pending.id) && (!pending.key || /^[a-f0-9-]{36}$/.test(pending.key)) &&
        (!pending.id || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(pending.id)) &&
        (Object.hasOwn(operations, pending.operation) || pending.operation === 'fixed-price-custom') &&
        (!pending.sending || (pending.id && ['capture','cancel','start'].includes(pending.sending)))) return pending;
  } catch { /* An unreadable record cannot authorize a new submission. */ }
  throw new ReviewError(storageError);
}

function save(employee: string, previous: Pending | undefined, next?: Pending) {
  try {
    if (JSON.stringify(read(employee)) !== JSON.stringify(previous)) throw new Error();
    if (next) localStorage.setItem(ledger(employee), JSON.stringify(next));
    else localStorage.removeItem(ledger(employee));
    if (JSON.stringify(read(employee)) !== JSON.stringify(next)) throw new Error();
  } catch { throw new ReviewError(storageError); }
}

export async function exclusive<T>(employee: string, signal: AbortSignal, work: () => Promise<T>) {
  if (!employee || !navigator.locks?.request) throw new ReviewError('无法安全核对原单，请登录后使用 Chrome 打开工作台。');
  return navigator.locks.request(ledger(employee), {mode: 'exclusive', signal}, async () => {
    signal.throwIfAborted();
    return work();
  });
}

function reconcile(employee: string, pending: Pending | undefined, task: Task) {
  if (task.employee_id !== employee || (pending && (task.operation !== pending.operation ||
      (pending.id && task.task_id !== pending.id) || (task.idempotency_key && task.idempotency_key !== pending.key)))) {
    throw new ReviewError(uncertain);
  }
  if (terminal(task)) {
    if (pending) save(employee, pending);
  } else {
    if (pending?.sending && !(pending.sending === 'start' && task.state === 'COLLECTING')) {
      throw new ReviewError(uncertain);
    }
    save(employee, pending, {key: pending?.key, operation: task.operation, id: task.task_id});
  }
  return task;
}

// Caller holds the per-employee Web Lock across lookup, decision and write.
export async function recover(api: ReviewApi, employee: string) {
  const pending = read(employee);
  let id = pending?.id;
  if (!id) {
    const rows = await api.list(pending?.key);
    const matches = pending ? rows : rows.filter(row => !terminal(row));
    if (!pending && !matches.length) return;
    if (matches.length !== 1) throw new ReviewError(uncertain);
    id = matches[0].task_id;
  }
  return reconcile(employee, pending, await api.get(id));
}

export async function create(api: ReviewApi, employee: string, input: Submission, signal: AbortSignal) {
  const existing = await recover(api, employee);
  if (existing) return existing;
  const key = crypto.randomUUID();
  const pending = {key, operation: input.operation};
  signal.throwIfAborted();
  save(employee, undefined, pending);
  let task: Task;
  try {
    task = await api.create(input, key);
  } catch (error) {
    signal.throwIfAborted();
    // Workbook validation completes before the service creates a workspace.
    if (error instanceof InvalidInput) {
      save(employee, pending);
      throw error;
    }
    if (read(employee)?.key !== key) throw new ReviewError(storageError);
    const original = await recover(api, employee);
    if (!original) throw new ReviewError(uncertain);
    return original;
  }
  return reconcile(employee, pending, task);
}

export async function advance(api: ReviewApi, employee: string, shown: Task, action: 'start' | 'cancel' | 'capture',
  signal: AbortSignal, records?: object[]) {
  const pending = read(employee);
  if (pending?.id !== shown.task_id || pending.sending || shown.operation !== pending.operation) throw new ReviewError(uncertain);
  const current = await api.get(shown.task_id);
  if (current.state !== shown.state || current.operation !== shown.operation || current.retention_state === 'DETAIL_PRUNED' ||
      (action === 'capture' ? current.state !== 'COLLECTING' || !records?.length : !canCancel(current))) {
    throw new ReviewError(uncertain);
  }
  const sending = {...pending, sending: action};
  signal.throwIfAborted();
  save(employee, pending, sending);
  try {
    const next = action === 'capture' ? await api.capture(current.task_id, records!) :
      await api.change(current.task_id, action === 'start' ? 'COLLECTING' : 'CANCELLED');
    return reconcile(employee, sending, next);
  } catch (error) {
    signal.throwIfAborted();
    if (action === 'capture' && error instanceof InvalidInput) {
      save(employee, sending, pending);
      throw error;
    }
    if (read(employee)?.id !== shown.task_id) throw new ReviewError(storageError);
    const original = await recover(api, employee);
    if (!original) throw new ReviewError(uncertain);
    return original;
  }
}
