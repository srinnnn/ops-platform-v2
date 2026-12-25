import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('granted review access is effective for both identities and tasks remain private', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workstation-roles-'));
  const dist = join(root, 'dist');
  await mkdir(dist);
  await writeFile(join(dist, 'index.html'), '');
  const port = 30000 + process.pid % 30000;
  const key = randomUUID();
  const previous = join(root, 'preview-review-' + port + '.json');
  const legacy = JSON.stringify([{row: {
    task_id: 'previous', employee_id: 'fixture-employee', brand_id: 'previous-brand',
    application_id: 'previous-app', idempotency_key: key, archive_state: 'ARCHIVED',
    original_file_id: 'previous-file',
  }}]);
  await writeFile(previous, legacy);
  const current = join(root, 'sample-v1-review-' + port + '-fixture-employee.json');
  const unrelated = JSON.parse(legacy)[0];
  unrelated.row.original_file_id = 'unrelated-file';
  unrelated.row.task_id = 'unrelated';
  await writeFile(current, JSON.stringify([unrelated]));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./workstation-preview/workstation-preview.mjs', import.meta.url)), dist], {
    env: { ...process.env, PORTAL_FIXTURE_BASE_PORT: String(port) }, stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
    for (const file of ['automation-'+(port+1)+'-grant.json','preview-review-'+port+'.json', 'preview-review-'+(port+1)+'.json', 'sample-v1-review-'+port+'-fixture-employee.json', 'sample-v1-review-'+(port+1)+'-fixture-admin.json', 'dist/index.html']) await rm(join(root, file), { force: true });
    await rmdir(dist);
    await rmdir(root);
  });
  const employee = 'http://127.0.0.1:' + port;
  const admin = 'http://127.0.0.1:' + (port + 1);
  for (let n = 0; n < 100; n++) {
    if (child.exitCode !== null) throw Error('Preview failed to start');
    if (await fetch(admin + '/__fixture/id').then(r => r.ok, () => false)) break;
    await pause(50);
  }
  const brand = 'demo-review';
  const scope = '?brand_id=' + brand + '&application_id=p4-sample-review';
  const path = '/api/p4/v2/tasks';
  for (const file of ['previous-file', 'unrelated-file']) {
    const access = await fetch(employee + '/api/core/v1/files/' + file + '/access-authorizations', {
      method: 'POST', body: JSON.stringify({brand_id: brand}),
    });
    assert.equal(access.status, 404);
  }
  assert.deepEqual((await (await fetch(employee + path + scope)).json()).items, []);
  const body = Buffer.from(await (await fetch(admin + '/__fixture/sample.xlsx')).arrayBuffer());
  for (const host of [employee, admin]) {
    const me = await (await fetch(host + '/api/core/v1/me')).json();
    const grants = await (await fetch(host + '/api/core/v1/me/permissions' + scope)).json();
    assert.ok(grants.permissions.some(p => p.application_id === 'p4-sample-review' && p.action === 'execute'));
    const draft = await fetch(host + path + '/drafts', {
      method: 'POST', headers: { 'Idempotency-Key': key },
      body: JSON.stringify({ filename: 'sample.xlsx', size: body.length, sha256: createHash('sha256').update(body).digest('hex') }),
    });
    assert.equal(draft.status, 200);
    const row = await draft.json();
    assert.equal(row.employee_id, me.employee_id);
    assert.equal(row.brand_id, brand);
    assert.notEqual(row.task_id, 'previous');
    const listing = await (await fetch(host + path + scope)).json();
    assert.deepEqual(listing.items.map(item => item.task_id), [row.task_id]);
    const other = host === admin ? employee : admin;
    assert.equal((await fetch(other + path + '/' + row.task_id + scope)).status, 404);
  }
  assert.equal(await readFile(previous, 'utf8'), legacy);
  const records = JSON.parse(await readFile(current, 'utf8'));
  assert.deepEqual(records.filter(entry => entry.row.task_id === 'unrelated'), [unrelated]);
  const summary = '/api/core/v1/statistics/task-summary';
  assert.equal((await fetch(employee + summary)).status, 403);
  const stats = await (await fetch(admin + summary)).json();
  assert.deepEqual(stats.sources.map(source => source.module_id), ['P4']);
  assert.equal(stats.sources[0].created_task_count, 2);
  assert.equal(stats.coverage.platform_wide, false);
  for (const metric of ['created_task_count', 'running_application_count', 'queued_task_count']) {
    assert.equal(stats.sources[0].coverage.metrics[metric], 'AVAILABLE');
    assert.equal(stats.coverage.metrics[metric], 'PARTIAL');
    assert.equal(stats.totals[metric], null);
  }
  await fetch(admin + '/__fixture/role?denied=yes', { method: 'POST', headers:{origin:admin} });
  assert.equal((await fetch(admin + summary)).status, 403);
  assert.equal((await fetch(admin + path + scope)).status, 403);
  await fetch(admin + '/__fixture/role?denied=no', { method: 'POST', headers:{origin:admin} });
  assert.equal((await fetch(admin + path + scope)).status, 200);
});

test('unsupported project settings stop the preview before it opens a port', () => {
  const script = fileURLToPath(new URL('./workstation-preview/workstation-preview.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    env: { ...process.env, WORKSTATION_SAMPLE_SOURCE: 'unused' },
    timeout: 5000, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /不支持的工作台预览配置/);
});
