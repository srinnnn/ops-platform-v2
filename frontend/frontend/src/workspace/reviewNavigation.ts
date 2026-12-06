import { bioreApp, bioreBrand, referenceId } from '../api/p4';
import {validExecutionName} from '../api/executionNames';
import {isNotificationPreference, type NotificationPreference} from '../api/taskNotifications';

const key = 'portal:p4:login-return';
const preparationKey = 'portal:p4:local-preparation';
type LocalPreparation = {
  owner: string; id: string; taskId?: string; plannedTime: string|null; taskName?:string; notification?: NotificationPreference;
};

function readPreparation(employee?:string): LocalPreparation|null {
  if (import.meta.env.MODE !== 'local-biore' || !employee) return null;
  try {
    const value = JSON.parse(sessionStorage.getItem(preparationKey) ?? 'null') as LocalPreparation|null;
    if (value?.owner === employee && referenceId(value.id) &&
      (!value.taskId || referenceId(value.taskId)) &&
      (value.plannedTime === null || typeof value.plannedTime === 'string' && Number.isFinite(Date.parse(value.plannedTime))) &&
      (value.taskName===undefined || validExecutionName(value.taskName)) && (value.notification === undefined || isNotificationPreference(value.notification))) return value;
  } catch { /* Unavailable or invalid preparation is handled by the calling entry. */ }
  return null;
}

export function saveLocalPreparation(owner:string,plannedTime:string|null,notification?:NotificationPreference,taskName?:string) {
  if(notification!==undefined && !isNotificationPreference(notification))throw new Error('提醒设置无效。');
  if(taskName!==undefined && !validExecutionName(taskName))throw new Error('任务名称无效。');
  const id = crypto.randomUUID();
  sessionStorage.setItem(preparationKey,JSON.stringify({owner,id,plannedTime,notification,taskName}));
  return id;
}

export function findLocalPreparation(owner:string|undefined,id:unknown,taskId:string|null) {
  const value = readPreparation(owner);
  return value && (value.taskId ? value.taskId === taskId : value.id === id && !taskId) ? value : null;
}

export function bindLocalPreparation(owner:string,id:string,taskId:string) {
  const value = readPreparation(owner);
  if (!value || value.id !== id || !referenceId(taskId)) throw new Error('无法保存原任务的准备设置。');
  if (!value.taskId) sessionStorage.setItem(preparationKey,JSON.stringify({...value,taskId}));
  return !value.taskId || value.taskId === taskId;
}

export function clearLocalPreparation(owner:string,taskId:string) {
  try {
    const preparation = readPreparation(owner);
    if (preparation?.taskId === taskId) {
      sessionStorage.setItem(preparationKey,JSON.stringify({owner,id:preparation.id,taskId,plannedTime:null}));
    }
  } catch { /* Core still revalidates the original task. */ }
}

export function reviewPath(options: {task_id?:string; mode?:'create'} = {}) {
  return '/workspace/p4?' + new URLSearchParams({brand_id:bioreBrand, ...options});
}

// A tab remembers only the owner and the task. Re-entry always goes through Core.
export function saveReviewLogin(employee:string, taskId:string) {
  if (!referenceId(taskId)) return;
  try { sessionStorage.setItem(key, JSON.stringify([employee,taskId])); } catch { /* Storage is optional. */ }
}

function localReviewLocation(search:Record<string,string>) {
  return '/workspace/create?' + new URLSearchParams({
    brand_id:bioreBrand,application_id:bioreApp,module:'P4',task_entry:'biore',...search,
  });
}

export function savePreparationLogin(employee:string,id:string) {
  if (readPreparation(employee)?.id !== id) return;
  try { sessionStorage.setItem(key,JSON.stringify([employee,null,id])); } catch { /* Preserve the normal login destination on storage failure. */ }
}

export function pendingLocalPreparationLogin(employee?:string) {
  const prep = readPreparation(employee);
  if (!prep || !(prep.plannedTime || prep.notification || prep.taskName)) return null;
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!Array.isArray(item) || item[0] !== employee) return null;
    if (prep.taskId && item.length===2 && item[1]===prep.taskId)
      return {to:localReviewLocation({task_id:prep.taskId}),state:undefined};
    if (!prep.taskId && item.length===3 && item[1]===null && item[2]===prep.id)
      return {to:localReviewLocation({mode:'create'}),state:{localPreparationId:prep.id}};
  } catch { /* Invalid or unavailable storage falls back to the role homepage. */ }
  return null;
}

export function pendingReviewLogin(employee?:string) {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (Array.isArray(item) && item.length === 2 && item[0] === employee && referenceId(item[1])) {
      return reviewPath({task_id:item[1]});
    }
  } catch { /* Invalid or unavailable storage falls back to the role homepage. */ }
  return null;
}

export function clearReviewLogin() {
  try { sessionStorage.removeItem(key); } catch { /* Storage is optional. */ }
}
