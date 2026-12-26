import {ZIP_LIMIT, fail, requireShopId, validateZip} from './weisas-api.mjs';

export function createdMs(value) {
  if (typeof value !== 'string') return NaN;
  // 商城未标注时区的时间一律按北京时间解释。
  const iso = value.replace(' ', 'T');
  return Date.parse(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(iso) ? iso + '+08:00' : iso);
}

export function matchExportHistory(records, {expectedShopId, operatorId, baselineIds, submittedAfterMs}) {
  requireShopId(expectedShopId);
  const baseline = new Set(baselineIds.map(String));
  const candidates = records.filter(rec => {
    if (String(rec.storeId) !== expectedShopId || String(rec.userId) !== String(operatorId)
        || Number(rec.eventType) !== 102 || baseline.has(String(rec.id))
        || !(createdMs(rec.createTime) >= submittedAfterMs - 60000)) return false;
    let query;
    try { query = JSON.parse(rec.queryContent); } catch { return false; }
    return Number(query?.type) === 2 && String(query.storeId) === expectedShopId;
  });
  if (!candidates.length) return {state: 'PENDING'};
  if (candidates.length > 1) return {state: 'AMBIGUOUS', candidates};
  const [record] = candidates;
  if (record.eventStatus === 3 && record.fileResult === true) return {state: 'COMPLETE', record};
  if (record.eventStatus === 4 || (record.eventStatus === 3 && record.fileResult === false))
    return {state: 'FAILED', record};
  return {state: 'PENDING', record};
}

export async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

export function base64ToBytes(text) {
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}

export function createTransferStore({maxBytes = ZIP_LIMIT, chunkSize = 1048576, ttlMs = 300000} = {}) {
  if (![maxBytes, chunkSize, ttlMs].every(n => Number.isSafeInteger(n) && n > 0) || chunkSize > 1048576)
    fail('INVALID_TRANSFER', '分片参数无效，请核对插件版本。');
  const entries = new Map();

  function release(transferId) {
    clearTimeout(entries.get(transferId)?.timer);
    entries.delete(transferId);
  }

  async function put(input, operatorId, expectedShopId) {
    requireShopId(expectedShopId);
    const bytes = new Uint8Array(validateZip(input, maxBytes));
    const transferId = crypto.randomUUID();
    const totalChunks = Math.ceil(bytes.length / chunkSize);
    const digest = await sha256(bytes);
    const timer = setTimeout(() => release(transferId), ttlMs);
    timer.unref?.();
    entries.set(transferId, {bytes, operatorId, expectedShopId, totalChunks, timer,
      read: new Set(), expires: Date.now() + ttlMs});
    return {transferId, size: bytes.length, totalChunks, sha256: digest};
  }

  async function readChunk(transferId, index, operatorId, expectedShopId) {
    const entry = entries.get(transferId);
    if (!entry || Date.now() >= entry.expires) {
      release(transferId);
      fail('TRANSFER_EXPIRED', '文件缓存已释放，请从原导出记录重新下载。');
    }
    if (entry.expectedShopId !== expectedShopId)
      fail('WRONG_SHOP', '请切回原任务指定的店铺。');
    if (entry.operatorId !== operatorId)
      fail('OPERATOR_CHANGED', '请用原账号核对导出记录。');
    if (!Number.isSafeInteger(index) || index < 0 || index >= entry.totalChunks)
      fail('INVALID_CHUNK', '分片编号无效，请核对原导出记录。');
    const start = index * chunkSize;
    const chunk = entry.bytes.subarray(start, start + chunkSize);
    const digest = await sha256(chunk);
    entry.read.add(index);
    if (entry.read.size === entry.totalChunks) release(transferId);
    return {index, totalChunks: entry.totalChunks, dataBase64: bytesToBase64(chunk), sha256: digest};
  }

  return {put, readChunk, release};
}
