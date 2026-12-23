import release from '../downloads/chromeRelease.json';

// BAPE and RAPIDO retain the AF/HCO activity protocol.
export function supportsActivityPlugin(version: unknown) {
  return version === '0.2.4' || version === '0.2.5' || version === '0.2.6' || version === '0.2.7' || version === '0.2.8' || version === '0.2.9' || version === '0.2.10' || version === '0.2.11' || version === '0.2.12' || version === release.version;
}
import {assertAnfScope, type AnfScope} from './anfReview';

const unavailable = '插件未回应。请安装或更新“员工数字工作站”插件，刷新中台和 Pioneer 工作台后重试。';
const unverified = '未能确认活动适用的品牌。请在 Pioneer 核对活动编号和店铺范围后重试。';

export async function verifyActivity(scope: AnfScope, activityId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  assertAnfScope(scope);
  const brand = scope.brand_id === 'e4df136a99874a164cf5910e8f8921c9' ? 'ANF' : 'HCO';
  if (scope.shop_id !== brand+'0S01' || typeof activityId !== 'string' || !/^P[0-9]{1,79}$/.test(activityId)) {
    throw new Error('请核对品牌、店铺和以 P 开头的活动编号。');
  }
  const origin = window.location.origin;
  const requestId = crypto.randomUUID().replaceAll('-', '');
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => finish(new Error(unavailable)), 20000);
    function finish(error?: unknown) {
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', abort);
      if (error === undefined) resolve();
      else reject(error);
    }
    function abort() { finish(signal.reason); }
    function receive(event: MessageEvent) {
      const m = event.data;
      if (event.origin !== origin || event.source !== window || m?.type !== 'OPS_ANF_PREFLIGHT_RESULT_V2' ||
          m.requestId !== requestId || m.brand !== brand || m.activityId !== activityId) return;
      if (m.ok === true && m.code === 'MATCH' && m.actualBrand === undefined) {
        return supportsActivityPlugin(m.version) ? finish() : finish(new Error('请将员工数字工作站插件更新至 '+release.version+'，刷新中台和 Pioneer 工作台后重试。'));
      }
      const other = brand === 'ANF' ? 'HCO' : 'ANF';
      if (m.code === 'BRAND_MISMATCH' && m.actualBrand === other) {
        return finish(new Error('活动 '+activityId+' 仅适用于 '+(other === 'ANF' ? 'AF' : 'HCO')+
          '，当前选择的是 '+(brand === 'ANF' ? 'AF' : 'HCO')+'。请核对活动编号或切换品牌。'));
      }
      if (m.ok === false && m.code === 'TERMINATED' && m.actualBrand === undefined) {
        return finish(new Error('活动 '+activityId+' 已终止，无法派发复查任务。请核对活动编号或选择其他活动。'));
      }
      finish(new Error(m.code === 'DESK_REQUIRED' ? '请重新登录中台，确认有当前品牌的复查权限后重试。' :
        m.code === 'LOGIN_REQUIRED' ? '请重新登录 Pioneer 后重试。' :
        m.code === 'PIONEER_REQUIRED' ? '请在当前浏览器打开或刷新 Pioneer 工作台，登录后重试。' : unverified));
    }
    window.addEventListener('message', receive);
    signal.addEventListener('abort', abort, {once:true});
    try {
      window.postMessage({type:'OPS_ANF_PREFLIGHT_V2', requestId, brand, activityId, employeeId:scope.employee_id}, origin);
    } catch { finish(new Error(unavailable)); }
  });
}
