import {check, ReviewError, type ReviewApi} from './api';
import type {Binding, Job} from './types';

interface Progress {read: number; total: number}
interface WindowEvidence {id: string; effective_end?: string | null; reason?: string}
// P4 validates a strict schema and derives the effective end itself.
function evidenceWindow({effective_end, reason, ...window}: WindowEvidence) {
  return window;
}
interface Replies {
  preflight: {ok: boolean};
  status: {ok: boolean; running: boolean; progress?: Progress};
  stopReview: {ok: boolean};
  startReview: {brand: string; shop_id: string; activity_id: string; total: number;
    evidence: {target: WindowEvidence; peers: WindowEvidence[]; scan: WindowEvidence[]}};
}
export function rpc<A extends keyof Replies>(api: ReviewApi, activityId: string, action: A): Promise<Replies[A]> {
  const {signal, scope} = api;
  const namespace = 'af-hco-review';
  const requestId = crypto.randomUUID();
  const origin = window.location.origin;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new ReviewError('插件暂未响应，请检查统一 Chrome 插件、站点授权和 Pioneer 登录状态。'));
    }, action === 'startReview' ? 1800000 : 15000);
    function cleanup() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      window.removeEventListener('message', receive);
    }
    function abort() {
      cleanup();
      reject(signal.reason);
    }
    function receive(event: MessageEvent) {
      const reply = event.data;
      if (event.origin !== origin || event.source !== window || reply?.kind !== 'OPS_WORKSTATION_RPC_RESULT_V1' ||
        reply.namespace !== namespace || reply.requestId !== requestId) return;
      cleanup();
      if (reply.ok === true && reply.data) resolve(reply.data);
      else reject(new ReviewError('采集未完成，请核对 Pioneer 登录状态、店铺权限和活动编号。'));
    }
    signal.addEventListener('abort', abort, {once: true});
    window.addEventListener('message', receive);
    window.postMessage({kind: 'OPS_WORKSTATION_RPC_V1', namespace, requestId, action,
      payload: {brand: scope.brand, activityId}}, origin);
  });
}

export async function preflight(api: ReviewApi, activity: string) {
  const reply = await rpc(api, activity, 'preflight');
  if (reply.ok !== true) throw new ReviewError('活动编号与店铺信息不符，请核对活动编号。');
}

export interface Monitor {
  message: (message: string) => void;
  onStop: (stop?: () => void) => void;
}

// While offline keep the capture in this tab. Verify the same claim before the first finish request.
async function waitForConnection(api: ReviewApi, binding: Binding, claim: string, monitor: Monitor) {
  if (navigator.onLine !== false) return;
  monitor.message('网络已断开，请保持页面打开。恢复连接后将核对原任务并继续比对。');
  const {signal} = api;
  await new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    function online() {
      signal.removeEventListener('abort', abort);
      resolve();
    }
    function abort() {
      window.removeEventListener('online', online);
      reject(signal.reason);
    }
    window.addEventListener('online', online, {once: true});
    signal.addEventListener('abort', abort, {once: true});
  });
  const job = await api.job(binding.preparation_id, claim);
  check(job.status === 'RUNNING' && job.brand === api.scope.brand && job.activity_id === binding.activity_id &&
    job.preparation_id === binding.preparation_id && job.preview_sha256 === binding.preview_sha256);
}

export async function collect(api: ReviewApi, binding: Binding, claim_id: string, monitor: Monitor): Promise<Job> {
  const {activity_id} = binding;
  const claimed = {...binding, claim_id};
  let ended = false;
  let stopping: Promise<boolean> | undefined;
  let progress: Promise<void> | undefined;
  async function report() {
    const status = await rpc(api, activity_id, 'status');
    if (ended || stopping || !status.ok || !status.running) return;
    const counts = status.progress;
    if (counts) monitor.message('正在采集商品 ' + counts.read + ' / ' + counts.total);
    await api.update('progress', {...claimed, stage: counts ? 'READ' : 'ACTIVITY',
      ...(counts && {read: counts.read, total: counts.total})});
  }
  monitor.message('正在核对活动和同期商品，请保持当前页面打开。');
  const timer = window.setInterval(() => {
    if (progress || stopping) return;
    progress = report().catch(() => {
      if (!ended) monitor.message('暂时无法确认采集进度，正在等待原任务结果。');
    }).finally(() => { progress = undefined; });
  }, 2000);
  monitor.onStop(() => {
    if (ended || stopping) return;
    monitor.onStop();
    monitor.message('正在等待插件确认停止…');
    stopping = rpc(api, activity_id, 'stopReview').then(reply => reply.ok === true).catch(() => false);
  });
  let capture: Replies['startReview'] | undefined;
  try {
    capture = await rpc(api, activity_id, 'startReview');
  } catch (error) {
    if (!stopping) throw error;
  } finally {
    ended = true;
    clearInterval(timer);
    monitor.onStop();
    await progress;
  }
  if (stopping) {
    if (!await stopping) throw new ReviewError('停止结果尚未确认，请保留原单。');
    const status = await rpc(api, activity_id, 'status');
    check(status.ok && status.running === false);
    return api.update('cancel', binding);
  }
  check(capture && capture.brand === api.scope.brand && capture.shop_id === api.scope.shop_id &&
    capture.activity_id === activity_id && capture.evidence);
  await waitForConnection(api, binding, claim_id, monitor);
  monitor.message('采集完成，正在比对原表…');
  const {target, peers, scan} = capture.evidence;
  check(target.id === activity_id && Array.isArray(peers) && Array.isArray(scan));
  const evidence = {...capture.evidence, target: evidenceWindow(target),
    peers: peers.map(evidenceWindow), scan: scan.map(evidenceWindow)};
  return api.update('finish', {...claimed, capture: {...capture, evidence}});
}
