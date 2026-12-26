import {defaultWorkbenchRegistrations, type WorkbenchAppRegistration} from '../../workspace/appRegistry';
import {BIORE_EXTENSION_NAMESPACE, isBioreScope} from './constants';
import BioreLaunchPanel from './BioreLaunchPanel';
import BioreTaskDetailPanel from './BioreTaskDetailPanel';
import './biore-review.css';

export const bioreWorkbenchRegistration: WorkbenchAppRegistration = {
  id: BIORE_EXTENSION_NAMESPACE,
  matchEntry: ({brandId, applicationId, moduleId, entry}) => isBioreScope(brandId, applicationId) &&
    moduleId === 'P4' && (entry === 'P4_COLLECTOR_REVIEW' || entry === 'PORTABLE_REVIEW'),
  matchTask: (row, app) => app.module_id === 'P4' && app.application_id === row.application_id &&
    isBioreScope(row.brand_id, row.application_id),
  LaunchPanel: BioreLaunchPanel,
  TaskDetailPanel: BioreTaskDetailPanel,
};

export const bioreWorkbenchRegistrations = Object.freeze([...defaultWorkbenchRegistrations, bioreWorkbenchRegistration]);
