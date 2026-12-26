import {RitualsReviewError, type RitualsApi} from './api';
import {channelNames, channels, RITUALS_EXTENSION_NAMESPACE} from './constants';
import {canCancelRitualsTask} from './recovery';
import type {Pause, RitualsTask} from './types';

const reasons: Record<string, string> = {
  SITE_PERMISSION_REQUIRED: '请在插件选项页授权智慧商城和微信小店，再刷新商家页面。',
  TAB_NOT_READY: '页签可能在休眠或尚未刷新。请打开并刷新智慧商城后台和微信小店商品列表页。',
  LOGIN: '登录已失效，请重新登录原账号后继续原单。',
  OPERATOR_CHANGED: '操作员已变化，请重新登录原账号。',
  SHOP: '店铺已切换或身份无法确认，请切回原店铺并核对账号。',
  DRIFT: '商品或价格在采集期间发生变化，请核对后继续原单。',
  ACCESS: '平台拒绝读取，请检查访问权限和安全验证。',
  LIMIT: '平台限流，请稍后继续原单。',
  FORMAT: '数据不完整，请检查商品和价格信息。',
  TIMEOUT: '平台响应超时，请稍后核对原单。',
  NETWORK: '网络中断，请恢复连接后核对原单。',
  BUSY: '已有采集在进行，请等待原单结果。',
};
const issues: Record<string, string> = {
  FORBIDDEN: '平台拒绝读取（403），请核对访问权限和安全验证。',
  RATE: '平台限流（429），请等待限制解除。',
  AUTH: reasons.LOGIN, SERVICE: '平台服务暂时不可用，请稍后核对原单。',
  HTTP: reasons.ACCESS, BUSINESS: reasons.ACCESS, SHOP: reasons.SHOP, DRIFT: reasons.DRIFT,
  TIMEOUT: reasons.TIMEOUT, NETWORK: reasons.NETWORK, FORMAT: reasons.FORMAT,
};
const stages: Record<string, string> = {
  account: '核对账号', store: '核对店铺', user: '核对操作员',
  products: '读取商品', prices: '读取价格', details: '读取规格',
};

export function retrySeconds(pause?: Pause) {
  const until = pause?.retryAt ?? pause?.retry_at;
  return until && Number.isSafeInteger(until) ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0;
}

export function describePauseMessage(pause: Pause) {
  const site = pause.channel && channels.includes(pause.channel) ? channelNames[pause.channel] : '插件';
  const stage = pause.stage && Object.hasOwn(stages, pause.stage) ? ' · ' + stages[pause.stage] : '';
  const message = pause.issue && Object.hasOwn(issues, pause.issue) ? issues[pause.issue] :
    Object.hasOwn(reasons, pause.reason) ? reasons[pause.reason] : '采集未完成，请核对原单。';
  const seconds = retrySeconds(pause);
  return site + stage + '　' + message + (seconds ? '还需等待 ' + seconds + ' 秒。' : '');
}

type RpcResult = {ok: true; captures?: unknown[]} | {ok: false; pause: Pause};

function sanitizePause(data: Pause): Pause {
  return {
    channel: data.channel && channels.includes(data.channel) ? data.channel : undefined,
    reason: Object.hasOwn(reasons, data.reason) ? data.reason : 'FORMAT',
    issue: data.issue && Object.hasOwn(issues, data.issue) ? data.issue : undefined,
    stage: data.stage && Object.hasOwn(stages, data.stage) ? data.stage : undefined,
    retryAt: Number.isSafeInteger(data.retryAt) && Number(data.retryAt) > 0 ? data.retryAt : null,
  };
}

export function ritualsRpc(action: 'preflight' | 'collect', payload: object, signal: AbortSignal): Promise<RpcResult> {
  const namespace = RITUALS_EXTENSION_NAMESPACE;
  const requestId = crypto.randomUUID();
  const origin = window.location.origin;
  const unavailable = () => new RitualsReviewError(action === 'preflight'
    ? '未能连接核价插件，请检查安装和站点授权，刷新商家页后继续原单。'
    : '插件采集结果暂时无法确认。请查询原单，勿重新采集。');
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    function dispose() {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      window.removeEventListener('message', receive);
    }
    function abort() {
      dispose();
      reject(signal.reason);
    }
    function receive(event: MessageEvent) {
      const result = event.data;
      if (event.source !== window || event.origin !== origin || result?.kind !== 'OPS_WORKSTATION_RPC_RESULT_V1' ||
          result.namespace !== namespace || result.requestId !== requestId) return;
      dispose();
      const data = result.data;
      if (result.ok !== true || typeof data?.ok !== 'boolean') return reject(unavailable());
      if (!data.ok) return resolve({ok: false, pause: sanitizePause(data)});
      resolve({ok: true, captures: data.captures});
    }
    const timer = window.setTimeout(() => {
      dispose();
      reject(unavailable());
    }, action === 'preflight' ? 60_000 : 15 * 60_000);
    window.addEventListener('message', receive);
    signal.addEventListener('abort', abort, {once: true});
    try {
      window.postMessage({kind: 'OPS_WORKSTATION_RPC_V1', namespace, requestId, action, payload}, origin);
    } catch {
      dispose();
      reject(unavailable());
    }
  });
}

export async function collectOriginal(api: RitualsApi, task: RitualsTask, signal: AbortSignal,
  progress: (text: string, started?: RitualsTask) => void) {
  const id = task.task_id;
  const standard = task.standard_sha256;
  const rows = task.rows;
  if (!canCancelRitualsTask(task) || retrySeconds(task.collection_state) ||
      task.file_archive?.inputs?.state !== 'VERIFIED' || !standard || !/^[a-f0-9]{64}$/.test(standard) || !rows?.length)
    throw new RitualsReviewError('原单状态或归档标准尚未核实，请先查询原单。');
  const {channel_shops} = await api.getConfig();
  if (channels.some(channel => task.channel_shops?.[channel] !== channel_shops[channel]))
    throw new RitualsReviewError('店铺配置与原单不一致，请联系管理员核对，勿切换店铺继续。');
  const codes = Object.fromEntries(channels.map(channel =>
    [channel, rows.filter(row => row.channels.includes(channel)).map(row => row.code)]));
  const preflight = await ritualsRpc('preflight', {channel_shops}, signal);
  signal.throwIfAborted();
  if (!preflight.ok && preflight.pause.reason === 'BUSY') throw new RitualsReviewError(describePauseMessage(preflight.pause));
  // 站点核对期间，其他窗口可能已处理原单。
  const latest = await api.getTask(id);
  signal.throwIfAborted();
  if (!canCancelRitualsTask(latest) || latest.state !== task.state || latest.standard_sha256 !== standard ||
      latest.revision !== task.revision || retrySeconds(latest.collection_state)) return latest;
  if (!preflight.ok) return api.updateCollectionState(id, preflight.pause);

  const started = await api.updateCollectionState(id);
  signal.throwIfAborted();
  if (started.state !== 'COLLECTING' || started.standard_sha256 !== standard ||
      started.execution_contract !== task.execution_contract || started.capture_sha256 || started.result) return started;
  progress('正在采集，请保留本页和两个商家页签，勿切换店铺。', started);
  const result = await ritualsRpc('collect', {channel_shops, codes}, signal);
  signal.throwIfAborted();
  if (!result.ok) {
    if (result.pause.reason === 'BUSY') throw new RitualsReviewError(describePauseMessage(result.pause));
    return api.updateCollectionState(id, result.pause);
  }
  const required = channels.filter(channel => codes[channel].length > 0);
  const captures = result.captures;
  if (!required.length || !Array.isArray(captures) || captures.length !== required.length ||
      required.some(channel => !captures.some(capture => {
        const item = capture as {channel?: string; requested_codes?: string[]};
        return item?.channel === channel && JSON.stringify(item.requested_codes) === JSON.stringify(codes[channel]);
      }))) throw new RitualsReviewError('采集范围与原单不一致，已停止提交。请核对原单。');
  progress('采集完成，正在等待核验结果…');
  return api.submitCaptures(id, standard, captures);
}
