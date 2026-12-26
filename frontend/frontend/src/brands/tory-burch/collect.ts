import {kinds, WeeklyError, type Task} from './api';

const namespace = 'tory-burch-weekly';
const errors: Record<string, string> = {
  PERMISSION: '请在插件选项中授权有数，重新打开有数报表后继续。',
  TAB: '请只保留一个已登录的有数渠道报表标签页。',
  TASK: '原单或登录账号已变化，请核对原单。',
  SOURCE: '未读到完整的同源明细，请核对店铺和报表，或上传两份原表。',
};

export function collect(task: Task, signal: AbortSignal): Promise<object> {
  const requestId = crypto.randomUUID();
  const origin = window.location.origin;
  const {task_id, brand_id, employee_id, week_start, week_end} = task;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail('未收到插件回复，请确认已安装并授权工作站插件，或上传明细。'), 90000);
    function clear() {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      window.removeEventListener('message', receive);
    }
    function fail(message: string) { clear(); reject(new WeeklyError(message)); }
    function cancel() { fail('采集已中断，请在原单继续。'); }
    function receive(event: MessageEvent) {
      const m = event.data;
      if (event.source !== window || event.origin !== origin || m?.kind !== 'OPS_WORKSTATION_RPC_RESULT_V1' ||
          m.namespace !== namespace || m.requestId !== requestId) return;
      const result = m.data;
      if (m.ok !== true || !kinds.every(kind => result?.[kind]?.task_id === task_id &&
          result[kind].start === week_start && result[kind].end === week_end)) {
        fail(errors[result?.error] ?? errors.SOURCE);
        return;
      }
      clear();
      resolve({uv: result.uv, paid: result.paid});
    }
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel);
    window.addEventListener('message', receive);
    window.postMessage({kind: 'OPS_WORKSTATION_RPC_V1', namespace, action: 'collect', requestId,
      payload: {task_id, brand_id, employee_id, week_start, week_end}}, origin);
  });
}
