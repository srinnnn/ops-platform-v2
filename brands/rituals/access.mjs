import { createCoreClient } from '@ops-platform/core-sdk';

const application = 'rituals-price-audit';
const shops = Object.freeze({
  "sit-rituals-review": "6fda585d42e1e842fcdc26a34888c3be"
});

// 页面只能读回原单。店铺实际归属、操作权限和回执仍由 P4 在服务端校验。
export async function readOriginalReview(original, signal) {
  const { shop_id, brand_id, application_id, task_id, execution_id } = original;
  if (typeof shop_id !== 'string' || !Object.hasOwn(shops, shop_id) ||
      shops[shop_id] !== brand_id || application_id !== application ||
      typeof task_id !== 'string' || !task_id.trim() ||
      typeof execution_id !== 'string' || !execution_id.trim()) {
    throw new Error('原任务与当前项目或店铺不符。');
  }
  const client = await createCoreClient(signal);
  const scope = { brand_id, application_id, module_id: 'P4' };
  const { permissions } = await client.permissions(scope, signal);
  if (!permissions.some(item => item.action === 'view')) {
    throw new Error('当前账号没有这项复查的查看权限。');
  }
  const task = await client.task(execution_id, signal);
  if (task.brand_id !== brand_id || task.module_id !== 'P4' ||
      task.application_id !== application_id || task.task_id !== task_id) {
    throw new Error('返回的任务与原单不符。');
  }
  return task;
}
