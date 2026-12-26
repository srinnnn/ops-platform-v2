import {ReviewError} from './api';
import {COLUMBIA_EXTENSION_NAMESPACE} from './constants';
import type {Task} from './types';

const guidance: Record<string, string> = {
  SITE_PERMISSION_REQUIRED: '请在统一插件的选项页允许访问微盟后台，再继续原单。',
  LOGIN_REQUIRED: '请先在微盟后台完成登录或验证，再继续原单。',
  waiting: '微盟页面仍在加载，请稍后继续原单。',
  WRONG_PAGE: '请打开对应的微盟后台页面，再继续原单。',
  MERCHANT_TAB_REQUIRED: '请打开微盟后台并刷新该标签页，再继续原单。',
};
const interrupted = '未能连接统一插件，请检查插件是否启用，刷新微盟后台标签页后继续原单。';

interface Row {id: string | null; name: string; price?: string; state?: string}
type Page = {
  status: 'preview';
  kind: 'coupon' | 'web-tasks' | 'coupon-products';
  total: number;
  count: number;
  rows: Row[];
  couponId?: string;
} | {
  status: 'preview';
  kind: 'web-detail';
  detail: {id: string; title: string; message: string; startTime: string; endTime: string};
};

function readPage(task: Task, signal: AbortSignal): Promise<Page> {
  if (task.state !== 'COLLECTING' || (task.operation !== 'web' && task.operation !== 'coupon')) {
    throw new ReviewError('请先核对原单的采集状态。');
  }
  signal.throwIfAborted();
  const namespace = COLUMBIA_EXTENSION_NAMESPACE;
  const requestId = crypto.randomUUID();
  const origin = window.location.origin;
  return new Promise((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      window.removeEventListener('message', receive);
    }
    function stop() {
      cleanup();
      reject(signal.reason ?? new ReviewError(interrupted));
    }
    function receive(event: MessageEvent) {
      const reply = event.data;
      if (event.source !== window || event.origin !== origin || reply?.kind !== 'OPS_WORKSTATION_RPC_RESULT_V1' ||
          reply.namespace !== namespace || reply.requestId !== requestId) return;
      cleanup();
      const result = reply.data;
      if (reply.ok !== true || result?.ok === false) {
        reject(new ReviewError(guidance[result?.code] ?? interrupted));
        return;
      }
      const data = result?.data ?? result;
      if (data?.status !== 'preview') {
        reject(new ReviewError(data?.message || guidance[data?.status] ||
          '采集内容不完整，尚未回传。请关闭遮挡弹窗，等页面加载完成后继续原单。'));
        return;
      }
      resolve(data);
    }
    const timer = window.setTimeout(stop, 30000);
    window.addEventListener('message', receive);
    signal.addEventListener('abort', stop, {once: true});
    try {
      window.postMessage({kind: 'OPS_WORKSTATION_RPC_V1', namespace, requestId, action: 'read',
        payload: {taskId: task.task_id, operation: task.operation}}, origin);
    } catch { stop(); }
  });
}

// The plugin only previews one page. Keep source data in memory for this task.
export interface Collection {
  taskId: string;
  total?: number;
  rows: Row[];
  pages: number;
  targets: Row[];
  records: {id: string; name: string; [field: string]: unknown}[];
}

const coupons = [{id: '68114886', name: '满2000减200'}, {id: '68116882', name: '满1000减100'}];
const text = (value: unknown) => typeof value === 'string' && Boolean(value.trim());

export function instruction(task: Task, session?: Collection) {
  const web = task.operation === 'web';
  const target = session?.targets[session.records.length];
  const page = session?.total ? '下一页（已读取 ' + session.rows.length + ' / ' + session.total + ' 条）' : '';
  if (!target) return '请打开' + (web ? '生效中的任务列表' : '优惠券列表') + page + '。';
  return web ? '请打开任务「' + target.name + '」的预览详情。' :
    '请核对券号 ' + target.id + '（' + target.name + '），打开该券的指定商品列表' + page + '。';
}

export function appendPage(task: Task, page: Page, session?: Collection): Collection {
  if (session && session.taskId !== task.task_id) throw new ReviewError('任务已变化，请重新核对原单。');
  const state = session ?? {taskId: task.task_id, rows: [], pages: 0, targets: [], records: []};
  const web = task.operation === 'web';
  const target = state.targets[state.records.length];
  const mismatch = new ReviewError('当前页面与采集范围不符。' + instruction(task, state));
  if (page.kind === 'web-detail') {
    const detail = page.detail;
    if (!web || !target || !text(detail?.id) || (target.id !== null && detail.id !== target.id) ||
        detail.title !== target.name || state.records.some(row => row.id === detail.id) ||
        ![detail.message, detail.startTime, detail.endTime].every(text)) throw mismatch;
    const record = {id: detail.id, name: detail.title, status: target.state, speech: detail.message,
      start: detail.startTime, end: detail.endTime};
    return {...state, records: [...state.records, record]};
  }
  if (page.kind !== (web ? 'web-tasks' : target ? 'coupon-products' : 'coupon') ||
      !Array.isArray(page.rows) || !page.rows.length || page.count !== page.rows.length ||
      !Number.isSafeInteger(page.total) || (state.total != null && page.total !== state.total) ||
      (target && page.couponId != null && page.couponId !== target.id)) throw mismatch;
  const pages = state.pages + 1;
  const rows = [...state.rows, ...page.rows.map(({id, name, state, price}) =>
    target ? {id, name, price, page: pages} : {id, name, state})];
  const ids = rows.map(row => row.id).filter(id => id !== null);
  if (rows.length > page.total || new Set(ids).size !== ids.length ||
      (web && new Set(rows.map(row => row.name)).size !== rows.length) ||
      rows.some(row => !text(row.name) || (web && (row.state !== '生效中' || (row.id !== null && !text(row.id)))) ||
        (!web && (!row.id || !/^\d+$/.test(row.id))) || (target && !text(row.price)))) {
    throw new ReviewError('页面重复或缺少关键字段，请核对当前页和总条数，再读取未采集的页面。');
  }
  if (!web && !target && coupons.every(c => rows.some(row => row.id === c.id && row.name === c.name))) {
    return {...state, targets: coupons, rows: [], total: undefined, pages: 0};
  }
  if (rows.length < page.total) return {...state, rows, pages, total: page.total};
  if (web) return {...state, targets: rows, rows: [], total: undefined, pages: 0};
  if (!target?.id) throw new ReviewError('请核对优惠券列表是否包含满2000减200和满1000减100两张指定券。');
  const record = {id: target.id, name: target.name, mode: '指定商品', products: rows, total: page.total, pages, complete: true};
  return {...state, records: [...state.records, record], rows: [], total: undefined, pages: 0};
}

export async function collect(task: Task, signal: AbortSignal, session?: Collection) {
  return appendPage(task, await readPage(task, signal), session);
}
