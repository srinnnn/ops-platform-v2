const namespace = 'tory-burch-weekly';
const origins = ['https://youshu.tencent.com/*'];

async function verify(origin, job) {
  if (origin !== 'https://rscsiyu-sit.baozun.com' || !/^[a-f0-9]{32}$/.test(job?.task_id)) return false;
  const path = '/api/p1/v1/tory-burch/weekly/tasks/' + job.task_id;
  const response = await fetch(origin + path, {
    credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000),
  });
  if (response.status !== 200) return false;
  const task = await response.json();
  return task.state === 'PREPARED' && !task.retention_state && !task.can_resume &&
    task.application_id === 'p1-tb-channel-weekly' && task.execution_contract === 'tory-burch-weekly-v2' &&
    ['employee_id', 'brand_id', 'task_id', 'week_start', 'week_end'].every(key =>
      typeof job[key] === 'string' && task[key] === job[key]);
}

async function handleMessage({action, payload}, {origin}) {
  try {
    if (action !== 'collect' || !await verify(origin, payload)) return {error: 'TASK'};
    if (!await chrome.permissions.contains({origins})) return {error: 'PERMISSION'};
    const tabs = await chrome.tabs.query({url: 'https://youshu.tencent.com/dc/auto/report/page*'});
    if (tabs.length !== 1 || !Number.isInteger(tabs[0].id) || tabs[0].pendingUrl) return {error: 'TAB'};
    const {task_id, week_start, week_end} = payload;
    const result = await chrome.tabs.sendMessage(tabs[0].id,
      {namespace, action, task_id, week_start, week_end}, {frameId: 0});
    if (!await verify(origin, payload) || !await chrome.permissions.contains({origins})) return {error: 'TASK'};
    return result ?? {error: 'SOURCE'};
  } catch {
    return {error: 'SOURCE'};
  }
}

export default {
  namespace, requiresDeviceBinding: false,
  sites: [{id: 'tory-burch-youshu', label: 'Tory Burch 有数周报', origins}],
  handleMessage,
};
