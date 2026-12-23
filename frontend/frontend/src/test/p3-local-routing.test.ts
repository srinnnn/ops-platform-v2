// @vitest-environment node

import { createServer as createFixture, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, expect, test, vi } from 'vitest';

const p3Path = '/api/p3/v1/brands/fixture/sample-price-previews?probe=a%2Fb';
const configFile = fileURLToPath(new URL('../../vite.config.ts', import.meta.url));
let portal: ViteDevServer | undefined;
let listener: Server | undefined;
let functions: Server | undefined;

function origin(server: Server) {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function startPortal(target?: string) {
  vi.stubEnv('PORTAL_P3_TARGET', target);
  vi.stubEnv('PORTAL_TLS_CERT', undefined);
  vi.stubEnv('PORTAL_TLS_KEY', undefined);
  portal = await createServer({
    configFile, mode: 'test', logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  listener = createFixture(portal.middlewares);
  await new Promise<void>(resolve => listener!.listen(0, '127.0.0.1', resolve));
  return origin(listener);
}

afterEach(async () => {
  await portal?.close();
  portal = undefined;
  for (const server of [listener, functions]) {
    if (server) {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }
  listener = undefined;
  functions = undefined;
  vi.unstubAllEnvs();
});

test('P3 v1 defaults to an uncached 503 without a configured local service', async () => {
  const address = await startPortal();
  const response = await fetch(address + p3Path, { method: 'POST' });
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ code: 'API_ROUTING_NOT_CONFIGURED' });
});

test('P3 target must be a loopback origin', async () => {
  await expect(startPortal('http://external.example.invalid:8000')).rejects.toThrow('must target loopback');
  await expect(startPortal('http://127.0.0.1:8000/other')).rejects.toThrow('without a path, query or fragment');
});

test('P3 v1 keeps same-origin headers and forwards only the versioned prefix', async () => {
  const calls: { method?: string; url?: string; origin?: string; csrf?: string; cookie?: string; body: string }[] = [];
  functions = createFixture(async (request, response) => {
    request.setEncoding('utf8');
    let body = '';
    for await (const chunk of request) body += chunk;
    calls.push({
      method: request.method,
      url: request.url,
      origin: request.headers.origin,
      csrf: request.headers['x-csrf-token'] as string | undefined,
      cookie: request.headers.cookie,
      body,
    });
    if (request.url === '/api/p3/v1/health') {
      response.writeHead(302, { Location: '/redirect-probe' }).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"fixture":true}');
  });
  await new Promise<void>(resolve => functions!.listen(0, '127.0.0.1', resolve));

  const address = await startPortal(origin(functions));
  const session = '__Host-ops-core-session=fixture; __Host-ops-core-csrf=csrf-fixture';
  const headers = { Origin: address, 'X-CSRF-Token': 'csrf-fixture', Cookie: session };
  const response = await fetch(address + p3Path, { method: 'POST', headers, body: '{"fixture":true}' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ fixture: true });
  expect(calls).toEqual([
    { method: 'POST', url: p3Path, origin: address, csrf: 'csrf-fixture', cookie: session, body: '{"fixture":true}' },
  ]);

  await fetch(address + '/api/p3/v10/health', { headers: { Accept: 'application/json' } });
  await fetch(address + '/api/p2/v1/health', { headers: { Accept: 'application/json' } });
  expect(calls).toHaveLength(1);

  const redirect = await fetch(address + '/api/p3/v1/health', { redirect: 'manual' });
  expect(redirect.status).toBe(302);
  expect(calls.map(call => call.url)).toEqual([p3Path, '/api/p3/v1/health']);
});
