import type {WorkbenchAppRegistration} from '../../workspace/appRegistry';
import BapeLaunchPanel from './BapeLaunchPanel';
import BapeTaskDetailPanel from './BapeTaskDetailPanel';
import {BAPE_BRAND_ID, BAPE_EXTENSION_NAMESPACE, isBapeScope} from './constants';
import BapePromoLaunchPanel from './promo/BapePromoLaunchPanel';
import BapePromoTaskDetailPanel from './promo/BapePromoTaskDetailPanel';
import './bape-review.css';

export const bapeWorkbenchRegistration: WorkbenchAppRegistration = {
  id: BAPE_EXTENSION_NAMESPACE,
  matchEntry: scope => scope.moduleId === 'P4' && isBapeScope(scope.brandId, scope.applicationId),
  matchTask: (row, app) => app.module_id === 'P4' && app.application_id === row.application_id &&
    isBapeScope(row.brand_id, row.application_id),
  LaunchPanel: BapeLaunchPanel,
  TaskDetailPanel: BapeTaskDetailPanel,
};

const promoId = 'p3-bape-promo';
export const bapePromoRegistration: WorkbenchAppRegistration = {
  id: promoId,
  matchEntry: scope => scope.moduleId === 'P3' && scope.entry === 'P3_CONFIG_WORKSPACE' &&
    scope.brandId === BAPE_BRAND_ID && scope.applicationId === promoId,
  matchTask: (row, app) => app.module_id === 'P3' && app.application_id === promoId &&
    row.brand_id === BAPE_BRAND_ID && row.application_id === promoId,
  LaunchPanel: BapePromoLaunchPanel,
  TaskDetailPanel: BapePromoTaskDetailPanel,
};
export const bapeWorkbenchRegistrations = Object.freeze([bapeWorkbenchRegistration, bapePromoRegistration]);
