import {collectReview} from './review.mjs';
import {connectPioneer, origins, shopFor, validId} from './pioneer-api.mjs';

const namespace = 'af-hco-review';
const active = new Map();
const actions = ['ping', 'preflight', 'startReview', 'stopReview', 'status'];

async function handleMessage(request, {tabId}) {
  const {action, payload = {}} = request ?? {};
  if (request?.namespace !== namespace || !actions.includes(action) ||
      !Number.isInteger(tabId) || tabId < 0 || !payload || typeof payload !== 'object' ||
      Array.isArray(payload) || Object.keys(payload).some(key => !['brand', 'activityId'].includes(key))) {
    throw Error('请从中台发起有效的采集请求。');
  }
  const {brand, activityId} = payload;
  const needsActivity = action === 'startReview' || action === 'preflight';
  if (needsActivity || 'brand' in payload || 'activityId' in payload) {
    shopFor(brand);
    if (!validId(activityId)) throw Error('请核对活动编号。');
  }
  if (action === 'ping') return {ok: true};
  const current = active.get(tabId);
  if (current && brand && (current.brand !== brand || current.activityId !== activityId)) {
    throw Error('活动与当前标签页的在途任务不一致，请核对原任务。');
  }
  if (action === 'status') return {ok: true, running: !!current, progress: current?.progress};
  if (action === 'stopReview') {
    current?.controller.abort();
    return {ok: true};
  }
  if (current) throw Error('此标签页正在采集，请等待原任务完成。');
  const job = {brand, activityId, controller: new AbortController()};
  active.set(tabId, job);
  const {signal} = job.controller;
  try {
    if (action === 'preflight') {
      const api = await connectPioneer(shopFor(brand), signal);
      const {baseInfo} = await api.detail(activityId);
      if (baseInfo.bizId !== activityId || (baseInfo.cusServiceId != null && baseInfo.cusServiceId !== activityId)) {
        return {ok: false, reason: 'ID_MISMATCH'};
      }
      return {ok: true};
    }
    return await collectReview({brand, activityId, signal, onProgress: value => { job.progress = value; }});
  } finally {
    active.delete(tabId);
  }
}

export default {
  namespace, requiresDeviceBinding: false,
  sites: [{id: 'af-hco-pioneer', label: 'AF/HCO Pioneer 商家后台', origins}],
  handleMessage
};
