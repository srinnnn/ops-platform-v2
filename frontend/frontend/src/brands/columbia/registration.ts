import {defaultWorkbenchRegistrations, type WorkbenchAppRegistration} from '../../workspace/appRegistry';
import {COLUMBIA_EXTENSION_NAMESPACE, isColumbia} from './constants';
import ColumbiaLaunchPanel from './ColumbiaLaunchPanel';
import ColumbiaTaskDetailPanel from './ColumbiaTaskDetailPanel';
import './columbia-review.css';

export const columbiaWorkbenchRegistration: WorkbenchAppRegistration = {
  id: COLUMBIA_EXTENSION_NAMESPACE,
  matchEntry: scope => scope.moduleId === 'P4' && isColumbia(scope.brandId, scope.applicationId) &&
    (scope.entry === 'P4_COLLECTOR_REVIEW' || scope.entry === 'PORTABLE_REVIEW'),
  matchTask: (row, app) => app.module_id === 'P4' && row.application_id === app.application_id &&
    isColumbia(row.brand_id, row.application_id),
  LaunchPanel: ColumbiaLaunchPanel,
  TaskDetailPanel: ColumbiaTaskDetailPanel,
};

export const columbiaWorkbenchRegistrations = Object.freeze([...defaultWorkbenchRegistrations, columbiaWorkbenchRegistration]);
