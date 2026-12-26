import type {WorkbenchAppRegistration} from '../../workspace/appRegistry';
import {AF_HCO_APPLICATION_ID, isAfHcoBrandId} from './constants';
import AfHcoLaunchPanel from './AfHcoLaunchPanel';
import AfHcoTaskDetailPanel from './AfHcoTaskDetailPanel';
import './af-hco-review.css';

export const afHcoWorkbenchRegistration: WorkbenchAppRegistration = {
  id: 'af-hco-review',
  matchEntry: ({applicationId, brandId}) => applicationId === AF_HCO_APPLICATION_ID && isAfHcoBrandId(brandId),
  matchTask: (row, app) => app.application_id === AF_HCO_APPLICATION_ID &&
    row.application_id === app.application_id && isAfHcoBrandId(row.brand_id),
  LaunchPanel: AfHcoLaunchPanel,
  TaskDetailPanel: AfHcoTaskDetailPanel,
};
export const afHcoWorkbenchRegistrations = Object.freeze([afHcoWorkbenchRegistration]);
