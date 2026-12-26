import {useEffect, useRef, useState} from 'react';
import {platformTasksChanged} from '../../api/platformTasks';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {RitualsReviewError, ritualsReviewApi} from './api';
import {collectOriginal} from './collector';
import {isRitualsScope} from './constants';
import {
  canCancelRitualsTask, isActiveRitualsTask, preparationKey, prepareOnce, recoverPreparation, resolveRitualsResumeAction,
} from './recovery';
import RitualsStandardForm from './RitualsStandardForm';
import {RitualsRecordById, RitualsTaskRecord, taskLabel, usePauseCountdown} from './RitualsTaskDetailPanel';
import type {ConfirmationReview, RitualsTask, Scope} from './types';

type Operation = {kind: 'prepare'; files: File[]; review: ConfirmationReview}
  | {kind: 'collect' | 'cancel'; task: RitualsTask};

function Workbench({employee, brandId, initialBatch, sensitive}: Scope & {initialBatch: string; sensitive: boolean}) {
  const scope = {employee, brandId};
  const storageKey = preparationKey(scope);
  const [tasks, setTasks] = useState<RitualsTask[]>();
  const [current, setCurrent] = useState<RitualsTask>();
  const [historyId, setHistoryId] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [blocked, setBlocked] = useState(true);
  const [progress, setProgress] = useState('正在查询原单…');
  const [error, setError] = useState('');
  const running = useRef<AbortController | null>(null);
  const pinnedId = useRef('');
  const waiting = usePauseCountdown(current);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    const api = ritualsReviewApi({employee, brandId}, signal);
    async function load() {
      setBlocked(true);
      setError('');
      setProgress('正在查询原单…');
      const recovered = await recoverPreparation(api, storageKey, signal);
      if (recovered) pinnedId.current = recovered.task_id;
      const list = await api.listTasks();
      const active = list.find(isActiveRitualsTask);
      const id = pinnedId.current || active?.task_id;
      const original = recovered ?? (id ? await api.getTask(id) : undefined);
      signal.throwIfAborted();
      if (localStorage.getItem(storageKey) !== null)
        throw new RitualsReviewError('其他窗口正在提交标准，请先查询原单。');
      pinnedId.current = original?.task_id ?? '';
      setCurrent(original);
      setTasks(list);
      setBlocked(false);
    }
    load().catch(failure => {
      if (!signal.aborted) setError(failure instanceof RitualsReviewError ? failure.message :
        '未能核对在途任务，请检查网络和浏览器存储后查询原单，勿重复建单。');
    }).finally(() => {
      if (!signal.aborted) setProgress('');
    });
    return () => {
      controller.abort();
      running.current?.abort();
    };
  }, [employee, brandId, storageKey, attempt]);

  async function run(operation: Operation) {
    if (running.current || progress || blocked || sensitive) return;
    const controller = new AbortController();
    const {signal} = controller;
    const api = ritualsReviewApi(scope, signal);
    running.current = controller;
    setError('');
    setProgress(operation.kind === 'prepare' ? '正在核对原单并冻结标准…' : '正在核对原单状态…');
    async function perform() {
      signal.throwIfAborted();
      if (operation.kind === 'prepare')
        return prepareOnce(api, storageKey, signal, operation.files, operation.review);
      const latest = await api.getTask(operation.task.task_id);
      signal.throwIfAborted();
      if (!canCancelRitualsTask(latest) || latest.state !== operation.task.state ||
          latest.revision !== operation.task.revision || latest.standard_sha256 !== operation.task.standard_sha256)
        return latest;
      if (operation.kind === 'cancel') return api.cancelTask(latest.task_id);
      setProgress('正在核对双渠道店铺、插件授权和登录状态…');
      return collectOriginal(api, latest, signal, (text, started) => {
        if (started) setCurrent(started);
        setProgress(text);
      });
    }
    try {
      const task = navigator.locks?.request ? await navigator.locks.request(storageKey, {ifAvailable: true}, lock => {
        if (!lock) throw new RitualsReviewError('其他窗口正在处理该原单，请等待并查询原单。');
        return perform();
      }) : await perform();
      signal.throwIfAborted();
      pinnedId.current = task.task_id;
      setCurrent(task);
      setTasks(list => [task, ...(list ?? []).filter(item => item.task_id !== task.task_id)]);
      window.dispatchEvent(new Event(platformTasksChanged));
    } catch (failure) {
      if (signal.aborted) return;
      const rejected = operation.kind === 'prepare' && failure instanceof RitualsReviewError && failure.status === 422;
      setBlocked(!rejected);
      setError(failure instanceof RitualsReviewError ? failure.message : '操作结果未确认，请先查询原单，勿重复提交。');
    } finally {
      running.current = null;
      if (!signal.aborted) setProgress('');
    }
  }

  const active = current && isActiveRitualsTask(current);
  const action = current && resolveRitualsResumeAction(current);
  const history = (tasks ?? []).filter(task => task.task_id !== current?.task_id);
  const disabled = blocked || !!progress || sensitive;
  return <section className="rituals-review" aria-label="Rituals 上新核价">
    <h3>Rituals 上新核价</h3>
    {current && <RitualsTaskRecord key={current.task_id} scope={scope} task={current}/>}
    {active && <>
      {action === 'WAIT_COLLECTING' ? !progress && <p>原单正在采集或等待提交结果。请查询原单进度，勿重新采集。</p> :
        current.file_archive?.inputs?.state !== 'VERIFIED' ? <p>原件归档尚未确认，请稍后查询原单。</p> :
        <p>请在当前浏览器登录智慧商城后台，打开微信小店商品列表。采集期间请保持原店铺和页签不变。</p>}
      <div className="rituals-line">
        {(action === 'COLLECT' || action === 'RETRY_AFTER_PAUSE') && current.file_archive?.inputs?.state === 'VERIFIED' &&
          <button className="dw-button rituals-primary" type="button" disabled={disabled || waiting}
            onClick={() => run({kind: 'collect', task: current})}>
            {action === 'RETRY_AFTER_PAUSE' ? '继续原单采集' : '开始原单采集'}
          </button>}
        {canCancelRitualsTask(current) && <button className="dw-button" type="button" disabled={disabled}
          onClick={() => run({kind: 'cancel', task: current})}>取消原单</button>}
      </div>
    </>}
    {tasks && !current && <div hidden={blocked}>
      <RitualsStandardForm scope={scope} initialBatch={initialBatch} busy={disabled}
        onPrepare={(files, review) => run({kind: 'prepare', files, review})}/>
    </div>}
    {progress && <p role="status">{progress}</p>}
    {error && <p role="alert">{error}</p>}
    {(blocked || active) && !progress && <button type="button" className="dw-button"
      onClick={() => setAttempt(n => n + 1)}>查询原单</button>}
    {!!history.length && <details>
      <summary>历史核价记录（{history.length}）</summary>
      <div className="rituals-stack">
        <label>选择原单<select value={historyId} onChange={event => setHistoryId(event.target.value)}>
          <option value="">请选择核价记录</option>
          {history.map(task => <option value={task.task_id} key={task.task_id}>{taskLabel(task)}</option>)}
        </select></label>
        {history.some(task => task.task_id === historyId) &&
          <RitualsRecordById key={historyId} scope={scope} taskId={historyId}/>}
      </div>
    </details>}
  </section>;
}

export default function RitualsLaunchPanel({employee, brandId, application, taskName, sensitive}: WorkbenchLaunchContext) {
  if (!employee || !isRitualsScope(brandId, application.application_id) ||
      !application.actions.includes('view') || !application.actions.includes('execute'))
    return <p role="alert">当前账号无权执行此核价任务。</p>;
  return <Workbench key={employee} employee={employee} brandId={brandId} initialBatch={taskName.trim()} sensitive={sensitive}/>;
}
