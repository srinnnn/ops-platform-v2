import {RAPIDO_EXTENSION_NAMESPACE as namespace} from './constants';
import {RapidoReviewError} from './api';
import type {Activity, CouponPacket, PromotionCapture} from './types';

type Action = 'preflight' | 'collectCoupons' | 'listPromotions' | 'collectPromotion';
const messages: Record<string, string> = {
  SITE_PERMISSION_REQUIRED: '请打开 Chrome 插件选项页，点击授权 RAPIDO 商家后台（三星法绅），再继续原单。',
  MERCHANT_TAB_REQUIRED: '请在 Chrome 打开三星法绅商家后台并登录。',
  MERCHANT_TAB_REFRESH_REQUIRED: '请刷新已打开的三星法绅商家后台页，再继续原单。',
  LOGIN_REQUIRED: '商家登录已失效，请重新登录三星法绅商家后台。',
  IDENTITY_MISMATCH: '商家主体不符，请切换到三星法绅账号。',
  PAGINATION_ERROR: '商家列表分页有变，请核实列表后继续原单。',
  INCOMPLETE_CAPTURE: '读取不完整，请核对商家列表和原单范围后继续。',
  PROMOTION_CHANGED: '读取期间活动有变动，请核对该活动后重新取数。',
};
const unavailable = '未检测到可用的 Chrome 插件，请安装或启用最新版统一插件，再刷新工作台。';
const interrupted = '插件读取中断，请检查商家后台登录状态，再继续原单。';

function rpc<T>(action: Action, payload: object, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const requestId = crypto.randomUUID();
  const origin = window.location.origin;
  return new Promise((resolve, reject) => {
    function cleanup() {
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', stop);
    }
    function stop() {
      cleanup();
      reject(signal.reason ?? new RapidoReviewError(action === 'preflight' ? unavailable : interrupted));
    }
    function receive(event: MessageEvent) {
      const reply = event.data;
      if (event.source !== window || event.origin !== origin || reply?.kind !== 'OPS_WORKSTATION_RPC_RESULT_V1' ||
          reply.namespace !== namespace || reply.requestId !== requestId) return;
      cleanup();
      if (reply.ok !== true || reply.data?.ok !== true) {
        reject(new RapidoReviewError(messages[reply.data?.code] ?? interrupted));
        return;
      }
      // The extension's success flag belongs to RPC, not to the capture body.
      const {ok, ...data} = reply.data;
      resolve(data as T);
    }
    const timer = window.setTimeout(stop, action === 'preflight' ? 8000 : 600000);
    signal.addEventListener('abort', stop, {once: true});
    window.addEventListener('message', receive);
    try {
      window.postMessage({kind: 'OPS_WORKSTATION_RPC_V1', namespace, action, requestId, payload}, origin);
    } catch { stop(); }
  });
}

export const rapidoCollector = {
  async preflight(signal: AbortSignal) {
    const {subject} = await rpc<{subject: string}>('preflight', {}, signal);
    if (subject !== '三星法绅') throw new RapidoReviewError(messages.IDENTITY_MISMATCH);
  },
  async collectCoupons(couponIds: string[], taskId: string, standardSha256: string, signal: AbortSignal) {
    const packet = await rpc<CouponPacket>('collectCoupons', {couponIds, taskId, standardSha256}, signal);
    if (packet.task_id !== taskId || packet.operation !== 'coupon' || packet.standard_sha256 !== standardSha256 ||
        packet.collection_complete !== true || packet.platform_identity?.subject !== '三星法绅' ||
        packet.records?.length !== couponIds.length) throw new RapidoReviewError(messages.INCOMPLETE_CAPTURE);
    return packet;
  },
  async listPromotions(signal: AbortSignal) {
    const {activities} = await rpc<{activities: Activity[]}>('listPromotions', {}, signal);
    if (!Array.isArray(activities) || new Set(activities.map(item => item.rule_id)).size !== activities.length) {
      throw new RapidoReviewError(messages.PAGINATION_ERROR);
    }
    return activities;
  },
  async collectPromotion(scope: Activity, signal: AbortSignal) {
    const capture = await rpc<PromotionCapture>('collectPromotion', {scope}, signal);
    if (capture.scope?.rule_id !== scope.rule_id || capture.scope.name !== scope.name || capture.scope.kind !== scope.kind ||
        !capture.packet?.before || !capture.packet.after) throw new RapidoReviewError(messages.PROMOTION_CHANGED);
    return capture;
  },
};
