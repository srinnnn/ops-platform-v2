import {RITUALS_EXECUTION_CONTRACT} from './constants';
import {RitualsReviewError, type RitualsApi} from './api';
import type {ConfirmationReview, RitualsTask, Scope} from './types';

export function isActiveRitualsTask(task: RitualsTask) {
  return task.execution_contract === RITUALS_EXECUTION_CONTRACT &&
    ['PREPARED', 'COLLECTING', 'PAUSED'].includes(task.state);
}

export function canCancelRitualsTask(task: RitualsTask) {
  return isActiveRitualsTask(task) && task.state !== 'COLLECTING' &&
    !task.capture_sha256 && task.result == null && task.review_result == null;
}

export function resolveRitualsResumeAction(task: RitualsTask) {
  if (!isActiveRitualsTask(task)) return 'NONE';
  if (!canCancelRitualsTask(task)) return 'WAIT_COLLECTING';
  return task.state === 'PREPARED' ? 'COLLECT' : 'RETRY_AFTER_PAUSE';
}

const pendingMessage = '标准提交结果尚未确认，请查询原单。原提交编号已保留，请勿重复建单。';
const changed = () => new RitualsReviewError('原单记录已变化，请查询原单，勿重复提交。');

export function preparationKey(scope: Scope) {
  return [RITUALS_EXECUTION_CONTRACT, scope.brandId, scope.employee].join(':');
}

// 本地只存幂等键。未收到回包或查询为空时保留原键。
export async function recoverPreparation(api: RitualsApi, storageKey: string, signal: AbortSignal) {
  const key = localStorage.getItem(storageKey);
  if (key === null) return null;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(key)) throw changed();
  const task = await api.lookupPreparation(key).catch(() => null);
  signal.throwIfAborted();
  if (!task) throw new RitualsReviewError(pendingMessage);
  if (localStorage.getItem(storageKey) !== key) throw changed();
  localStorage.removeItem(storageKey);
  return task;
}

export async function prepareOnce(api: RitualsApi, storageKey: string, signal: AbortSignal,
  files: File[], review: ConfirmationReview) {
  if (localStorage.getItem(storageKey) !== null) throw changed();
  const active = (await api.listTasks()).find(isActiveRitualsTask);
  signal.throwIfAborted();
  if (active) return api.getTask(active.task_id);
  if (localStorage.getItem(storageKey) !== null) throw changed();
  const key = crypto.randomUUID();
  localStorage.setItem(storageKey, key);
  if (localStorage.getItem(storageKey) !== key) throw changed();
  let task: RitualsTask;
  try {
    task = await api.createPreparation(files, review, key);
  } catch (failure) {
    if (!signal.aborted && failure instanceof RitualsReviewError && failure.status === 422 &&
        localStorage.getItem(storageKey) === key) {
      // 冻结前的校验明确拒绝了这次请求，允许修改表单。
      localStorage.removeItem(storageKey);
      throw failure;
    }
    throw new RitualsReviewError(pendingMessage);
  }
  signal.throwIfAborted();
  if (localStorage.getItem(storageKey) !== key) throw changed();
  localStorage.removeItem(storageKey);
  return task;
}
