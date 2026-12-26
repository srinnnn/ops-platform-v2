import {useEffect, useState} from 'react';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {aapeReviewApi, loadConfig, AapeReviewError} from './api';
import AapeResultView from './AapeResultView';
import type {ReviewConfig, Task} from './types';

export function ReviewDetail({brandId, taskId}: {brandId: string; taskId: string}) {
  const [detail, setDetail] = useState<{scope: ReviewConfig; task: Task}>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    setError('');
    loadConfig(brandId, signal).then(async scope => {
      const task = await aapeReviewApi(scope, signal).getTask(taskId);
      if (!signal.aborted) setDetail({scope, task});
    }).catch(reason => {
      if (!signal.aborted) setError(reason instanceof AapeReviewError ? reason.message : '暂时无法读取，请重新打开任务详情。');
    });
    return () => controller.abort();
  }, [brandId, taskId]);
  if (error) return <p role="alert">{error}</p>;
  if (!detail || detail.task.task_id !== taskId || detail.scope.brand_id !== brandId) return <p role="status">正在读取核价详情…</p>;
  return <AapeResultView scope={detail.scope} row={detail.task}/>;
}

export default function AapeTaskDetailPanel({row}: WorkbenchDetailContext) {
  return <ReviewDetail brandId={row.brand_id} key={row.task_id} taskId={row.task_id}/>;
}
