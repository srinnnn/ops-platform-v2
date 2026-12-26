import type {WorkbenchAppRegistration} from '../../workspace/appRegistry';
import {AF_HCO_APPLICATION_ID, isAfHcoBrandId} from './constants';
import AfHcoLaunchPanel from './AfHcoLaunchPanel';
import AfHcoTaskDetailPanel from './AfHcoTaskDetailPanel';
import './af-hco-review.css';
import AfHcoDailyLaunchPanel from './daily/AfHcoDailyLaunchPanel';
import AfHcoDailyTaskDetailPanel from './daily/AfHcoDailyTaskDetailPanel';
import './daily/daily.css';

export const afHcoWorkbenchRegistration: WorkbenchAppRegistration = {
  id: 'af-hco-review',
  matchEntry: ({applicationId, brandId}) => applicationId === AF_HCO_APPLICATION_ID && isAfHcoBrandId(brandId),
  matchTask: (row, app) => app.application_id === AF_HCO_APPLICATION_ID &&
    row.application_id === app.application_id && isAfHcoBrandId(row.brand_id),
  LaunchPanel: AfHcoLaunchPanel,
  TaskDetailPanel: AfHcoTaskDetailPanel,
};

export const afHcoDailyRegistration: WorkbenchAppRegistration = {
  id: 'af-hco-daily',
  matchEntry: ({moduleId, entry, brandId, applicationId}) => moduleId === 'P1' &&
    entry === 'P1_REPORT_WORKSPACE' && isAfHcoBrandId(brandId) && applicationId === 'p1-af-hco-daily',
  matchTask: (row, app) => app.module_id === 'P1' && app.application_id === 'p1-af-hco-daily' &&
    row.application_id === app.application_id && isAfHcoBrandId(row.brand_id),
  LaunchPanel: AfHcoDailyLaunchPanel,
  TaskDetailPanel: AfHcoDailyTaskDetailPanel,
};

export const afHcoWorkbenchRegistrations = Object.freeze([afHcoWorkbenchRegistration, afHcoDailyRegistration]);
