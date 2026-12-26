export const WEISAS_ORIGIN = 'https://weisas-admin.baozun.com';
const AUTH_STORAGE_KEY = 'QXV0aG9yaXphdGlvbg==';
const LOGIN_EXPIRED_CODES = new Set(['110101', '110302', '110303', '110304', '999998']);
export const ZIP_LIMIT = 64 * 1024 * 1024;

export class WeisasError extends Error {}

export function fail(code, message) {
  throw Object.assign(new WeisasError(message), {code});
}

export function positiveId(value) {
  if ((typeof value !== 'string' && !Number.isSafeInteger(value)) || !/^[1-9]\d*$/.test(value))
    fail('INVALID_ID', '编号无效，请核对原任务和登录账号。');
  return String(value);
}

function readWeisasAuthorization(storage) {
  try {
    const encoded = storage?.getItem(AUTH_STORAGE_KEY);
    if (!encoded) return '';
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    return typeof value === 'string' && value.trim() && !/[\r\n]/.test(value) ? value : '';
  } catch {
    return '';
  }
}

export function parseWeisasResponse(status, json) {
  if (status === 401 || String(json?.statusCode) === '401' || LOGIN_EXPIRED_CODES.has(String(json?.statusCode)))
    fail('LOGIN_REQUIRED', '请重新登录智慧商城后继续原任务。');
  if (status === 504) fail('GATEWAY_TIMEOUT', '智慧商城响应超时，请稍后核对原任务。');
  if (status !== 200 || json?.statusCode !== '100010')
    fail('WEISAS_ERROR', '智慧商城未返回成功结果，请在后台核对原任务。');
  return json.data;
}

export function validateZip(bytes, maxBytes = ZIP_LIMIT) {
  if (bytes instanceof Uint8Array && bytes.length >= 22 && bytes.length <= Math.min(maxBytes, ZIP_LIMIT)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const header = view.getUint32(0, true);
    // 目录结束记录后只允许 ZIP 注释，拦截中途截断的下载。
    if (header === 0x04034b50 || header === 0x06054b50) {
      const end = bytes.length - 22;
      for (let i = end; i >= Math.max(0, end - 65535); i--) {
        if (view.getUint32(i, true) === 0x06054b50 && i + view.getUint16(i + 20, true) === end)
          return bytes;
      }
    }
  }
  fail('INVALID_ZIP', '导出文件不是有效的 ZIP 或超过 64 MiB，请核对原导出记录。');
}

async function readDownload(response) {
  if (Number(response.headers.get('content-length')) > ZIP_LIMIT)
    fail('INVALID_ZIP', '导出 ZIP 超过 64 MiB，请核对原导出记录。');
  const chunks = [];
  let size = 0;
  // 限制实际读取量，不能只依赖 Content-Length。
  const reader = response.body?.getReader();
  if (!reader) fail('INVALID_ZIP', '下载内容为空，请核对原导出记录。');
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > ZIP_LIMIT) {
      await reader.cancel();
      fail('INVALID_ZIP', '导出 ZIP 超过 64 MiB，请核对原导出记录。');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (bytes[0] !== 0x50) {
    let json;
    try { json = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* 非 JSON 交给 ZIP 校验 */ }
    if (json?.statusCode) parseWeisasResponse(response.status, json);
  }
  return validateZip(bytes);
}

export function createWeisasClient({fetchImpl, storage, origin, expectedShopId, expectedStoreName, expectedOperatorId}) {
  if (origin !== WEISAS_ORIGIN) fail('INVALID_ORIGIN', '请打开智慧商城后台。');

  async function request(path, body, signal, download = false) {
    const headers = {};
    const authorization = readWeisasAuthorization(storage);
    if (authorization) headers.Authorization = authorization;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetchImpl(WEISAS_ORIGIN + path, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
      mode: 'same-origin', credentials: 'include', redirect: 'error', cache: 'no-store', signal,
    });
    if (response.status === 401) parseWeisasResponse(401);
    if (download && response.status === 200) return readDownload(response);
    const json = await response.json().catch(() => null);
    const data = parseWeisasResponse(response.status, json);
    if (path === '/api/admin/v1/item/batch/export' && json.msg !== 'success')
      fail('EXPORT_UNKNOWN', '导出结果不明，请核对原导出记录，切勿重复提交。');
    return data;
  }

  return {
    expectedShopId, expectedStoreName, expectedOperatorId,
    getStoreDetail: signal => request('/api/admin/v1/store/detail', undefined, signal),
    getUserInfo: signal => request('/api/admin/v1/user/info?appId=1', undefined, signal),
    items(page, listStatus, signal) {
      if (listStatus !== '2' && listStatus !== '1') fail('INVALID_STATUS', '请核对商品状态。');
      return request('/api/admin/v1/item/list', {
        page, pageSize: 100, orderList: [{property: 'id', direction: 'DESC'}], listStatus,
      }, signal);
    },
    prices: (page, signal) => request('/api/storeprice/list.json', {page, pageSize: 500}, signal),
    submit: () => request('/api/admin/v1/item/batch/export', {type: '2'}),
    history: (page, signal) => request('/api/admin/v1/file/export/page/list',
      {page, pageSize: 10, eventType: 102, config: 1}, signal),
    download: id => request('/api/admin/v1/file/export/' + positiveId(id) + '/download', undefined, undefined, true),
  };
}

export function requireShopId(value) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value))
    fail('WRONG_SHOP', '缺少有效的店铺编号，请核对任务的店铺配置。');
  return value;
}

export async function verifyAapeIdentity(client, options = client) {
  const {expectedShopId, expectedStoreName, expectedOperatorId, signal} = options ?? {};
  requireShopId(expectedShopId);
  const store = await client.getStoreDetail(signal);
  if (String(store?.id) !== expectedShopId || typeof store.name !== 'string' || !store.name.trim()
      || (expectedStoreName === undefined ? !/AAPE/i.test(store.name) : store.name !== expectedStoreName))
    fail('WRONG_SHOP', '当前店铺与任务不符，请切换到任务指定的店铺后继续。');
  const user = await client.getUserInfo(signal);
  if (expectedOperatorId !== undefined && String(user?.id) !== String(expectedOperatorId))
    fail('OPERATOR_CHANGED', '操作员已变更，请用原账号登录后继续原任务。');
  return {shopId: expectedShopId, shopName: store.name, operatorId: positiveId(user?.id)};
}
