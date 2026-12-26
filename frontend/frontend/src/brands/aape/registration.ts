import {defaultWorkbenchRegistrations, type WorkbenchAppRegistration} from '../../workspace/appRegistry';
import AapeLaunchPanel from './AapeLaunchPanel';
import AapeTaskDetailPanel from './AapeTaskDetailPanel';
import {AAPE_EXTENSION_NAMESPACE, isAapeScope} from './constants';
import './aape-review.css';

export const aapeWorkbenchRegistration: WorkbenchAppRegistration = {
  id: AAPE_EXTENSION_NAMESPACE,
  matchEntry: scope => scope.moduleId === 'P4' &&
    (scope.entry === 'P4_COLLECTOR_REVIEW' || scope.entry === 'PORTABLE_REVIEW') && isAapeScope(scope.applicationId),
  matchTask: (row, app) => app.module_id === 'P4' && app.application_id === row.application_id &&
    isAapeScope(row.application_id),
  LaunchPanel: AapeLaunchPanel,
  TaskDetailPanel: AapeTaskDetailPanel,
};
export const aapeWorkbenchRegistrations = Object.freeze([...defaultWorkbenchRegistrations, aapeWorkbenchRegistration]);
