import {defaultWorkbenchRegistrations, type WorkbenchAppRegistration} from '../../workspace/appRegistry';
import AapeLaunchPanel from './AapeLaunchPanel';
import AapeTaskDetailPanel from './AapeTaskDetailPanel';
import AapePromoLaunchPanel from './promo/AapePromoLaunchPanel';
import AapePromoTaskDetailPanel from './promo/AapePromoTaskDetailPanel';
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

export const aapePromoRegistration: WorkbenchAppRegistration = {
  id: 'p3-aape-promo',
  matchEntry: scope => scope.moduleId === 'P3' && scope.entry === 'P3_CONFIG_WORKSPACE' &&
    scope.applicationId === 'p3-aape-promo',
  matchTask: (row, app) => app.module_id === 'P3' && app.application_id === row.application_id &&
    row.application_id === 'p3-aape-promo',
  LaunchPanel: AapePromoLaunchPanel,
  TaskDetailPanel: AapePromoTaskDetailPanel,
};

export const aapeWorkbenchRegistrations = Object.freeze([
  ...defaultWorkbenchRegistrations, aapeWorkbenchRegistration, aapePromoRegistration,
]);
