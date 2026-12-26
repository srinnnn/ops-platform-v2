import {platformTasksChanged} from '../../api/platformTasks';
import {check, ReviewError, taskId, type ReviewApi, type Setup} from './api';
import {collect, preflight, type Monitor} from './collector';
import type {Binding, Freeze, Job, Preparation, Task} from './types';

export interface Submission {
  file: File;
  fingerprint: string;
  plan: Freeze;
  setup: Setup;
}
interface Pending {
  key?: string;
  id?: string;
  fingerprint?: string;
  plan?: Freeze;
  setup?: Setup;
  phase: 'archive'|'freeze'|'dispatch'|'create'|'queued'|'claim';
}
export type Outcome = {kind: 'ready'} | {kind: 'waiting'; message: string} | {kind: 'done'; task: Task};
const terminal = new Set(['COMPLETED', 'EXECUTION_COMPLETED', 'CANCELLED', 'FAILED']);
const unresolved = '原任务结果待核实，已保留原单，暂不可重复创建。';

function isActiveTask(item: Task) {
  if (!item.execution_contract || item.execution_contract === 'af-hco-review-v1') {
    // 旧预览和桌面任务没有浏览器作业，旧作业结束后顶层状态也可能未同步。
    return Boolean(item.browser_job && !terminal.has(item.browser_job.status));
  }
  return !terminal.has(item.state) || Boolean(item.browser_job && item.browser_job.status !== item.state);
}

function bindingFor(task: Task): Binding {
  check(task.execution_device === 'browser' && task.preparation_state === 'FROZEN' &&
    task.parameters?.activity_id && task.preview_sha256);
  return {preparation_id: taskId(task.task_id), activity_id: task.parameters.activity_id, preview_sha256: task.preview_sha256};
}

function verifyJob(api: ReviewApi, job: Job, binding: Binding, execution?: string) {
  check(job.brand === api.scope.brand && job.activity_id === binding.activity_id &&
    job.preview_sha256 === binding.preview_sha256 && job.preparation_id === binding.preparation_id &&
    (!execution || job.execution_id === execution));
}

function verified(preparation: Preparation | undefined, key: string, employee: string) {
  check(preparation && preparation.key === key && preparation.employee_id === employee);
  if (preparation.original_state !== 'VERIFIED' || !preparation.file_id)
    throw new ReviewError('正在等待原表归档回执，请保留原单。');
  return taskId(preparation.task_id);
}

// Persist intent BEFORE each non-repeatable request. No workbook bytes, capture or claim are stored.
export async function runReview(api: ReviewApi, employee: string, monitor: Monitor, submit?: Submission): Promise<Outcome> {
  const storage = 'af-hco-review:' + employee + ':' + api.scope.brand_id;
  const {signal} = api;
  if (!navigator.locks?.request) throw new ReviewError('无法核对其他窗口的任务，请使用 Chrome 打开原任务。');
  return navigator.locks.request(storage, {ifAvailable: true}, async (lock): Promise<Outcome> => {
    signal.throwIfAborted();
    if (!lock) return {kind: 'waiting', message: '其他窗口正在处理原单，请在原窗口查看进度。'};
    let saved = localStorage.getItem(storage);
    let pending: Pending | undefined = saved === null ? undefined : JSON.parse(saved);
    if (saved !== null) check(pending && (pending.key || pending.id));
    function unchanged() {
      signal.throwIfAborted();
      if (localStorage.getItem(storage) !== saved) throw new ReviewError('本地原单记录有变化，请核对原任务。');
    }
    function save(record: Pending) {
      unchanged();
      saved = JSON.stringify(record);
      localStorage.setItem(storage, saved);
      return record;
    }
    function done(task: Task): Outcome {
      unchanged();
      check(task.employee_id === employee && terminal.has(task.state) &&
        (!task.browser_job || (task.browser_job.status === task.state &&
          task.browser_job.preparation_id === task.task_id && task.browser_job.brand === api.scope.brand &&
          task.browser_job.execution_id === task.execution_id)));
      localStorage.removeItem(storage);
      window.dispatchEvent(new Event(platformTasksChanged));
      return {kind: 'done', task};
    }

    // A missing local record alone never authorizes a new task. Check every page for this owner.
    let row: Task;
    let fresh = false;
    if (!pending) {
      const active = (await api.list(employee)).filter(isActiveTask);
      if (active.length > 1) throw new ReviewError('发现多条在途记录，请在任务列表核对原单。');
      if (active.length) {
        row = await api.task(active[0].task_id);
        check(row.employee_id === employee && row.browser_job && row.execution_id &&
          row.browser_job.execution_id === row.execution_id && row.browser_job.status === row.state);
        pending = save({id: row.task_id, phase: 'queued'});
      } else {
        if (!submit) return {kind: 'ready'};
        monitor.message('正在核对插件、店铺和活动编号…');
        await preflight(api, submit.plan.parameters.activity_id);
        const key = crypto.randomUUID();
        pending = save({key, phase: 'archive', plan: submit.plan, setup: submit.setup, fingerprint: submit.fingerprint});
        monitor.message('正在归档原表…');
        const upload = await api.archive(submit.file, submit.plan.header_row, key);
        check(upload.standard_sha256 === pending.fingerprint);
        const id = verified(upload.preparation, key, employee);
        pending = save({...pending, id, phase: 'freeze'});
        row = await api.freeze(id, key, submit.plan);
        fresh = true;
      }
    } else {
      row = pending.key ? await api.lookup(pending.key) : await api.task(taskId(pending.id!));
      check(row.employee_id === employee && (!pending.id || pending.id === row.task_id) &&
        (!pending.fingerprint || row.standard_sha256 === pending.fingerprint));
      if (terminal.has(row.state)) return done(row);
      if (pending.phase === 'archive') {
        check(pending.key && pending.plan && row.preparation_state === 'DRAFT');
        const id = verified(await api.archived(pending.key), pending.key, employee);
        check(id === row.task_id);
        const {key, plan} = pending;
        pending = save({...pending, id, phase: 'freeze'});
        row = await api.freeze(id, key, plan);
      }
    }
    check(row.employee_id === employee);
    const binding = bindingFor(row);
    const id = row.task_id;
    // A validated freeze permits first dispatch. A lost dispatch response permits GET only.
    const current = pending;
    check(current?.id === id);
    if (current.plan) {
      check(row.standard_sha256 === current.fingerprint && row.preview_sha256 === current.plan.preview_sha256 &&
        row.dispatch_issued_at === current.plan.dispatch_issued_at && row.scheduled_for === current.plan.scheduled_for &&
        row.parameters?.activity_id === current.plan.parameters.activity_id);
    }
    let job = row.browser_job;
    let execution = row.execution_id;
    if (!job) {
      check(row.state === 'FROZEN' && current.setup && current.plan &&
        (current.phase === 'freeze' || current.phase === 'dispatch'));
      let receipt;
      if (current.phase === 'freeze') {
        monitor.message('已冻结原表，正在创建浏览器任务…');
        save({...current, phase: 'dispatch'});
        receipt = await api.dispatch(id, current.plan, current.setup);
      } else {
        receipt = await api.receipt(id);
      }
      check(receipt.task_id === id && receipt.execution_id &&
        ['QUEUED','SCHEDULED'].includes(receipt.dispatch_state ?? receipt.status ?? ''));
      execution = taskId(receipt.execution_id);
      save({...current, phase: 'create'});
      job = await api.update('create', {...binding, task_name: current.setup.display_name, execution_id: execution});
      check(job.status === 'QUEUED');
      save({id, phase: 'queued'});
      window.dispatchEvent(new Event(platformTasksChanged));
    } else {
      check(row.state === job.status && execution && ['create','queued','claim'].includes(current.phase));
      verifyJob(api, job, binding, execution);
      job = await api.job(id);
    }
    check(execution);
    verifyJob(api, job, binding, execution);
    if (terminal.has(job.status)) {
      const latest = await api.task(id);
      check(latest.state === job.status && latest.execution_id === execution);
      return done(latest);
    }
    if (job.status !== 'QUEUED' || current.phase === 'claim') {
      return {kind: 'waiting', message: unresolved + ' 已读取 ' + job.read + ' / ' + job.total};
    }
    if (!fresh || row.scheduled_for) {
      const receipt = await api.receipt(id);
      check(receipt.execution_id === execution && receipt.task_id === id);
      if (receipt.dispatch_state === 'SCHEDULED')
        return {kind: 'waiting', message: '原单已排期，请保持页面打开，到达执行时间后将自动核对。'};
      check(receipt.dispatch_state === 'QUEUED');
      await preflight(api, binding.activity_id);
    }
    const claim_id = crypto.randomUUID().replaceAll('-', '');
    save({id, phase: 'claim'});
    const claimed = await api.update('claim', {...binding, claim_id});
    verifyJob(api, claimed, binding, execution);
    check(claimed.status === 'RUNNING' && claimed.claim_id === claim_id);
    const completed = await collect(api, binding, claim_id, monitor);
    verifyJob(api, completed, binding, execution);
    check(completed.status === 'CANCELLED' || (completed.status === 'COMPLETED' && completed.result));
    return done({...row, execution_id: execution, browser_job: completed, state: completed.status, result: completed.result});
  });
}
