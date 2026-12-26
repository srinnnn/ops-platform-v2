import {useEffect, useState} from 'react';
import {useAuth} from '../../auth/AuthProvider.jsx';
import {platformTasksChanged} from '../../api/platformTasks';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {isRapidoScope} from './constants';
import {useRapidoWork} from './recovery';
import RapidoResultView from './RapidoResultView';
import type {Task} from './types';

function Detail({employee, taskId, editable}: {employee: string; taskId: string; editable: boolean}) {
  const {run, busy, error} = useRapidoWork(employee);
  const [task, setTask] = useState<Task>();
  function load() {
    run('正在读取复核详情…', async api => setTask(await api.getTask(taskId)));
  }
  useEffect(load, [run, taskId]);
  return <section className="rapido-review" aria-label="RAPIDO 任务详情">
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error} <button type="button" className="dw-button" onClick={load}>重新核对原单</button></p>}
    {task && <fieldset className="rr-fields" disabled={!!busy}>
      <RapidoResultView task={task} run={run} editable={editable} onTask={value => {
        setTask(value);
        window.dispatchEvent(new Event(platformTasksChanged));
      }}/>
    </fieldset>}
  </section>;
}

export default function RapidoTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  const {user} = useAuth();
  if (!user?.employee_id || !application.active || !application.actions.includes('view') ||
      application.module_id !== 'P4' || application.application_id !== row.application_id ||
      !isRapidoScope(row.brand_id, row.application_id)) {
    return <p role="alert">当前账号无权查看此任务。</p>;
  }
  return <Detail key={user.employee_id + ':' + row.task_id} employee={user.employee_id}
    taskId={row.task_id} editable={application.actions.includes('execute')}/>;
}
