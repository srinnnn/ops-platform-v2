import {useEffect, useState} from 'react';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {bapeReviewApi, BapeReviewError} from './api';
import {bapeScope} from './constants';
import BapeResultView from './BapeResultView';
import type {Task} from './types';

export function ReviewDetail({taskId}: {taskId: string}) {
  const [task, setTask] = useState<Task>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    bapeReviewApi(bapeScope, signal).getTask(taskId).then(value => {
      if (!signal.aborted) setTask(value);
    }).catch(reason => {
      if (!signal.aborted) setError(reason instanceof BapeReviewError ? reason.message : '暂时无法读取，请重新打开任务详情。');
    });
    return () => controller.abort();
  }, [taskId]);
  if (error) return <p role="alert">{error}</p>;
  if (!task || task.task_id !== taskId) return <p role="status">正在读取核价详情…</p>;
  return <BapeResultView row={task}/>;
}

export default function BapeTaskDetailPanel({row}: WorkbenchDetailContext) {
  return <ReviewDetail key={row.task_id} taskId={row.task_id}/>;
}
