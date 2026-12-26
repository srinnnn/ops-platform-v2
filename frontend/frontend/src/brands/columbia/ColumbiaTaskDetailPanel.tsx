import {useEffect, useState} from 'react';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {reviewApi, ReviewError} from './api';
import ColumbiaResultView from './ColumbiaResultView';
import type {Task} from './types';

export default function ColumbiaTaskDetailPanel({row}: WorkbenchDetailContext) {
  const [task, setTask] = useState<Task>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    reviewApi(controller.signal).get(row.task_id).then(result => {
      if (!controller.signal.aborted) setTask(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof ReviewError ? reason.message : '暂时读不到复查结果，请稍后重新打开详情。');
    });
    return () => controller.abort();
  }, [row.task_id]);

  if (error) return <p role="alert">{error}</p>;
  if (task?.task_id !== row.task_id) return <p role="status">正在读取复查结果…</p>;
  return <ColumbiaResultView key={task.task_id} task={task}/>;
}
