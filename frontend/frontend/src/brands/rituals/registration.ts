import type {WorkbenchAppRegistration} from '../../workspace/appRegistry';
import {isRitualsScope, RITUALS_APPLICATION_ID} from './constants';
import RitualsLaunchPanel from './RitualsLaunchPanel';
import RitualsTaskDetailPanel from './RitualsTaskDetailPanel';
import './rituals-review.css';

export const ritualsWorkbenchRegistration: WorkbenchAppRegistration = {
  id: RITUALS_APPLICATION_ID,
  matchEntry: ({brandId, applicationId, moduleId, entry}) =>
    moduleId === 'P4' && isRitualsScope(brandId, applicationId) &&
    ['RITUALS_REVIEW', 'P4_COLLECTOR_REVIEW', 'DOCUMENT_REVIEW'].includes(entry),
  matchTask: (row, app) => app.module_id === 'P4' && row.application_id === app.application_id &&
    isRitualsScope(row.brand_id, row.application_id),
  LaunchPanel: RitualsLaunchPanel,
  TaskDetailPanel: RitualsTaskDetailPanel,
};

export const ritualsWorkbenchRegistrations = Object.freeze([ritualsWorkbenchRegistration]);
