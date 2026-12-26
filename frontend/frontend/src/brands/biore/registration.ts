import {defaultWorkbenchRegistrations, type WorkbenchAppRegistration} from '../../workspace/appRegistry';
import {BIORE_BRAND_ID, BIORE_EXTENSION_NAMESPACE, isBioreScope} from './constants';
import BioreDailyLaunchPanel from './daily/BioreDailyLaunchPanel';
import BioreDailyTaskDetailPanel from './daily/BioreDailyTaskDetailPanel';
import './daily/daily.css';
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

export const bioreDailyRegistration: WorkbenchAppRegistration = {
  id: 'biore-daily',
  matchEntry: ({moduleId, entry, brandId, applicationId}) => moduleId === 'P1' && entry === 'P1_REPORT_WORKSPACE' &&
    brandId === BIORE_BRAND_ID && applicationId === 'p1-biore-daily',
  matchTask: (row, app) => app.module_id === 'P1' && app.application_id === row.application_id &&
    row.brand_id === BIORE_BRAND_ID && row.application_id === 'p1-biore-daily',
  LaunchPanel: BioreDailyLaunchPanel,
  TaskDetailPanel: BioreDailyTaskDetailPanel,
};

export const bioreWorkbenchRegistrations = Object.freeze([
  ...defaultWorkbenchRegistrations, bioreWorkbenchRegistration, bioreDailyRegistration,
]);
