import {isRituals,ritualsApp,taskId as validRitualsId} from './rituals/task';
import { applicationPath } from './catalog';

export const pilotConnectPath = '/p4/connect';
const resumeKey = 'p4-pending-handoff-login';
const reference = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const challengeFormat = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const pilotApps = {
  [ritualsApp]: 'Rituals 新品核价',
  'p4-anf-hco-review': '活动复查',
  'p4-bape-price-verification': '价格核验',
  'p4-rapido-review': 'RAPIDO 商品复核',
  'p4-columbia-review': '哥伦比亚商品复核',
} as const;

type PilotApp = keyof typeof pilotApps;
export type PilotScope = { brand_id: string; application_id: PilotApp; task_id: string };
export type PilotHandoff = PilotScope & { code_challenge: string };

export function pilotScope(brandId: unknown, appId: unknown, taskId: unknown): PilotScope | null {
  if (typeof brandId !== 'string' || !reference.test(brandId)
    || typeof taskId !== 'string' || !reference.test(taskId)
    || typeof appId !== 'string' || !Object.hasOwn(pilotApps, appId)) return null;
  if(appId===ritualsApp&&(!isRituals(brandId,appId)||!validRitualsId.test(taskId)))return null;
  return { brand_id: brandId, application_id: appId as PilotApp, task_id: taskId };
}

export function parsePilotHandoff(hash: string): PilotHandoff | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const challenge = params.get('code_challenge');
  const scope = pilotScope(params.get('brand_id'), params.get('application_id'), params.get('task_id'));
  if (params.size !== 4 || !scope || !challenge || !challengeFormat.test(challenge)) return null;
  return { ...scope, code_challenge: challenge };
}

export function pilotAppName(scope: PilotScope) {
  return pilotApps[scope.application_id];
}

export function pilotLaunchUrl(scope: PilotScope) {
  return 'ops-p4-review://start?' + new URLSearchParams(scope);
}

export function pilotTaskPath(scope: PilotScope) {
  if(isRituals(scope.brand_id,scope.application_id)){
    return '/workspace/create?'+new URLSearchParams({brand_id:scope.brand_id,module:'P4',application_id:scope.application_id,task_id:scope.task_id});
  }
  return applicationPath(scope.brand_id, scope.application_id) + '?' + new URLSearchParams({task_id: scope.task_id});
}

export function rememberPilotLogin(hash: string) {
  const handoff = parsePilotHandoff(hash);
  if (!handoff) return;
  try {
    // Only the public challenge and task reference survive the same-tab SSO round trip.
    sessionStorage.setItem(resumeKey, JSON.stringify({
      fragment: new URLSearchParams(handoff).toString(),
      expires: Date.now() + 3 * 60_000,
    }));
  } catch {
    // A disabled browser store only affects automatic return after login.
  }
}

export function pendingPilotLoginPath() {
  try {
    const pending = JSON.parse(sessionStorage.getItem(resumeKey) ?? 'null');
    if (!pending || typeof pending.expires !== 'number' || pending.expires <= Date.now()
      || typeof pending.fragment !== 'string' || !parsePilotHandoff(pending.fragment)) return null;
    return pilotConnectPath + '#' + pending.fragment;
  } catch {
    return null;
  }
}

export function clearPilotLogin() {
  try { sessionStorage.removeItem(resumeKey); } catch { /* Browser storage can be disabled. */ }
}
