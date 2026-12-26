import type {WorkbenchAppRegistration} from '../../workspace/appRegistry';
import {RAPIDO_EXTENSION_NAMESPACE, isRapidoScope} from './constants';
import RapidoLaunchPanel from './RapidoLaunchPanel';
import RapidoTaskDetailPanel from './RapidoTaskDetailPanel';
import './rapido-review.css';

export const rapidoWorkbenchRegistration: WorkbenchAppRegistration = {
  id: RAPIDO_EXTENSION_NAMESPACE,
  matchEntry: scope => scope.moduleId === 'P4' && scope.entry === 'P4_COLLECTOR_REVIEW' &&
    isRapidoScope(scope.brandId, scope.applicationId),
  matchTask: (row, app) => app.module_id === 'P4' && app.application_id === row.application_id &&
    isRapidoScope(row.brand_id, row.application_id),
  LaunchPanel: RapidoLaunchPanel,
  TaskDetailPanel: RapidoTaskDetailPanel,
};
export const rapidoWorkbenchRegistrations = Object.freeze([rapidoWorkbenchRegistration]);
