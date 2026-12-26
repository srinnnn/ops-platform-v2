import {useAuth} from '../../auth/AuthProvider.jsx';
import type {WorkbenchDetailContext} from '../../workspace/appRegistry';
import {WeeklyPanel} from './ToryBurchLaunchPanel';

export default function ToryBurchTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  const {user} = useAuth();
  if (!user?.employee_id || !row.task_id) return <p role="alert">请登录原账号并核对任务编号。</p>;
  return <WeeklyPanel key={JSON.stringify([user.employee_id, row.brand_id, row.task_id])}
    employee={user.employee_id} brand={row.brand_id} taskId={row.task_id}
    blocked={application.actions.includes('execute') ? undefined : '当前账号仅能查看周报。'}/>;
}
