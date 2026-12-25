import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { handleConfigPreview } from './workstation-preview/config-preview.mjs';

test('no local preview is available, including to a signed-in employee', () => {
  const json = (body, status) => ({ body, status });
  for (const [role, status, code] of [
    [{}, 404, 'RESOURCE_NOT_FOUND'],
    [{ denied: true }, 403, 'PERMISSION_DENIED'],
    [{ signedOut: true }, 401, 'UNAUTHENTICATED'],
    [{ denied: true, signedOut: true }, 401, 'UNAUTHENTICATED'],
  ]) {
    assert.deepEqual(handleConfigPreview(json, role), { status, body: { error: { code } } });
  }
});

test('workstation denies unknown previews and does not bypass origin or role checks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workstation-preview-'));
  const dist = join(root, 'dist');
  let child, exited;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill();
    if (exited) await exited;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(dist);
  await writeFile(join(dist, 'index.html'), '<title>Test</title>');
  const port = 30000 + Math.floor(Math.random() * 8000) * 2;
  const script = fileURLToPath(new URL('./workstation-preview/workstation-preview.mjs', import.meta.url));
  child = spawn(process.execPath, [script, dist], {
    env: { ...process.env, PORTAL_FIXTURE_BASE_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  exited = once(child, 'exit');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', data => { output += data; });
  const origins = [port, port + 1].map(p => 'http://127.0.0.1:' + p);
  for (let i = 0; i < 160 && child.exitCode === null && !origins.every(o => output.includes(o)); i++) {
    await delay(50);
  }
  assert.ok(origins.every(o => output.includes(o)) && child.exitCode === null, 'Both fixture listeners must start');
  for (const origin of origins) {
    const me = await fetch(origin + '/api/core/v1/me');
    assert.equal(me.status, 200);
    const csrf = me.headers.get('set-cookie').match(/__Host-ops-core-csrf=([^;]+)/)[1];
    const headers = { origin, 'x-csrf-token': csrf, 'content-type': 'application/json' };
    const post = (path, extra) => fetch(origin + path, {
      method: 'POST', headers: { ...headers, ...extra }, body: '{}',
    });
    const brands = await (await fetch(origin + '/api/core/v1/brands')).json();
    assert.ok(brands.items.length > 0);
    for (const { brand_id } of brands.items) {
      const query = '?brand_id=' + encodeURIComponent(brand_id);
      const apps = await (await fetch(origin + '/api/core/v1/applications' + query)).json();
      const grants = await (await fetch(origin + '/api/core/v1/me/permissions' + query)).json();
      assert.equal([...apps.items, ...grants.permissions].some(item => item.module_id === 'P3'), false);
    }
    const path = '/api/p3/v1/brands/sample-store/sample';
    assert.equal((await post(path, { 'x-csrf-token': 'wrong' })).status, 403);
    assert.equal((await post(path, { origin: 'https://wrong.invalid' })).status, 403);
    for (const route of ['/api/p3/v1', path, path + '/execute']) {
      const response = await post(route);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: { code: 'RESOURCE_NOT_FOUND' } });
    }
    assert.equal((await post('/__fixture/role?denied=yes')).status, 200);
    assert.equal((await post(path)).status, 403);
    assert.equal((await post('/api/core/v1/auth/logout')).status, 200);
    assert.equal((await post(path)).status, 401);
  }
});
