import type {WorkbenchAppRegistration} from '../../workspace/appRegistry';
import BapeLaunchPanel from './BapeLaunchPanel';
import BapeTaskDetailPanel from './BapeTaskDetailPanel';
import {BAPE_EXTENSION_NAMESPACE, isBapeScope} from './constants';
import './bape-review.css';

export const bapeWorkbenchRegistration: WorkbenchAppRegistration = {
  id: BAPE_EXTENSION_NAMESPACE,
  matchEntry: scope => scope.moduleId === 'P4' && isBapeScope(scope.brandId, scope.applicationId),
  matchTask: (row, app) => app.module_id === 'P4' && app.application_id === row.application_id &&
    isBapeScope(row.brand_id, row.application_id),
  LaunchPanel: BapeLaunchPanel,
  TaskDetailPanel: BapeTaskDetailPanel,
};
export const bapeWorkbenchRegistrations = Object.freeze([bapeWorkbenchRegistration]);
