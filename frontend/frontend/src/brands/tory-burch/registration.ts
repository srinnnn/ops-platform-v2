import type {WorkbenchAppRegistration} from '../../workspace/appRegistry';
import ToryBurchLaunchPanel from './ToryBurchLaunchPanel';
import ToryBurchTaskDetailPanel from './ToryBurchTaskDetailPanel';
import './weekly.css';

const applicationId = 'p1-tb-channel-weekly';
export const toryBurchRegistration: WorkbenchAppRegistration = {
  id: 'tory-burch-weekly',
  matchEntry: scope => scope.moduleId === 'P1' && scope.entry === 'P1_REPORT_WORKSPACE' &&
    scope.applicationId === applicationId,
  matchTask: (row, app) => app.module_id === 'P1' && app.application_id === applicationId &&
    row.application_id === applicationId,
  LaunchPanel: ToryBurchLaunchPanel,
  TaskDetailPanel: ToryBurchTaskDetailPanel,
};
export const toryBurchRegistrations = Object.freeze([toryBurchRegistration]);
