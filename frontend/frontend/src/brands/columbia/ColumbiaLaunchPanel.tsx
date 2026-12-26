import {useCallback, useEffect, useRef, useState} from 'react';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {InvalidInput, reviewApi, ReviewError, uncertain} from './api';
import {collect, instruction, type Collection} from './collector';
import {advance, canCancel, create, exclusive, recover, terminal} from './recovery';
import type {Submission, Task} from './types';
import ColumbiaResultView from './ColumbiaResultView';
import WorkbookForm from './WorkbookForm';

export default function ColumbiaLaunchPanel(props: WorkbenchLaunchContext) {
  return <ReviewPanel key={props.employee} {...props}/>;
}

function ReviewPanel({employee, application, plannedTime, notify, templateId, sensitive, taskName}: WorkbenchLaunchContext) {
  const [task, setTask] = useState<Task>();
  const [session, setSession] = useState<Collection>();
  const [verified, setVerified] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const blocked = sensitive || plannedTime || notify || templateId;
  const run = useCallback(async (job: (signal: AbortSignal) => Promise<void>, message = '正在预览原表…') => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setProgress(message);
    setError('');
    try {
      await job(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted && reason instanceof InvalidInput) setVerified(true);
      if (!controller.signal.aborted) setError(reason instanceof ReviewError ? reason.message : uncertain);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setProgress('');
      }
    }
  }, []);

  const check = useCallback(() => run(async signal => {
    setVerified(false);
    const row = await exclusive(employee, signal, () => recover(reviewApi(signal, employee), employee));
    signal.throwIfAborted();
    setTask(row);
    setVerified(true);
  }, '正在核对原单…'), [run, employee]);

  useEffect(() => {
    void check();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [check]);

  function submit(input: Submission) {
    if (!verified || blocked || task) return;
    void run(async signal => {
      setVerified(false);
      const parameters = {...input.parameters, ...(taskName.trim() && {display_name: taskName.trim()})};
      const row = await exclusive(employee, signal, () => create(reviewApi(signal, employee), employee, {...input, parameters}, signal));
      signal.throwIfAborted();
      setTask(row);
      setVerified(true);
    }, '正在归档原表并核验…');
  }

  function proceed(shown: Task, cancel: boolean) {
    if (!verified || (cancel && !canCancel(shown))) return;
    void run(async signal => {
      setVerified(false);
      const api = reviewApi(signal, employee);
      const row = await exclusive(employee, signal, async () => {
        if (cancel) return advance(api, employee, shown, 'cancel', signal);
        const current = canCancel(shown) ? await advance(api, employee, shown, 'start', signal) : await recover(api, employee);
        signal.throwIfAborted();
        if (!current || current.task_id !== shown.task_id) throw new ReviewError(uncertain);
        setTask(current);
        if (current.state !== 'COLLECTING') return current;
        setProgress('正在通过统一插件只读采集，请保留微盟后台标签页…');
        let capture: Collection;
        try {
          capture = await collect(current, signal, session);
        } catch (reason) {
          if (!signal.aborted) setVerified(true);
          throw reason;
        }
        signal.throwIfAborted();
        if (!capture.records.length || capture.records.length !== capture.targets.length) {
          setSession(capture);
          return current;
        }
        setProgress('正在回传原单并核验…');
        return advance(api, employee, current, 'capture', signal, capture.records);
      });
      signal.throwIfAborted();
      setTask(row);
      setVerified(true);
    }, cancel ? '正在核对并取消原单…' : '正在核对原单采集状态…');
  }

  const collecting = task && (canCancel(task) || task.state === 'COLLECTING') && task.retention_state !== 'DETAIL_PRUNED';
  const coupon = task?.operation === 'coupon' && session?.targets[session.records.length];
  return <section className="columbia-review" aria-label="Columbia 复查">
    <h3>Columbia 复查</h3>
    {progress && <p role="status">{progress}</p>}
    {error && <p role="alert">{error}</p>}
    {!progress && (!verified || (task && !terminal(task) && !collecting)) &&
      <button type="button" className="dw-button" onClick={check}>核对原单</button>}
    {task && <ColumbiaResultView key={task.task_id + task.state} task={task}/>}
    {verified && !task && (blocked ? <p role="alert">复查仅支持立即执行。请取消定时、提醒、模板和敏感操作选项。</p> :
      !application.actions.includes('file.upload') ? <p role="alert">请联系管理员开通原表上传权限。</p> :
      <WorkbookForm run={run} busy={Boolean(progress)} submit={submit}/>)}
    {task && verified && collecting && <>
      <p>请启用统一 Chrome 插件并授权微盟站点。在同一浏览器登录
        <a href="https://master.weimob.com/" target="_blank" rel="noopener noreferrer">微盟后台</a>，
        只保留一个待采集的微盟标签页。{instruction(task, session)}</p>
      <p>插件只读当前页，全部读完后自动回传。开始后不能取消，关闭窗口后保留原单，需重新读取页面。</p>
      <div className="columbia-actions">
        <button type="button" className="dw-button primary" disabled={Boolean(progress)}
          onClick={() => proceed(task, false)}>{coupon ? '确认是券 ' + coupon.id + ' 的选品并读取' :
            canCancel(task) ? '连接插件并采集' : '继续原单采集'}</button>
        {canCancel(task) && <button type="button" className="dw-button" disabled={Boolean(progress)}
          onClick={() => proceed(task, true)}>取消原单</button>}
      </div>
    </>}
  </section>;
}
