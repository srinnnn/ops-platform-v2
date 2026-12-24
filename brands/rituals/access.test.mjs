import test from 'node:test';
import assert from 'node:assert/strict';
import { readOriginalReview } from './access.mjs';

const shops = {
  "sit-rituals-review": "6fda585d42e1e842fcdc26a34888c3be"
};
const application_id = 'rituals-price-audit';

for (const [shop_id, brand_id] of Object.entries(shops)) {
  const original = { shop_id, brand_id, application_id, task_id: 'task1', execution_id: 'exec1' };
  test(shop_id + ' 原单只读，拒绝错店、撤权、串单和中途换人', async t => {
    globalThis.document = { cookie: '' };
    globalThis.window = new EventTarget();
    t.after(() => { delete globalThis.window; delete globalThis.document; });
    const detail = { task_id: 'task1', execution_id: 'exec1', brand_id, application_id,
      module_id: 'P4', state: 'EXECUTION_COMPLETED', created_at: '2026-01-01T00:00:00Z',
      business_state: 'UNKNOWN', source_state: 'NOT_CONNECTED', receipt: null,
      error_code: null, evidence_ref: null };
    let user = 'e1', allowed = true, changeUser = false, changed = {};
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (path, opts) => {
      assert.equal(opts.method, 'GET');
      const url = new URL(path, 'https://example.invalid');
      calls.push(url.pathname);
      if (url.pathname === '/api/core/v1/me') {
        return Response.json({ employee_id: user, name: '测试账号', status: 'ACTIVE',
          is_superadmin: false, revision: 1 });
      }
      if (url.pathname === '/api/core/v1/me/permissions') {
        assert.deepEqual(Object.fromEntries(url.searchParams), { brand_id, module_id: 'P4', application_id });
        return Response.json({ brand_id, employee_id: user, authorization_revision: 1,
          permissions: allowed ? [{ module_id: 'P4', application_id, action: 'view' }] : [] });
      }
      assert.equal(url.pathname, '/api/core/v1/me/platform-tasks/exec1');
      if (changeUser) user = 'e2';
      return Response.json({ ...detail, ...changed });
    });
    for (const invalid of [{ shop_id: 'other' }, { shop_id: 'constructor' }, { brand_id: 'other' },
                           { application_id: 'other' }, { execution_id: '' }, { task_id: '' }]) {
      await assert.rejects(readOriginalReview({ ...original, ...invalid }), /当前项目/);
    }
    assert.equal(calls.length, 0);
    allowed = false;
    await assert.rejects(readOriginalReview(original), /查看权限/);
    assert.ok(!calls.some(path => path.includes('platform-tasks')));
    allowed = true;
    assert.equal((await readOriginalReview(original)).business_state, 'UNKNOWN');
    for (changed of [{ task_id: 'other' }, { application_id: 'other' }, { brand_id: 'other' },
                     { module_id: 'P3' }, { execution_id: 'other' }]) {
      await assert.rejects(readOriginalReview(original));
    }
    changed = {};
    changeUser = true;
    await assert.rejects(readOriginalReview(original), { code: 'ACTOR_CHANGED' });
  });
}
