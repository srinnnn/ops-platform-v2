const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const frontend = join(__dirname, '..');
const brandScript = readFileSync(join(frontend, 'brands.js'), 'utf8');
const authScript = readFileSync(join(frontend, 'auth-ui.js'), 'utf8');
const pathScript = readFileSync(join(frontend, 'workbench-path.js'), 'utf8');
const origin = 'https://portal.example.invalid';
const fixtureOrigin = 'https://portal.company.example.invalid';
const prefix = '/workbench/p2';
const searchPath = '/api/vector/search';
const csrfHeader = 'X-CSRF-Token';
const csrfCookie = '__Host-ops-core-csrf';

function workbench({ query = '?brand=FIXTURE', cookie = '', coreMode = true, account, mounted = false } = {}) {
  const requests = [];
  const elements = new Map();
  const element = () => ({
    style: {}, addEventListener() {}, replaceChildren() {}, append() {}, prepend() {}, remove() {},
  });
  const runtime = {
    URL, Request, Headers,
    location: new URL((mounted ? fixtureOrigin + prefix : origin) + '/' + query),
    history: { replaceState() {} },
    document: {
      cookie,
      body: element(),
      createElement: element,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
    },
    fetch(input, options = {}) {
      requests.push({ input, options });
      if (new URL(input instanceof Request ? input.url : input, runtime.location).pathname ===
          (mounted ? prefix : '') + '/auth/me' && account) return account;
      return Promise.resolve({ ok: true, json: async () => ({ brands: [] }) });
    },
  };
  runtime.window = runtime;
  runInNewContext(pathScript, runtime);
  if (account) {
    runInNewContext(authScript, runtime);
  } else {
    runtime.workbenchCoreMode = Promise.resolve(coreMode);
  }
  runInNewContext(brandScript, runtime);
  return {
    requests,
    route: runtime.p2Path,
    async send(input, options) {
      await runtime.fetch(input, options);
      return requests.at(-1);
    },
  };
}

test('Core member POST copies the scoped cookie and preserves caller options', async () => {
  const client = workbench({ cookie: `local_csrf=standalone; ${csrfCookie}=fixture-core-1` });
  const request = await client.send(searchPath + '?probe=a%2Fb', {
    method: 'post', headers: { 'Content-Type': 'application/json', 'X-Workbench-Token': 'fixture-workbench' },
    body: '{"query":"fixture"}',
  });
  assert.equal(request.input, origin + searchPath + '?probe=a%2Fb');
  assert.equal(request.options.headers.get(csrfHeader), 'fixture-core-1');
  assert.equal(request.options.headers.get('X-Brand-Code'), 'FIXTURE');
  assert.equal(request.options.headers.get('X-Workbench-Token'), 'fixture-workbench');
  assert.equal(request.options.body, '{"query":"fixture"}');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.credentials, 'same-origin');
});

test('Core POST with a Request keeps its body and method', async () => {
  const client = workbench({ cookie: `${csrfCookie}=core-request` });
  const input = new Request(origin + searchPath, {
    method: 'POST', body: 'fixture', headers: { 'X-Input-Probe': 'original' },
  });
  const request = await client.send(input);
  assert.equal(request.input, input);
  assert.equal(request.options.headers.get(csrfHeader), 'core-request');
  assert.equal(request.options.headers.get('X-Input-Probe'), 'original');
  assert.equal(await request.input.text(), 'fixture');
});

test('cross-origin URLs never acquire the Core CSRF or brand header', async () => {
  const client = workbench({ cookie: `${csrfCookie}=fixture-core-2` });
  const paths = [
    'https://external.example.invalid' + searchPath,
    '//external.example.invalid' + searchPath,
    'https://portal.example.invalid@external.example.invalid' + searchPath,
  ];
  for (const path of paths) {
    const request = await client.send(path, { method: 'POST' });
    assert.equal(request.input, path);
    assert.equal(new Headers(request.options.headers).get(csrfHeader), null);
    assert.equal(new Headers(request.options.headers).get('X-Brand-Code'), null);
  }
  const credentialsInURL = await client.send('https://embedded@portal.example.invalid' + searchPath, { method: 'POST' });
  assert.equal(credentialsInURL.options.headers.get(csrfHeader), null);
});

test('missing, invalid or encoded-control cookies leave the Core header absent', async () => {
  for (const cookie of ['other=value', `${csrfCookie}=%x`, `${csrfCookie}=forged%0Aheader`]) {
    const request = await workbench({ cookie }).send(searchPath, {
      method: 'POST', headers: { [csrfHeader]: 'stale-value' },
    });
    assert.equal(request.options.headers.get(csrfHeader), null);
    assert.equal(request.options.redirect, 'error');
  }
});

test('safe methods and unsupported Core paths do not receive the cookie', async () => {
  const client = workbench({ cookie: `${csrfCookie}=fixture-core-3` });
  for (const [path, method] of [[searchPath, 'GET'], [searchPath, 'HEAD'], [searchPath, 'OPTIONS'],
    ['/api/upload/start', 'POST'], ['/api/vector/%2fsearch', 'POST'], ['/api/not-a-member', 'PUT']]) {
    const req = await client.send(path, { method });
    assert.equal(req.options.headers.get(csrfHeader), null);
    assert.equal(req.options.headers.get('X-Brand-Code'), 'FIXTURE');
  }
});

test('standalone ignores the Core cookie and preserves the existing fetch configuration', async () => {
  const client = workbench({ cookie: `${csrfCookie}=unrelated-core-cookie`, coreMode: false });
  const req = await client.send(searchPath, { method: 'POST', redirect: 'follow', body: 'fixture' });
  assert.equal(req.input, searchPath);
  assert.equal(req.options.headers.get(csrfHeader), null);
  assert.equal(req.options.headers.get('X-Brand-Code'), 'FIXTURE');
  assert.equal(req.options.redirect, 'follow');
  assert.equal(req.options.body, 'fixture');
});

test('an early member POST waits for the existing identity response', async () => {
  let ready;
  const account = new Promise(resolve => { ready = resolve; });
  const client = workbench({ cookie: `${csrfCookie}=fixture-core-4`, account });
  const pending = client.send(searchPath, { method: 'POST' });
  assert.equal(client.requests.length, 2);
  ready({ ok: true, json: async () => ({ enabled: true, auth_mode: 'core', role: 'member' }) });
  const request = await pending;
  assert.equal(request.options.headers.get(csrfHeader), 'fixture-core-4');
});

test('mounted app rebases identity, brand and authorized member POST to one origin', async () => {
  const account = { ok: true, json: async () => ({ enabled: true, auth_mode: 'core', role: 'member' }) };
  const client = workbench({ account, cookie: `${csrfCookie}=fixture-mounted`, mounted: true });
  assert.equal(client.requests[0].input, fixtureOrigin + prefix + '/auth/me?brand=FIXTURE');
  assert.equal(client.requests[1].input, fixtureOrigin + prefix + '/api/brands');
  assert.equal(client.requests[1].options.headers.get(csrfHeader), null);
  const req = await client.send(new Request(fixtureOrigin + searchPath, {
    method: 'POST', body: '{"query":"fixture"}', headers: { 'Content-Type': 'application/json' },
  }));
  assert.equal(req.input.url, fixtureOrigin + prefix + searchPath);
  assert.equal(req.input.method, 'POST');
  assert.equal(await req.input.text(), '{"query":"fixture"}');
  assert.equal(req.options.headers.get(csrfHeader), 'fixture-mounted');
  assert.equal(req.options.headers.get('X-Brand-Code'), 'FIXTURE');
  assert.equal(req.options.redirect, 'error');
  assert.equal(req.options.credentials, 'same-origin');
});

test('mounted paths preserve direct Core and cross-origin requests and never widen the CSRF allowlist', async () => {
  const client = workbench({ cookie: `${csrfCookie}=fixture-mounted`, mounted: true });
  for (const path of ['/api/core/v1/me', 'https://other.invalid' + searchPath, '//other.invalid' + searchPath,
    'https://user@localhost:18443' + searchPath, prefix + searchPath]) {
    const req = await client.send(path, { method: 'POST' });
    assert.equal(req.input, path);
    assert.equal(new Headers(req.options.headers).get(csrfHeader), null);
  }
  const rejected = await client.send('/api/admin/create', { method: 'POST' });
  assert.equal(rejected.input, fixtureOrigin + prefix + '/api/admin/create');
  assert.equal(rejected.options.headers.get(csrfHeader), null);
  const missing = await workbench({ mounted: true }).send(searchPath, { method: 'POST' });
  assert.equal(missing.input, fixtureOrigin + prefix + searchPath);
  assert.equal(missing.options.headers.get(csrfHeader), null);
  assert.equal(missing.options.redirect, 'error');
});

test('mounted DOM paths preserve known query strings, fragments and the Portal Core location', () => {
  const client = workbench({ mounted: true });
  const path = '/api/vector/image?filename=fixture%20item.png#preview';
  assert.equal(client.route(path), prefix + path);
  assert.equal(client.route(prefix + path), prefix + path);
  assert.equal(client.route('/api/core/v1/me'), '/api/core/v1/me');
  assert.equal(client.route('//other.invalid/file.png'), '//other.invalid/file.png');
  assert.equal(workbench().route(path), path);
});

test('A missing, repeated or invalid project stops before the first data request', () => {
  for (const query of ['', '?brand=', '?brand=A1&brand=B2', '?brand=../OTHER']) {
    assert.throws(() => workbench({ query }), /品牌/);
  }
});
