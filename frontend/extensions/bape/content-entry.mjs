import {WEISAS_ORIGIN, WeisasError, createWeisasClient, fail, positiveId, verifyBapeIdentity} from './weisas-api.mjs';
import {collectFullInventory, readHistory} from './inventory.mjs';
import {createTransferStore, createdMs, matchExportHistory} from './export-flow.mjs';

function install() {
  if (window !== window.top || location.origin !== WEISAS_ORIGIN) return;
  const client = createWeisasClient({
    origin: location.origin, fetchImpl: fetch, storage: {getItem: key => localStorage.getItem(key)},
  });
  const transfers = createTransferStore();
  const attempted = new Map();
  let completed;

  async function poll(criteria) {
    const records = await readHistory(client, criteria.submittedAfterMs);
    await verifyBapeIdentity(client, criteria.operatorId);
    return matchExportHistory(records, criteria);
  }

  async function run(action, payload = {}) {
    const {expectedOperatorId, transferId, taskId} = payload;
    if (action === 'preflight') return verifyBapeIdentity(client, expectedOperatorId);
    if (action === 'collectInventory') return collectFullInventory(client, {expectedOperatorId});
    if (action === 'releaseTransfer') {
      transfers.release(transferId);
      return {};
    }
    const operatorId = positiveId(expectedOperatorId);
    if (attempted.has(taskId) && attempted.get(taskId) !== operatorId)
      fail('OPERATOR_CHANGED', '请用原账号核对导出记录。');
    if (action === 'readChunk') {
      try {
        await verifyBapeIdentity(client, operatorId);
        return transfers.readChunk(transferId, payload.index, operatorId);
      } catch (error) {
        transfers.release(transferId);
        throw error;
      }
    }
    await verifyBapeIdentity(client, operatorId);
    if (action === 'submitExport') {
      if (typeof taskId !== 'string' || !taskId.trim() || attempted.has(taskId))
        fail('EXPORT_UNKNOWN', '请核对原任务的导出记录，切勿重复提交。');
      // 请求送出前即标记。超时或断线都不能作为再次提交的依据。
      attempted.set(taskId, operatorId);
      await client.submit();
      return {operatorId};
    }
    if (action === 'pollExport') {
      const submittedAfterMs = payload.submittedAfterMs ?? createdMs(payload.submittedAfter);
      if (!Number.isFinite(submittedAfterMs) || !Array.isArray(payload.baselineIds))
        fail('INVALID_BASELINE', '缺少盘点记录，请核对原任务。');
      const criteria = {operatorId, submittedAfterMs, baselineIds: payload.baselineIds.map(positiveId)};
      if (typeof taskId === 'string' && taskId.trim()) attempted.set(taskId, operatorId);
      completed = undefined;
      const {state, record, candidates} = await poll(criteria);
      if (candidates) return {state, candidates: candidates.map(row => ({id: String(row.id)}))};
      if (!record) return {state};
      const id = positiveId(record.id);
      if (state === 'COMPLETE') completed = {id, criteria};
      return {state, record: {id, fileName: record.fileName, createTime: record.createTime}};
    }
    if (action === 'downloadExport') {
      const id = positiveId(payload.exportTaskId);
      if (completed?.id !== id || completed.criteria.operatorId !== operatorId)
        fail('EXPORT_NOT_VERIFIED', '请先核对原导出记录。');
      const match = await poll(completed.criteria);
      if (match.state !== 'COMPLETE' || String(match.record.id) !== id)
        fail('EXPORT_NOT_VERIFIED', '导出记录有变化，请核对原任务，切勿重复提交。');
      const bytes = await client.download(id);
      await verifyBapeIdentity(client, operatorId);
      return transfers.put(bytes, operatorId);
    }
    fail('INVALID_ACTION', '请核对插件版本。');
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender?.id !== chrome.runtime.id || sender.tab || message?.namespace !== 'bape-price-review')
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
