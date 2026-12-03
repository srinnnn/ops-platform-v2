import {TaskTiming} from './TaskTiming';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ApiError } from '../api/core';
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
import ReviewArchive from './ReviewArchive';
import UiIcon from '../ui/UiIcon.jsx';
import { saveReviewLogin } from './reviewNavigation';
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

type Props = { employee: string; canCreate: boolean; onDenied: (error: unknown) => void };
export default function BioreReview({ employee, canCreate, onDenied }: Props) {
  const [query, setQuery] = useSearchParams();

  const [detailVersion, refreshDetail] = useState(0);
  const [detailMessage, setDetailMessage] = useState('');
  const storageKey = 'portal:p4:create:' + JSON.stringify([employee, bioreBrand, bioreApp]);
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
    function expired() { if (selected) saveReviewLogin(employee, selected); }
    window.addEventListener('portal-auth-expired', expired);
    return () => window.removeEventListener('portal-auth-expired', expired);
  }, [employee, selected]);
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
  const [listError, setListError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [generation, reload] = useState(0);
  const active = useRef<AbortController | null>(null);
  const lastConfirmed = useRef<ReviewTask | null>(null);
  const writer = useRef(false);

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

  const selectTask = useCallback((id: string) => {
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
    });
    refreshDetail((version) => version + 1);
  }, [storageKey, setQuery]);
  const rememberUpload = useCallback((task: ReviewTask) => {
    lastConfirmed.current = task;
    setDetail(task);
    selectTask(task.task_id);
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
    setFormVersion((v) => v + 1);
    localStorage.removeItem(storageKey + ':input');
    localStorage.removeItem(storageKey + ':request');
    localStorage.removeItem(storageKey + ':confirmation');
    rememberUpload(task);
    setNotice('已查回本次复查任务。');
  }
  async function advance(task: ReviewTask, signal: AbortSignal, dueAt?:string) {
    if(dueAt && reviewState(task)==='PREPARED'){
      await bindTask(task.task_id,signal);
      await scheduleReview(task.task_id,dueAt,signal);
      if(!signal.aborted){confirm(task);setNotice('定时复查已登记，可在执行计划中查看。');}
      return;
    }
    if (reviewState(task) === 'PREPARED') {
      if (task.source) {
        await bindTask(task.task_id, signal);
        await dispatchTask(task.task_id, signal);
      } else await bindAndDispatch(task.task_id, signal);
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
    try {
      try {
        const retained = localStorage.getItem(storageKey) || sessionStorage.getItem(storageKey);
        if (retained) {
          setPending(retained);
          return;
        }
        localStorage.setItem(
          storageKey + ':confirmation',
          JSON.stringify({ id, input, dueAt }),
        );
        localStorage.setItem(storageKey, id);
      } catch {
        setPending('storage-unavailable');
        setNotice('无法保存本次确认标识，请先恢复浏览器存储。');
        return;
      }
      setPending(id);
      const task = await confirmReview(id, input, employee, signal);
      if (!signal.aborted) await advance(task, signal, dueAt);
    } catch (error) {
      if (!signal.aborted) {
        onDenied(error);
        setNotice('确认或派发尚未完成，系统将继续核对原任务。');
      }
    } finally {
      writer.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  async function recover() {
    const signal = active.current?.signal;
    if (!signal || writer.current) return;
    writer.current = true;
    setBusy(true);
    try {
      const stored = localStorage.getItem(storageKey + ':confirmation');
      const confirmation = stored ? JSON.parse(stored) : null;
      if (confirmation?.id === pending && referenceId(confirmation.input)) {
        let task = await taskDetail(pending, employee, signal);
        if (reviewState(task) === 'AWAITING_CONFIRMATION') {
          task = await confirmReview(pending, confirmation.input, employee, signal);
        }
        if (signal.aborted) return;
        if (task.input_manifest_ref !== confirmation.input) {
          confirm(task);
          setNotice('该任务已确认了另一份预览，请先核对当前任务。');
          return;
        }
        if (!signal.aborted) await advance(task, signal, confirmation.dueAt);
      } else await lookup(pending, signal, true);
    } catch (error) {
      if (!signal.aborted) {
        onDenied(error);
        setNotice('仍无法确认原任务，请稍后再查。');
      }
    } finally {
      writer.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    if (!pending || !canCreate || pending === 'storage-unavailable' || (linkedTask && linkedTask !== pending)) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void recover();
    }, 8000);
    return () => clearInterval(timer);
  }, [pending, employee, canCreate, generation, linkedTask]);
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
        <p>核对促销机制、查看复查结果和归档文件。</p>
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
            draftKey={storageKey + ':input'}
            employee={employee}
            task={detail?.task_id === selected ? detail : null}
            disabled={busy || !!pending || Boolean(linkedTask && detail?.task_id !== linkedTask)}
            onDenied={onDenied}
            onDraft={selectTask}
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
          {!canCreate && <p className="biore-readonly">当前账号无复查执行权限。</p>}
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
          {detail && detail.task_id === selected && (
            <>
              <ExecutionProgress state={reviewState(detail)} />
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
