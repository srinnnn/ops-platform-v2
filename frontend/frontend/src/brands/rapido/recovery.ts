import {useCallback, useEffect, useRef, useState} from 'react';
import {describeError, rapidoReviewApi, RapidoReviewError, sha256Hex, unknownResult, versionChangedError, type ReviewApi} from './api';
import {rapidoCollector} from './collector';
import {RAPIDO_EXECUTION_CONTRACT, RAPIDO_SHOP_ID} from './constants';
import type {Activity, Creation, Task} from './types';

type Stage = Pick<Task, 'execution_contract' | 'operation' | 'state'>;
export function isActiveRapidoTask(item: Stage) {
  return item.execution_contract === RAPIDO_EXECUTION_CONTRACT &&
    (item.operation === 'coupon' || item.operation === 'promotion_review') &&
    !['COMPLETED', 'EXECUTION_COMPLETED', 'FAILED', 'CANCELLED'].includes(item.state);
}
export function canCancelRapidoTask(item: Stage) {
  return isActiveRapidoTask(item) && item.operation === 'coupon' && item.state === 'PREPARED';
}

const storageError = '无法核对本机原单记录，请检查浏览器存储权限并联系管理员，勿重复建单。';
const ledger = (employee: string) => JSON.stringify([RAPIDO_EXECUTION_CONTRACT, RAPIDO_SHOP_ID, employee]);
interface Pending {operation: Creation; fingerprint: string; key: string}

function readPending(employee: string): Pending | null {
  try {
    const raw = localStorage.getItem(ledger(employee));
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (['coupon', 'promotion_review', 'promotion_standard'].includes(value.operation) &&
        typeof value.fingerprint === 'string' && value.fingerprint && /^[a-f0-9-]{36}$/.test(value.key)) return value;
  } catch { /* Storage failure cannot rule out a previous submission. */ }
  throw new RapidoReviewError(storageError);
}

export function getOrCreateIdempotencyKey(employee: string, operation: Creation, fingerprint: string) {
  const pending = readPending(employee);
  if (pending) {
    if (pending.operation !== operation || pending.fingerprint !== fingerprint) throw new RapidoReviewError(unknownResult);
    return pending.key;
  }
  const key = crypto.randomUUID();
  try {
    localStorage.setItem(ledger(employee), JSON.stringify({operation, fingerprint, key}));
    if (readPending(employee)?.key === key) return key;
  } catch { /* Never submit without a durable key. */ }
  throw new RapidoReviewError(storageError);
}

export function clearIdempotencyKey(employee: string, operation: Creation, fingerprint: string, key?: string) {
  const current = readPending(employee);
  if (current?.operation !== operation || current.fingerprint !== fingerprint || (key && current.key !== key)) return;
  try { localStorage.removeItem(ledger(employee)); } catch { throw new RapidoReviewError(storageError); }
}

export function fingerprintOf(value: unknown) {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(value)));
}

export function promotionFingerprint(scope: Activity) {
  return fingerprintOf([scope.rule_id, scope.kind, scope.name, scope.starts_at, scope.ends_at]);
}

export function standardFingerprint(ruleId: string, version: number, digest: string) {
  return [ruleId, version, digest].join('/');
}

async function verifyReceipt(api: ReviewApi, employee: string, pending: Pending) {
  // Confirmed standards are indexed by activity and version on the server.
  const matches = pending.operation === 'promotion_standard'
    ? (await api.standards(pending.fingerprint.split('/')[0])).filter(item =>
      standardFingerprint(item.scope.rule_id, item.version, item.standard_sha256) === pending.fingerprint)
    : await api.listTasks(pending.key);
  if (matches.length !== 1) throw new RapidoReviewError(unknownResult);
  const task = await api.getTask(matches[0].task_id);
  const {operation, fingerprint, key} = pending;
  if (task.operation !== operation || task.execution_contract !== RAPIDO_EXECUTION_CONTRACT ||
      task.employee_id !== employee || await taskFingerprint(task) !== fingerprint) {
    throw new RapidoReviewError(unknownResult);
  }
  api.signal.throwIfAborted();
  clearIdempotencyKey(employee, operation, fingerprint, key);
  return task;
}

function taskFingerprint(task: Task) {
  if (task.operation === 'coupon') return fingerprintOf(task.coupon_ids);
  if (task.operation === 'promotion_standard' && task.scope && task.standard_sha256 && task.version) {
    return standardFingerprint(task.scope.rule_id, task.version, task.standard_sha256);
  }
  if (task.operation === 'promotion_review' && task.scope) return promotionFingerprint(task.scope);
  throw new RapidoReviewError(unknownResult);
}

export async function recover(api: ReviewApi, employee: string) {
  const pending = readPending(employee);
  const original = pending ? await verifyReceipt(api, employee, pending) : undefined;
  const history = await api.listTasks();
  if (original && !history.some(item => item.task_id === original.task_id)) history.unshift(original);
  const active = history.find(isActiveRapidoTask);
  const selected = active && active.task_id !== original?.task_id ? await api.getTask(active.task_id) : original;
  return {history, selected};
}

// Only one creation may be unresolved for this employee. An empty lookup never authorizes a retry.
export async function createOnce<T>(api: ReviewApi, employee: string, operation: Creation, fingerprint: string,
  submit: (key: string) => Promise<T>) {
  api.signal.throwIfAborted();
  if (readPending(employee)) throw new RapidoReviewError(unknownResult);
  const key = getOrCreateIdempotencyKey(employee, operation, fingerprint);
  try {
    const result = await submit(key);
    api.signal.throwIfAborted();
    clearIdempotencyKey(employee, operation, fingerprint, key);
    return result;
  } catch (error) {
    if (error instanceof RapidoReviewError &&
        (['CSRF_REQUIRED', 'STANDARD_VERSION_CONFLICT', 'STANDARD_ACTIVITY_MISMATCH'].includes(error.code) || error.status === 422)) {
      clearIdempotencyKey(employee, operation, fingerprint, key);
    }
    throw error;
  }
}

// A lost reply may conceal a successful transition. Read the same task, never replay the write.
export async function updateOriginal(api: ReviewApi, task: Task, onTask: (next: Task) => void, write: () => Promise<Task>) {
  try {
    onTask(await write());
  } catch (error) {
    api.signal.throwIfAborted();
    const latest = await api.getTask(task.task_id).catch(() => undefined);
    if (latest && (latest.revision > task.revision || latest.state !== task.state)) onTask(latest);
    if (error instanceof RapidoReviewError && error.code === 'STANDARD_VERSION_CHANGED' && latest?.state === 'PREPARED') {
      throw versionChangedError();
    }
    throw error;
  }
}

export async function collectPrepared(api: ReviewApi, task: Task, onTask: (next: Task) => void, resume = false) {
  if (!isActiveRapidoTask(task) || task.state !== 'PREPARED') throw new RapidoReviewError(unknownResult);
  if (resume && task.operation === 'promotion_review' && task.scope) {
    const [latest] = await api.standards(task.scope.rule_id);
    if ((latest?.version ?? null) !== task.expected_standard_version ||
        (latest?.standard_sha256 ?? null) !== (task.expected_standard_sha256 ?? null)) throw versionChangedError();
  }
  await rapidoCollector.preflight(api.signal);
  if (task.operation === 'coupon' && task.coupon_ids?.length && task.standard_sha256) {
    const packet = await rapidoCollector.collectCoupons(task.coupon_ids, task.task_id, task.standard_sha256, api.signal);
    return updateOriginal(api, task, onTask, () => api.captureCoupon(task.task_id, packet));
  }
  if (task.operation === 'promotion_review' && task.scope) {
    const capture = await rapidoCollector.collectPromotion(task.scope, api.signal);
    return updateOriginal(api, task, onTask, () => api.capturePromotion(task.task_id, capture));
  }
  throw new RapidoReviewError('原单缺少冻结的采集范围，请联系管理员核实。');
}

export type Job = (api: ReviewApi) => Promise<void>;
export type Run = (message: string, job: Job, exclusive?: boolean) => void;
export type StartReview = (request: {couponIds: string[]} | {scope: Activity}) => void;

export function useRapidoWork(employee: string) {
  const running = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => () => {
    running.current?.abort();
    running.current = null;
  }, [employee]);
  const run: Run = useCallback((message, job, exclusive = false) => {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    const {signal} = controller;
    const api = rapidoReviewApi(employee, signal);
    setBusy(message);
    setError('');
    async function execute() {
      if (!exclusive) return job(api);
      if (!navigator.locks?.request) throw new RapidoReviewError('请使用支持多窗口任务保护的 Chrome 浏览器。');
      await navigator.locks.request(ledger(employee), {ifAvailable: true}, async lock => {
        signal.throwIfAborted();
        if (!lock) throw new RapidoReviewError('另一窗口正在处理原单，请回到原窗口核对。');
        await job(api);
      });
    }
    void execute().catch(reason => {
      if (!signal.aborted) setError(describeError(reason));
    }).finally(() => {
      if (running.current === controller) {
        running.current = null;
        setBusy('');
      }
    });
  }, [employee]);
  return {run, busy, error};
}
