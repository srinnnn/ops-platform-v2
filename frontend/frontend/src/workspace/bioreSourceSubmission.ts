import type { ReviewTask } from '../api/p4';

type Batch = { request_id: string; entries: unknown[]; pending_sources?: string[] };
type Submission = { batch: string; items: string[]; oms: boolean };

export function submissionKey(task: ReviewTask) {
  return 'portal:p4:biore:source:' + JSON.stringify([
    task.employee_id, task.brand_id, task.application_id, task.task_id, task.standard_sha256,
  ]);
}

function itemIds(rows: unknown[]) {
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || !('item_id' in row) ||
        typeof row.item_id !== 'string' || !/^\d{5,30}$/.test(row.item_id))
      throw Error('商品编号无法核对，请重新下载采集单并检查回执。');
    return row.item_id;
  });
}

// Persist only task-scoped fingerprints. Never copy prices, order details or the file to browser storage.
function fingerprints(key: string, ids: string[]) {
  return Promise.all([...new Set(ids)].map(async id => {
    const bytes = new TextEncoder().encode(key + ':' + id);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  }));
}

export async function readSubmission(task: ReviewTask, file: File): Promise<Submission> {
  if (!file.size || file.size > 3 * 1024 * 1024) throw Error('请选择 3 MiB 以内的采集回执。');
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw Error('无法读取采集回执，请选择采集生成的 JSON 文件。');
  }
  if (data?.task_id !== task.task_id || data.standard_sha256 !== task.standard_sha256 ||
      typeof data.request_id !== 'string' || !/^[a-f0-9]{32}$/.test(data.request_id))
    throw Error('回执与本次任务或复查标准不符，请检查选择的文件。');
  const facts = data.facts;
  if (!facts || typeof facts !== 'object' || !Object.keys(facts).length ||
      Object.keys(facts).some(k => k !== 'merchant' && k !== 'oms') ||
      ('merchant' in facts && (!Array.isArray(facts.merchant) || !facts.merchant.length)) ||
      ('oms' in facts && (!facts.oms || typeof facts.oms !== 'object' || Array.isArray(facts.oms))))
    throw Error('未找到有效的商品价格或订单加赠资料，请检查选择的文件。');
  const items = await fingerprints(submissionKey(task), itemIds(facts.merchant ?? []));
  return { batch: data.request_id, items, oms: 'oms' in facts };
}

export async function checkSubmission(key: string, packet: Batch, submission: Submission) {
  if (submission.batch !== packet.request_id)
    throw Error('采集批次不一致，请核对原任务的采集单。');
  const pending = new Set(await fingerprints(key, itemIds(packet.entries)));
  const needsOrders = packet.pending_sources?.includes('oms');
  return {
    allRequested: submission.items.every(item => pending.has(item)) && (!submission.oms || needsOrders),
    noneRequested: !!packet.pending_sources && submission.items.every(item => !pending.has(item)) &&
      (!submission.oms || !needsOrders),
  };
}

export function savedSubmission(raw: string): Submission {
  const value = JSON.parse(raw);
  if (typeof value?.batch !== 'string' || !Array.isArray(value.items) ||
      !value.items.every((id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) ||
      typeof value.oms !== 'boolean' || (!value.oms && !value.items.length))
    throw Error('本机保存的提交记录无法核对，请联系管理员确认原任务。');
  return value;
}
