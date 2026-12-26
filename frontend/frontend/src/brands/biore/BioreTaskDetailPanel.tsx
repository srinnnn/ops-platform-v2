import {useEffect, useState} from 'react';
import {useAuth} from '../../auth/AuthProvider.jsx';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {bioreApi, ReviewError} from './api';
import BioreResultView from './BioreResultView';
import type {Task} from './types';

export function ReviewDetail({taskId, employee, canExecute}: {taskId: string; employee: string; canExecute: boolean}) {
  const [row, setRow] = useState<Task>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    async function load() {
      const task = await bioreApi(employee, signal).getTask(taskId);
      if (!signal.aborted) setRow(task);
    }
    void load().catch(reason => {
      if (!signal.aborted) setError(reason instanceof ReviewError ? reason.message : '暂时无法读取，请重新打开任务详情。');
    });
    return () => controller.abort();
  }, [taskId, employee]);
  if (error) return <p role="alert">{error}</p>;
  if (!row || row.task_id !== taskId || row.employee_id !== employee) return <p role="status">正在读取复查结果…</p>;
  return <BioreResultView row={row} canExecute={canExecute}/>;
}

export default function BioreTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  const {user} = useAuth();
  return <ReviewDetail key={row.task_id} taskId={row.task_id} employee={user?.employee_id ?? ''}
    canExecute={application.actions.includes('execute')}/>;
}
