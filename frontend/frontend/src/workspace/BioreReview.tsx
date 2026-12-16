import ReviewComputerStart from './ReviewComputerStart';
import {TaskTiming} from './TaskTiming';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { ApiError } from '../api/core';
import {getOperation} from '../api/operations';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {
  bioreApp,
  bioreBrand,
  createTask,
  bindAndDispatch,
  bindTask,
  confirmReview,
  dispatchTask, scheduleReview,
  referenceId,
  reviewState,
  taskDetail,
  taskPage,
  type ReviewTask,
} from '../api/p4';
import type { Preview } from '../api/biore-types';
import BiorePreparation, { EvidenceRows } from './BiorePreparation';
import BioreSourceReview from './BioreSourceReview';
import ReviewArchive from './ReviewArchive';
import UiIcon from '../ui/UiIcon.jsx';
import {saveReviewLogin,savePreparationLogin,clearReviewLogin,findLocalPreparation,bindLocalPreparation,clearLocalPreparation} from './reviewNavigation';
import {isExecutionNameRequest,saveExecutionName,type ExecutionNameRequest} from '../api/executionNames';
import {isNotificationRequest,saveTaskNotification,type NotificationPreference,type NotificationRequest} from '../api/taskNotifications';
import { executionStates } from './reviewExecution';
import './biore-review.css';

const executionSteps = ['任务准备', '等待执行', '执行复查', '执行结束'];

function ExecutionProgress({ state }: { state?: string }) {
  const { label, step, tone } = executionStates.get(state ?? '') ?? { label: '待确认' };

  return (
    <div className="biore-execution-progress">
      <div className="biore-progress-heading">
        <strong>执行进度</strong>
        <span role="status" data-tone={tone}>{label}</span>
      </div>
      <div
        className="biore-progress-steps"
        role="progressbar"
        aria-label="复查执行进度"
        aria-valuemin={1}
        aria-valuemax={executionSteps.length}
        aria-valuenow={step}
        aria-valuetext={step ? `第 ${step} 阶段，共 ${executionSteps.length} 阶段，${label}` : label}
      >
        {executionSteps.map((name, index) => (
          <span key={name} data-complete={step !== undefined && index + 1 < step}
            data-current={index + 1 === step}>
            {name}
          </span>
        ))}
      </div>
    </div>
  );
}

const channelStates: Record<string, string> = {
  WAITING: '等待采集',
  RUNNING: '采集中',
  WAITING_LOGIN: '请在员工电脑登录该渠道，助手会继续本次任务',
  COMPLETED: '采集完成',
  FAILED: '采集失败，证据待确认',
  UNKNOWN: '证据待确认',
};
const outcomes = new Map([
  ['PASS', '通过'],
  ['FAIL', '未通过'],
  ['UNKNOWN', '待确认'],
]);

type Props = { employee: string; canCreate: boolean; suspended?: boolean; initialPlannedTime?: string|null; initialTaskName?:string; initialNotification?:NotificationPreference; preparationId?:string; preferredSheet?: string; onDenied: (error: unknown) => void };
export default function BioreReview({ employee, canCreate, suspended = false, initialPlannedTime, initialTaskName, initialNotification, preparationId, preferredSheet, onDenied }: Props) {
  const [query, setQuery] = useSearchParams();
  const {pathname, state: routeState} = useLocation();
  const fromTaskDialog = pathname === '/workspace/create' && query.get('task_entry') === 'biore';

  const [detailVersion, refreshDetail] = useState(0);
  const [detailMessage, setDetailMessage] = useState('');
  const storageKey = 'portal:p4:create:' + JSON.stringify([employee, bioreBrand, bioreApp]);
  const uploadStorageKey=storageKey+':input'+(preparationId?':'+preparationId:'');
  const [lastTask, setLastTask] = useState(() => {
    try {
      return localStorage.getItem(storageKey + ':last') || '';
    } catch {
      return '';
    }
  });
  const linkedTask = query.get('task_id');
  const selected = linkedTask || (query.get('mode') === 'create' ? '' : lastTask);
  useEffect(() => {
    function expired() {
      if(selected)saveReviewLogin(employee,selected);
      else if(fromTaskDialog && preparationId)savePreparationLogin(employee,preparationId);
    }
    window.addEventListener('portal-auth-expired', expired);
    return () => window.removeEventListener('portal-auth-expired', expired);
  }, [employee, selected, fromTaskDialog, preparationId]);
  useEffect(()=>{if(fromTaskDialog && preparationId && !suspended)clearReviewLogin();},[fromTaskDialog,preparationId,suspended]);
  const [formVersion, setFormVersion] = useState(0);
  const [pending, setPending] = useState(() => {
    try {
      return localStorage.getItem(storageKey) || sessionStorage.getItem(storageKey) || '';
    } catch {
      return 'storage-unavailable';
    }
  });
  const [rows, setRows] = useState<ReviewTask[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReviewTask | null>(null);
  const [notice, setNotice] = useState('');
  const [failedStep,setFailedStep]=useState<TaskStepNotApplied>();
  const [listError, setListError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [generation, reload] = useState(0);
  const active = useRef<AbortController | null>(null);
  const lastConfirmed = useRef<ReviewTask | null>(null);
  const writer = useRef(false);
  const writesSuspended = useRef(suspended);
  useLayoutEffect(() => {
    writesSuspended.current = suspended;
    return () => { writesSuspended.current = true; };
  }, [suspended]);
  function assertCanWrite() {
    if (writesSuspended.current) throw new Error('正在核对应用执行资格，请稍后继续原任务。');
  }

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const confirmedAtStart = lastConfirmed.current;
    setListError('');
    setRows([]);
    setNext(null);
    setReading(true);
    const fail = (error: unknown, show: (value: string) => void) => {
      if (!controller.signal.aborted) {
        onDenied(error);
        show('读取失败，请刷新重试。');
      }
    };
    taskPage(employee, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) {
          const fresh = lastConfirmed.current;
          setRows(
            fresh && fresh !== confirmedAtStart && !page.items.some((row) => row.task_id === fresh.task_id)
              ? [fresh, ...page.items]
              : page.items,
          );
          setNext(page.next);
        }
      })
      .catch((error) => fail(error, setListError))
      .finally(() => {
        if (!controller.signal.aborted) setReading(false);
      });
    return () => controller.abort();
  }, [employee, generation, onDenied]);

  const selectTask = useCallback((id: string,newDraft=false) => {
    const keepPreparation=!fromTaskDialog || !preparationId || (newDraft?bindLocalPreparation(employee,preparationId,id):findLocalPreparation(employee,null,id)?.id===preparationId);
    setLastTask(id);
    try {
      localStorage.setItem(storageKey + ':last', id);
    } catch {
      /* The task link remains available. */
    }
    setQuery((previous) => {
      const params = new URLSearchParams(previous);
      params.delete('mode');
      params.set('task_id', id);
      return params;
    }, fromTaskDialog ? {replace:true,state:keepPreparation?routeState:{...routeState,localPreparationId:undefined}} : undefined);
    refreshDetail((version) => version + 1);
  }, [storageKey, setQuery, fromTaskDialog, routeState,employee,preparationId]);
  const selectDraft=useCallback((id:string)=>selectTask(id,true),[selectTask]);
  const rememberUpload = useCallback((task: ReviewTask,restoredDraft=false) => {
    lastConfirmed.current = task;
    setDetail(task);
    selectTask(task.task_id,restoredDraft);
    setRows((previous) => [task, ...previous.filter((row) => row.task_id !== task.task_id)]);
  }, [selectTask]);
  useEffect(() => {
    let read: AbortController | null = null;
    let inFlight = false;
    function update() {
      read?.abort();
      if (!selected || document.hidden) {
        setDetailMessage('');
        return;
      }
      const controller = new AbortController();
      read = controller;
      inFlight = true;
      setDetailMessage('正在读取任务详情…');
      taskDetail(selected, employee, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) {
            setDetail(result);
            setDetailMessage('');
          }
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            onDenied(error);
            if (error instanceof ApiError && [401, 403, 404].includes(error.status)) setDetail(null);
            setDetailMessage('任务详情无法读取，请核对任务和访问权限。');
          }
        })
        .finally(() => {
          if (read === controller) inFlight = false;
        });
    }
    update();
    const timer = window.setInterval(() => {
      if (!document.hidden && !inFlight) update();
    }, 6000);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      read?.abort();
      document.removeEventListener('visibilitychange', update);
    };
  }, [selected, employee, detailVersion, generation, onDenied]);
  function confirm(task: ReviewTask) {
    localStorage.removeItem(storageKey);
    sessionStorage.removeItem(storageKey);
    setPending('');
    setFailedStep(undefined);
    setFormVersion((v) => v + 1);
    localStorage.removeItem(uploadStorageKey);
    localStorage.removeItem(storageKey + ':request');
    localStorage.removeItem(storageKey + ':confirmation');
    clearLocalPreparation(employee,task.task_id);
    rememberUpload(task);
    setNotice('已查回本次复查任务。');
  }
  async function saveName(task:ReviewTask,signal:AbortSignal,name?:ExecutionNameRequest) {
    if(!name)return;
    if(!task.execution_id || !isExecutionNameRequest(name))throw new Error('任务已保存，仍需核对原任务名称。');
    assertCanWrite();
    await saveExecutionName(employee,task.execution_id,name,signal);
  }
  async function saveReminder(task:ReviewTask,signal:AbortSignal,notification?:NotificationRequest) {
    if(!notification)return;
    if(!isNotificationRequest(notification) || !task.execution_id)throw new Error('任务已保存，仍需核对原任务的提醒登记。');
    assertCanWrite();
    await saveTaskNotification(employee,task.execution_id,notification,signal);
  }
  async function advance(task: ReviewTask, signal: AbortSignal, dueAt?:string,notification?:NotificationRequest,name?:ExecutionNameRequest) {
    if (task.calculation_owner === 'functions' && !task.employee_collection && reviewState(task) === 'PREPARED') {
      if(notification || name)throw new Error('此采集入口尚不支持任务名称和执行提醒。');
      if (!signal.aborted) {
        confirm(task);
        setNotice('标准已确认，可以领取商家采集单。');
      }
      return;
    }
    if(dueAt && reviewState(task)==='PREPARED'){
      assertCanWrite();
      await bindTask(task.task_id,signal);
      assertCanWrite();
      await scheduleReview(task.task_id,dueAt,signal);
      task=await taskDetail(task.task_id,employee,signal);
      await saveName(task,signal,name);
      await saveReminder(task,signal,notification);
      if(!signal.aborted){confirm(task);setNotice('定时复查已登记，可在执行计划中查看。');}
      return;
    }
    if (reviewState(task) === 'PREPARED') {
      assertCanWrite();
      if (task.source) {
        await bindTask(task.task_id, signal);
        assertCanWrite();
        await dispatchTask(task.task_id, signal);
      } else await bindAndDispatch(task.task_id, signal, assertCanWrite);
      task = await taskDetail(task.task_id, employee, signal);
    }
    const state = reviewState(task);
    if (
      !state ||
      state === 'AWAITING_UPLOAD' ||
      state === 'AWAITING_CONFIRMATION' ||
      state === 'PREPARED' ||
      state === 'DISPATCHING' ||
      (state === 'UNKNOWN' && !task.review_outcome)
    )
      throw new Error('派发结果待核对');
    await saveName(task,signal,name);
    await saveReminder(task,signal,notification);
    if (!signal.aborted) confirm(task);
  }
  async function lookup(key: string, signal: AbortSignal, replay = false) {
    const page = await taskPage(employee, signal, { idempotency_key: key });
    if (replay && page.items.length === 0 && page.next === null) {
      const raw = localStorage.getItem(storageKey + ':request');
      const saved = raw ? JSON.parse(raw) : null;
      if (
        saved?.key === key &&
        referenceId(saved.input) &&
        referenceId(saved.standard?.standard_id) &&
        referenceId(saved.standard.version) &&
        /^[a-f0-9]{64}$/.test(saved.standard.sha256) &&
        typeof saved.shop === 'string'
      ) {
        assertCanWrite();
        const id = await createTask(saved.standard, saved.shop, saved.input, key, signal);
        const task = await taskDetail(id, employee, signal);
        if (!signal.aborted) await advance(task, signal);
        return;
      }
    }
    if (page.items.length !== 1 || page.next || page.items[0].idempotency_key !== key)
      throw new Error('unconfirmed');
    const task = await taskDetail(page.items[0].task_id, employee, signal);
    if (!signal.aborted) await advance(task, signal);
  }
  async function submit(id: string, preview: Preview, dueAt?:string) {
    const signal = active.current?.signal;
    const { input_manifest_ref: input } = preview;
    if (
      !signal ||
      signal.aborted ||
      !canCreate ||
      writesSuspended.current ||
      pending ||
      writer.current ||
      !referenceId(id) ||
      id !== selected ||
      !referenceId(input.trim())
    )
      return;
    writer.current = true;
    setBusy(true);
    setDetail(null);
    setNotice('');
    let confirmationStored=false;
    try {
      if(preparationId && (Boolean(dueAt)!==Boolean(initialPlannedTime) || dueAt && Date.parse(dueAt)!==Date.parse(initialPlannedTime!)))
        throw new Error('执行方式与创建任务时的设置不一致，请返回核对。');
      if(initialNotification?.remind_at && (!dueAt || Date.parse(initialNotification.remind_at)<=Date.now() || Date.parse(initialNotification.remind_at)>Date.parse(dueAt)))
        throw new Error('提醒时间已失效或晚于执行时间，请返回核对。');
      const name:ExecutionNameRequest|undefined=initialTaskName?{display_name:initialTaskName,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()}:undefined;
      const notification:NotificationRequest|undefined=initialNotification?{preference:initialNotification,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()}:undefined;
      if((initialNotification || name) && (!preparationId || !bindLocalPreparation(employee,preparationId,id)))throw new Error('任务与提醒设置不匹配。');
      try {
        const retained = localStorage.getItem(storageKey) || sessionStorage.getItem(storageKey);
        if (retained) {
          setPending(retained);
          return;
        }
        localStorage.setItem(
          storageKey + ':confirmation',
          JSON.stringify({ id, input, dueAt, notification,name }),
        );
        localStorage.setItem(storageKey, id);
        confirmationStored=true;
      } catch {
        setPending('storage-unavailable');
        setNotice('无法保存本次确认标识，请先恢复浏览器存储。');
        return;
      }
      setPending(id);
      const task = await confirmReview(id, input, employee, signal);
      if (!signal.aborted) await advance(task, signal, dueAt,notification,name);
    } catch (error) {
      if (!signal.aborted) {
        onDenied(error);
        if(error instanceof TaskStepNotApplied)setFailedStep(error);
        setNotice(error instanceof TaskStepNotApplied || error instanceof Error && !confirmationStored ? error.message : '确认或派发尚未完成，系统将继续核对原任务。');
      }
    } finally {
      writer.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  async function recover() {
    const signal = active.current?.signal;
    if (!signal || writesSuspended.current || writer.current) return;
    writer.current = true;
    setBusy(true);
    try {
      const stored = localStorage.getItem(storageKey + ':confirmation');
      const confirmation = stored ? JSON.parse(stored) : null;
      if (confirmation?.id === pending && referenceId(confirmation.input)) {
        if(confirmation.name!==undefined && !isExecutionNameRequest(confirmation.name))throw new Error('原任务名称记录不完整，已暂停。');
        if(confirmation.notification!==undefined && !isNotificationRequest(confirmation.notification))throw new Error('原提醒记录不完整，已暂停。');
        let task = await taskDetail(pending, employee, signal);
        if (reviewState(task) === 'AWAITING_CONFIRMATION') {
          assertCanWrite();
          task = await confirmReview(pending, confirmation.input, employee, signal);
        }
        if (signal.aborted) return;
        if (task.input_manifest_ref !== confirmation.input) {
          confirm(task);
          setNotice('该任务已确认了另一份预览，请先核对当前任务。');
          return;
        }
        if (!signal.aborted) await advance(task, signal, confirmation.dueAt,confirmation.notification,confirmation.name);
      } else await lookup(pending, signal, true);
    } catch (error) {
      if (!signal.aborted) {
        onDenied(error);
        if(error instanceof TaskStepNotApplied)setFailedStep(error);
        setNotice(error instanceof TaskStepNotApplied?error.message:'仍无法确认原任务，请稍后再查。');
      }
    } finally {
      writer.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  async function retryUnappliedStep(){
    const signal=active.current?.signal;
    if(!signal || !failedStep || writesSuspended.current || writer.current || !canCreate)return;
    writer.current=true;
    setBusy(true);
    let ready=false;
    try{
      let saved;
      try {saved=JSON.parse(localStorage.getItem(storageKey+':confirmation') ?? 'null');}
      catch {throw new Error('无法读取原提交记录，请恢复浏览器存储后继续。');}
      const field=failedStep.step==='name'?'name':'notification';
      const original=saved?.[field];
      if(saved?.id!==pending || original?.operationId!==failedStep.operationId ||
        !(field==='name'?isExecutionNameRequest(original):isNotificationRequest(original)))throw new Error('原提交记录不匹配，请查回原任务。');
      const receipt=await getOperation(employee,original.operationId,signal);
      signal.throwIfAborted();
      assertCanWrite();
      if(receipt.state!=='NOT_APPLIED'){
        setFailedStep(undefined);
        throw new Error('原操作尚未确认未应用，请先查回原任务。');
      }
      // The failed receipt remains in Core. Persist the replacement identity before writing.
      saved[field]={...original,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()};
      try {localStorage.setItem(storageKey+':confirmation',JSON.stringify(saved));}
      catch {throw new Error('无法保存重新登记的提交标识，已暂停写入。');}
      setFailedStep(undefined);
      setNotice('正在重新登记原任务的未保存项目…');
      ready=true;
    }catch(error){
      onDenied(error);
      setNotice(error instanceof Error?error.message:'暂时无法核对原提交。');
    }finally{
      writer.current=false;
      if(!signal.aborted)setBusy(false);
    }
    if(ready && !signal.aborted)await recover();
  }
  useEffect(() => {
    if (!pending || failedStep || !canCreate || suspended || pending === 'storage-unavailable' || (linkedTask && linkedTask !== pending)) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void recover();
    }, 8000);
    return () => clearInterval(timer);
  }, [pending, failedStep, employee, canCreate, suspended, generation, linkedTask]);
  async function more() {
    const signal = active.current?.signal;
    if (!next || reading || !signal) return;
    setReading(true);
    setListError('');
    try {
      const page = await taskPage(employee, signal, { cursor: next });
      if (!signal.aborted) {
        setRows((previous) => [
          ...previous,
          ...page.items.filter((row) => !previous.some((existing) => existing.task_id === row.task_id)),
        ]);
        setNext(page.next);
      }
    } catch (error) {
      if (!signal.aborted) {
        onDenied(error);
        setListError('下一页读取失败，请重试。');
      }
    } finally {
      if (!signal.aborted) setReading(false);
    }
  }

  return (
    <section className="biore-review" aria-label="碧柔 P4 复查"
      data-result-first={Boolean(selected && detail?.task_id === selected &&
        !['AWAITING_UPLOAD','AWAITING_CONFIRMATION'].includes(reviewState(detail) ?? ''))}>
      <header className="biore-heading">
        <h3>碧柔 P4 复查</h3>
        <p>系统仅自动核对价格和订单加赠。即使两项一致，整体仍为“待确认”，请人工核对优惠券、库存和固定赠品。</p>
      </header>
      {pending && (!linkedTask || linkedTask === pending || pending === 'storage-unavailable') && (
        <div className="biore-feedback" role="status">
          {pending === 'storage-unavailable' ? (
            '浏览器无法保存提交标识，操作已暂停。'
          ) : (
            <>
              正在核对原提交。{' '}
              <button disabled={busy || !canCreate} onClick={recover}>
                查回原任务
              </button>
              {failedStep && <button disabled={busy || !canCreate || suspended} onClick={()=>void retryUnappliedStep()}>
                {failedStep.step==='name'?'重新登记任务名称':'重新登记任务提醒'}
              </button>}
            </>
          )}
        </div>
      )}
      {notice && <p role="status">{notice}</p>}{selected && detail?.task_id===selected && <TaskTiming timing={detail.timing}/>}
      <div className="biore-columns" data-can-create={canCreate}>
        {canCreate && (
          <BiorePreparation
            key={formVersion}
            linkedTask={linkedTask}
            draftKey={uploadStorageKey}
            employee={employee}
            task={detail?.task_id === selected ? detail : null}
            disabled={suspended || busy || !!pending || Boolean(linkedTask && detail?.task_id !== linkedTask)}
            assertCanWrite={assertCanWrite}
            initialPlannedTime={initialPlannedTime}
            fixedTiming={Boolean(preparationId)}
            preferredSheet={preferredSheet}
            onDenied={onDenied}
            onDraft={selectDraft}
            onUpload={rememberUpload}
            start={(id, preview, dueAt) => void submit(id, preview, dueAt)}
          />
        )}
        <section className="biore-card biore-tasks" aria-labelledby="biore-tasks-title">
          <header className="biore-card-heading">
            <h4 id="biore-tasks-title"><UiIcon name="clock" />我的复查任务</h4>
            <button
                type="button"
                disabled={busy || reading}
                onClick={() => {
                  setDetail(null);
                  setNotice('');
                  reload((n) => n + 1);
                }}
              >
                刷新任务列表
              </button>
          </header>
          {!canCreate && <p className="biore-readonly">当前可查看任务。提交原表需要复查执行和文件上传权限。</p>}
          {reading && <p className="biore-list-feedback" role="status">正在读取任务列表…</p>}
          {listError && <p className="biore-list-feedback" role="alert">{listError}</p>}
          {!reading && !rows.length && !listError && <p className="biore-list-feedback">暂无复查任务。</p>}
          {!!rows.length && (
            <ul className="biore-task-list">
              {rows.map((row) => (
                <li key={row.task_id}>
                  <button type="button" aria-current={selected === row.task_id ? 'true' : undefined}
                    disabled={busy} onClick={() => selectTask(row.task_id)}>
                    <span>{row.task_id}</span>
                    <UiIcon name="arrow" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {next && (
            <button type="button" disabled={reading || busy} onClick={more}>
              加载更多任务
            </button>
          )}
        </section>
      </div>
      {selected && (
        <section className="biore-card biore-detail" aria-label="复查任务详情">
          <header className="biore-card-heading">
            <h4>任务 {selected}</h4>
            <button type="button" disabled={busy} onClick={() => refreshDetail((v) => v + 1)}>
              刷新任务详情
            </button>
          </header>
          {detailMessage && <p className="biore-list-feedback" role="status">{detailMessage}</p>}
          {detail && detail.task_id === selected && detail.employee_id === employee && (
            <>
              {detail.calculation_owner === 'functions' && !detail.employee_collection && detail.standard_sha256 ?
                <BioreSourceReview key={JSON.stringify([employee, detail.task_id, detail.standard_sha256])}
                  task={detail} canWrite={canCreate && !suspended} onDenied={onDenied}/> :
                <ExecutionProgress state={reviewState(detail)} />}
              {detail.employee_collection && canCreate && !suspended && detail.execution_id && ['SCHEDULED','QUEUED'].includes(reviewState(detail)??'') &&
                <ReviewComputerStart key={detail.execution_id} employee={employee} brand={bioreBrand} app={bioreApp}
                  task={detail.task_id} execution={detail.execution_id} scheduled={reviewState(detail)==='SCHEDULED'}/>}
              {reviewState(detail)==='INCOMPLETE' && <p role="status">采集已归档，部分规则仍需人工核对。请查看下方复查明细和原件。</p>}
              {reviewState(detail) === 'WAITING_LOGIN' && <p role="status">请在员工电脑完成对应渠道的登录。助手会继续当前任务，本页自动更新进度。</p>}
              {reviewState(detail) === 'UNKNOWN' && <p role="status">执行结果仍待核实。请查看本次任务的采集记录和证据。</p>}
              <dl>
                <dt>复查结论</dt>
                <dd>{outcomes.get(detail.review_outcome || '') || '待确认'}</dd>
              </dl>
              {detail.progress && (
                <dl>
                  <dt>千牛采集</dt>
                  <dd>
                    {channelStates[detail.progress.merchant || ''] || detail.progress.merchant || '等待采集记录'}
                  </dd>
                  <dt>OMS 采集</dt>
                  <dd>{channelStates[detail.progress.oms || ''] || detail.progress.oms || '等待采集记录'}</dd>
                </dl>
              )}
              {Array.isArray(detail.findings) && detail.findings.length > 0 && (
                <section aria-label="本轮发现">
                  <h4>本轮发现与证据</h4>
                  <EvidenceRows rows={detail.findings} />
                </section>
              )}
              <ReviewArchive key={detail.task_id} task={detail} brandId={bioreBrand} applicationId={bioreApp} />
            </>
          )}
        </section>
      )}
    </section>
  );
}
