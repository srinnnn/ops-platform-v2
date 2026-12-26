import {AAPE_EXTENSION_NAMESPACE} from './constants';
import {AapeReviewError, sha256Hex} from './api';
import type {Inventory, ReviewConfig} from './types';

type Action = 'preflight' | 'startInventory' | 'submitExport' | 'pollExport' | 'downloadExport' | 'readChunk' | 'releaseTransfer';
const messages: Record<string, string> = {
  SITE_PERMISSION_REQUIRED: '请在 Chrome 插件选项页授权 AAPE 智慧商城站点。',
  MERCHANT_TAB_REQUIRED: '请打开智慧商城后台，登录指定店铺并刷新后台页面后继续。',
  LOGIN_REQUIRED: '请重新登录智慧商城指定店铺。',
  IDENTITY_AMBIGUOUS: '请只保留当前操作员的一个智慧商城后台标签页。',
  WRONG_SHOP: '请切换到工作台显示的智慧商城店铺。',
  OPERATOR_CHANGED: '请使用原任务的智慧商城操作员账号继续。',
  INVENTORY_CHANGED: '盘点期间商品或价格有变化，请核对库存和原单。',
};
const interrupted = '插件响应中断，请核对 Chrome 插件、智慧商城登录状态和原单导出记录，勿重复提交。';

export function aapeRpc<T>(scope: ReviewConfig, action: Action, payload: object, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const namespace = AAPE_EXTENSION_NAMESPACE;
  const requestId = crypto.randomUUID();
  const origin = window.location.origin;
  return new Promise((resolve, reject) => {
    function finish() {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', stop);
    }
    function stop() {
      finish();
      reject(signal.reason ?? new AapeReviewError(interrupted));
    }
    function receive(event: MessageEvent) {
      const reply = event.data;
      if (event.source !== window || event.origin !== origin || reply?.kind !== 'OPS_WORKSTATION_RPC_RESULT_V1' ||
          reply.namespace !== namespace || reply.requestId !== requestId) return;
      finish();
      const result = reply.data;
      if (reply.ok !== true || result == null || result.ok === false) {
        reject(new AapeReviewError(messages[result?.code] ?? interrupted));
      } else {
        resolve(result.data ?? result);
      }
    }
    const timeout = action === 'startInventory' ? 600000 : action === 'downloadExport' ? 180000 : 30000;
    const timer = window.setTimeout(stop, timeout);
    window.addEventListener('message', receive);
    signal.addEventListener('abort', stop, {once: true});
    try {
      window.postMessage({kind: 'OPS_WORKSTATION_RPC_V1', requestId, namespace, action,
        payload: {...payload, expectedShopId: scope.shop_id, expectedStoreName: scope.store_name}}, origin);
    } catch { stop(); }
  });
}

export async function preflight(scope: ReviewConfig, expectedOperatorId: string | undefined, signal: AbortSignal) {
  const id = await aapeRpc<{shopId: string; shopName: string; operatorId: string}>(scope, 'preflight', {expectedOperatorId}, signal);
  if (id.shopId !== scope.shop_id || id.shopName !== scope.store_name) throw new AapeReviewError(messages.WRONG_SHOP);
  if (!/^[1-9]\d*$/.test(id.operatorId) || expectedOperatorId && expectedOperatorId !== id.operatorId) {
    throw new AapeReviewError(messages.OPERATOR_CHANGED);
  }
  return id.operatorId;
}

interface Snapshot {
  operatorId: string; submittedAfter: string; expectedProducts: number; expectedSkus: number; expectedParts: number;
  baselineIds: string[]; inventorySha256: string; sellingCount: number; warehouseCount: number; sellingIdsSha256: string;
}
export async function collectInventory(scope: ReviewConfig, expectedOperatorId: string, signal: AbortSignal): Promise<Inventory> {
  const inv = await aapeRpc<Snapshot>(scope, 'startInventory', {expectedOperatorId}, signal);
  if (inv.operatorId !== expectedOperatorId) throw new AapeReviewError(messages.OPERATOR_CHANGED);
  return {operator_id: inv.operatorId, submitted_after: inv.submittedAfter, expected_products: inv.expectedProducts,
    expected_skus: inv.expectedSkus, expected_parts: inv.expectedParts, baseline_ids: inv.baselineIds,
    inventory_sha256: inv.inventorySha256, selling_count: inv.sellingCount, warehouse_count: inv.warehouseCount,
    selling_ids_sha256: inv.sellingIdsSha256};
}

interface Transfer {transferId: string; size: number; sha256: string; totalChunks: number}
interface Chunk {index: number; totalChunks: number; dataBase64: string}
const chunkSize = 1024 * 1024;
export async function downloadCaptureBlobViaChunks(scope: ReviewConfig, taskId: string,
  exportTaskId: string, expectedOperatorId: string, signal: AbortSignal) {
  const {transferId, size, sha256, totalChunks} = await aapeRpc<Transfer>(scope, 'downloadExport',
    {taskId, exportTaskId, expectedOperatorId}, signal);
  const invalid = new AapeReviewError('导出包分片不完整或校验失败，请核对原单导出文件。');
  if (!transferId) throw invalid;
  try {
    if (!Number.isSafeInteger(size) || size < 22 || size > 64 * chunkSize || totalChunks !== Math.ceil(size / chunkSize)) throw invalid;
    const bytes = new Uint8Array(size);
    for (let index = 0; index < totalChunks; index++) {
      const chunk = await aapeRpc<Chunk>(scope, 'readChunk', {transferId, index, expectedOperatorId}, signal);
      const offset = index * chunkSize;
      const length = Math.min(chunkSize, size - offset);
      if (chunk.index !== index || chunk.totalChunks !== totalChunks ||
          chunk.dataBase64?.length !== Math.ceil(length / 3) * 4) throw invalid;
      const decoded = atob(chunk.dataBase64);
      if (decoded.length !== length) throw invalid;
      for (let i = 0; i < length; i++) bytes[offset + i] = decoded.charCodeAt(i);
    }
    if (bytes[0] !== 80 || bytes[1] !== 75 || await sha256Hex(bytes.buffer) !== sha256) throw invalid;
    return {blob: new Blob([bytes], {type: 'application/zip'}), size, sha256};
  } finally {
    // A closed dialog still needs to release the transfer in the extension.
    await aapeRpc(scope, 'releaseTransfer', {transferId, expectedOperatorId}, AbortSignal.timeout(5000)).catch(() => {});
  }
}
