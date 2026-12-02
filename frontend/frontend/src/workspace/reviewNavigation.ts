import { bioreBrand, referenceId } from '../api/p4';

const key = 'portal:p4:login-return';

export function reviewPath(options: {task_id?:string; mode?:'create'} = {}) {
  return '/workspace/p4?' + new URLSearchParams({brand_id:bioreBrand, ...options});
}

// A tab remembers only the owner and the task. Re-entry always goes through Core.
export function saveReviewLogin(employee:string, taskId:string) {
  if (!referenceId(taskId)) return;
  try { sessionStorage.setItem(key, JSON.stringify([employee,taskId])); } catch { /* Storage is optional. */ }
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
