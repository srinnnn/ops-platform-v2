import {WEISAS_ORIGIN, WeisasError, createWeisasClient, fail, positiveId, verifyAapeIdentity} from './weisas-api.mjs';
import {collectFullInventory, readHistory} from './inventory.mjs';
import {createTransferStore, createdMs, matchExportHistory} from './export-flow.mjs';

function install() {
  if (window !== window.top || location.origin !== WEISAS_ORIGIN) return;
  const client = createWeisasClient({
    origin: location.origin, fetchImpl: fetch, storage: {getItem: key => localStorage.getItem(key)},
  });
  const transfers = createTransferStore();
  const attempted = new Map();

  async function poll(criteria) {
    const records = await readHistory(client, criteria.submittedAfterMs);
    await verifyAapeIdentity(client, criteria);
    return matchExportHistory(records, criteria);
  }

  async function run(action, payload = {}) {
    if (action === 'ping') return {ready: true};
    const {expectedShopId, expectedStoreName, expectedOperatorId, transferId, taskId} = payload;
    const identity = {expectedShopId, expectedStoreName, expectedOperatorId};
    if (action === 'preflight') return verifyAapeIdentity(client, identity);
    if (action === 'collectInventory') return collectFullInventory(client, identity);
    if (action === 'releaseTransfer') {
      transfers.release(transferId);
      return {};
    }
    const operatorId = positiveId(expectedOperatorId);
    if (action === 'readChunk') {
      try {
        await verifyAapeIdentity(client, identity);
        return await transfers.readChunk(transferId, payload.index, operatorId, expectedShopId);
      } catch (error) {
        transfers.release(transferId);
        throw error;
      }
    }
    const {shopName} = await verifyAapeIdentity(client, identity);
    identity.expectedStoreName = shopName;
    if (typeof taskId !== 'string' || !taskId.trim())
      fail('INVALID_ID', '缺少任务编号，请核对原任务。');
    const previous = attempted.get(taskId);
    if (previous && previous.operatorId !== operatorId)
      fail('OPERATOR_CHANGED', '请用原账号核对导出记录。');
    if (previous && previous.expectedShopId !== expectedShopId)
      fail('WRONG_SHOP', '请切回原任务指定的店铺。');
    if (action === 'submitExport') {
      if (previous)
        fail('EXPORT_UNKNOWN', '请核对原任务的导出记录，切勿重复提交。');
      // 请求送出前即标记。超时或断线都不能作为再次提交的依据。
      attempted.set(taskId, {expectedShopId, operatorId});
      await client.submit();
      await verifyAapeIdentity(client, identity);
      return {operatorId};
    }
    if (action === 'pollExport') {
      const submittedAfterMs = payload.submittedAfterMs ?? createdMs(payload.submittedAfter);
      if (!Number.isFinite(submittedAfterMs) || !Array.isArray(payload.baselineIds))
        fail('INVALID_BASELINE', '缺少盘点记录，请核对原任务。');
      const criteria = {...identity, operatorId, submittedAfterMs, baselineIds: payload.baselineIds.map(positiveId)};
      const current = {operatorId, expectedShopId};
      attempted.set(taskId, current);
      const {state, record, candidates} = await poll(criteria);
      if (candidates) return {state, candidates: candidates.map(row => ({id: String(row.id)}))};
      if (!record) return {state};
      const id = positiveId(record.id);
      if (state === 'COMPLETE') current.completed = {id, criteria};
      return {state, record: {id, fileName: record.fileName, createTime: record.createTime}};
    }
    if (action === 'downloadExport') {
      const id = positiveId(payload.exportTaskId);
      const completed = previous?.completed;
      if (completed?.id !== id)
        fail('EXPORT_NOT_VERIFIED', '请先核对原导出记录。');
      const match = await poll(completed.criteria);
      if (match.state !== 'COMPLETE' || String(match.record.id) !== id)
        fail('EXPORT_NOT_VERIFIED', '导出记录有变化，请核对原任务，切勿重复提交。');
      const bytes = await client.download(id);
      await verifyAapeIdentity(client, identity);
      return transfers.put(bytes, operatorId, expectedShopId);
    }
    fail('INVALID_ACTION', '请核对插件版本。');
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender?.id !== chrome.runtime.id || sender.tab || message?.namespace !== 'aape-price-review')
      return false;
    void run(message.action, message.payload).then(
      data => reply({ok: true, ...data}),
      error => reply(error instanceof WeisasError
        ? {ok: false, code: error.code, message: error.message}
        : {ok: false, code: 'WEISAS_ERROR', message: '智慧商城连接中断，请核对原任务，切勿重复提交。'}),
    );
    return true;
  });
}

install();
