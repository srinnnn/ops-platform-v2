// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, coreAll, coreList, coreRequest } from './core';
import { apiFetch, corePath } from './http.js';

const reply = (value: unknown, status = 200) => ({ ok: status < 400, status, json: async () => value, headers: new Headers() });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Core HTTP contract', () => {
  it('fixes requests to Core same-origin paths and rejects external/traversal destinations', () => {
    expect(corePath('/me')).toBe('/api/core/v1/me');
    expect(corePath('/api/core/v1/brands?limit=100')).toBe('/api/core/v1/brands?limit=100');
    for (const path of ['https://evil.test/me', '//evil.test/me', '/../../outside', '/%2e%2e/%2e%2e/outside', '/foo\\bar']) expect(() => corePath(path)).toThrow();
  });
  it('passes only session cookies and the Core CSRF cookie, with no automatic replay', async () => {
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('portal_csrf=obsolete; __Host-ops-core-csrf=synthetic-csrf');
    const fetcher = vi.fn().mockResolvedValue(reply({ revision: 2 })); vi.stubGlobal('fetch', fetcher);
    await coreRequest('/brands/b1', { method: 'PATCH', body: { expected_revision: 1 }, idempotencyKey: 'operation-1' });
    const [path, options] = fetcher.mock.calls[0];
    expect(path).toBe('/api/core/v1/brands/b1');
    expect(options.credentials).toBe('same-origin'); expect(options.redirect).toBe('error');
    expect(options.headers.get('X-CSRF-Token')).toBe('synthetic-csrf');
    expect(options.headers.get('Idempotency-Key')).toBe('operation-1');
    expect(options.body).toBe('{"expected_revision":1}');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('sends the audit management metrics header only when requested', async () => {
    const fetcher = vi.fn().mockResolvedValue(reply({})); vi.stubGlobal('fetch', fetcher);
    await coreRequest('/statistics/audit-summary', { auditManagementMetrics: true });
    await coreRequest('/statistics/audit-summary');
    expect(fetcher.mock.calls[0][1].headers.get('X-Ops-Audit-Metrics')).toBe('management');
    expect(fetcher.mock.calls[1][1].headers.has('X-Ops-Audit-Metrics')).toBe(false);
  });
  it('requests employee metrics only for opted-in reads',async()=>{
    const fetcher=vi.fn().mockResolvedValue(reply({items:[],next_cursor:null}));vi.stubGlobal('fetch',fetcher);
    await coreList('/employees',undefined,{employeeAuthorizationMetrics:true});
    await coreList('/employees');
    await coreRequest('/admin/employee-activity',{businessActivityMetrics:true});
    expect(fetcher.mock.calls[0][1].headers.get('X-Ops-Employee-Metrics')).toBe('authorization');
    expect(fetcher.mock.calls[1][1].headers.has('X-Ops-Employee-Metrics')).toBe(false);
    expect(fetcher.mock.calls[2][1].headers.get('X-Ops-Activity-Metrics')).toBe('business');
  });
  it('emits session invalidation on 401 and retains request and outcome metadata', async () => {
    const expired = vi.fn(); window.addEventListener('portal-auth-expired', expired);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ error: { code: 'UNAUTHENTICATED', request_id: 'request-1', outcome: 'NOT_APPLIED' } }, 401)));
    await expect(coreRequest('/me')).rejects.toMatchObject({ status: 401, code: 'UNAUTHENTICATED', requestId: 'request-1', outcome: 'NOT_APPLIED' });
    expect(expired).toHaveBeenCalledTimes(1); window.removeEventListener('portal-auth-expired', expired);
  });
  it('does not replay unknown writes, and does not echo arbitrary server messages', async () => {
    const fetcher = vi.fn().mockResolvedValue(reply({ error: { code: 'OUTCOME_UNKNOWN', message: 'secret-should-not-render', outcome: 'UNKNOWN' } }, 503)); vi.stubGlobal('fetch', fetcher);
    try { await coreRequest('/brands', { method: 'POST', body: { name: 'Synthetic' } }); throw new Error('expected rejection'); }
    catch (error) { expect(error).toBeInstanceOf(ApiError); expect((error as Error).message).not.toContain('secret-should-not-render'); expect(error).toMatchObject({ outcome: 'UNKNOWN', retryable: false }); }
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(coreRequest('/warehouse/write-requests/batch-1')).rejects.toMatchObject({ outcome: 'UNKNOWN' });
  });
  it.each([
    [true, true], [false, false], [undefined, false], ['true', false], [1, false], [null, false], [{}, false],
  ])('preserves only a boolean retryable value (%j)', async (retryable, expected) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ error: {
      code: 'DEPENDENCY_UNAVAILABLE', request_id: 'synthetic-request-2', outcome: 'NOT_APPLIED', retryable,
    } }, 503)));
    await expect(coreRequest('/brands')).rejects.toMatchObject({
      status: 503, code: 'DEPENDENCY_UNAVAILABLE', requestId: 'synthetic-request-2', outcome: 'NOT_APPLIED', retryable: expected,
      message: '依赖服务暂不可用，请稍后检查。',
    });
  });
  it.each(['UNKNOWN', 'NOT_APPLIED'] as const)('does not replay a retryable %s write', async outcome => {
    const fetcher = vi.fn().mockResolvedValue(reply({ error: {
      code: 'DEPENDENCY_UNAVAILABLE', request_id: 'synthetic-write-1', outcome, retryable: true, message: 'internal-secret',
    } }, 503)); vi.stubGlobal('fetch', fetcher);
    const failure = await coreRequest('/brands/b1', { method: 'PATCH', body: { expected_revision: 1 }, idempotencyKey: 'synthetic-write-1' }).catch(error => error);
    expect(failure).toBeInstanceOf(ApiError);
    if (!(failure instanceof ApiError)) throw new Error('Expected Core ApiError');
    expect(failure).toMatchObject({ status: 503, outcome, retryable: true });
    expect(failure.message).not.toContain('internal-secret');
    if (outcome === 'UNKNOWN') expect(failure.message).toContain('勿重复提交');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('retains the HTTP 409 conflict and its Chinese recovery message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ error: {
      code: 'REVISION_CONFLICT', request_id: 'synthetic-conflict-1', retryable: false, outcome: 'NOT_APPLIED', message: 'internal-revision-detail',
    } }, 409)));
    await expect(coreRequest('/brands/b1', { method: 'PATCH', body: { expected_revision: 1 } })).rejects.toMatchObject({
      status: 409, code: 'REVISION_CONFLICT', requestId: 'synthetic-conflict-1', retryable: false, outcome: 'NOT_APPLIED',
      message: '记录已被修改，请重新读取并核对后再提交。',
    });
  });
  it.each([null, {}, { error: null }, { error: 'invalid' }, { error: { code: '<private>', request_id: '<private>', retryable: 'false', outcome: 'APPLIED' } }])(
    'uses conservative defaults for malformed error bodies (%j)', async payload => {
      const fetcher = vi.fn().mockResolvedValue(reply(payload, 503)); vi.stubGlobal('fetch', fetcher);
      await expect(coreRequest('/brands', { method: 'POST' })).rejects.toMatchObject({
        status: 503, code: 'HTTP_503', requestId: '', outcome: 'UNKNOWN', retryable: false,
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['synthetic-request-3', '<private>'])('sanitizes the request ID on an unreadable response (%s)', async requestId => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ...reply(null, 503),
      headers: new Headers({ 'X-Request-ID': requestId }), json: async () => { throw new SyntaxError('internal-json-detail'); },
    }));
    await expect(coreRequest('/brands', { method: 'POST' })).rejects.toMatchObject({
      status: 503, code: 'INVALID_RESPONSE', requestId: requestId.startsWith('synthetic') ? requestId : '', outcome: 'UNKNOWN', retryable: false,
    });
  });
  it('treats a disconnected write conservatively, while respecting aborts', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('disconnected')));
    await expect(coreRequest('/brands')).rejects.toMatchObject({ outcome: 'NOT_APPLIED', status: 0, code: 'NETWORK_UNAVAILABLE', retryable: false });
    await expect(coreRequest('/brands', { method: 'POST' })).rejects.toMatchObject({ outcome: 'UNKNOWN', status: 0, code: 'NETWORK_UNAVAILABLE', retryable: false });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError')));
    await expect(coreRequest('/brands', { signal: new AbortController().signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(coreRequest('/brands', { method: 'POST', signal: new AbortController().signal })).rejects.toMatchObject({ outcome: 'UNKNOWN', retryable: false });
  });
  it('traverses catalog pages without losing query scope and rejects cycles/malformed pages', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ items: [1], next_cursor: 'cursor-1' })).mockResolvedValueOnce(reply({ items: [2], next_cursor: null })); vi.stubGlobal('fetch', fetcher);
    expect(await coreAll('/applications?brand_id=b1')).toEqual([1, 2]);
    expect(fetcher.mock.calls[1][0]).toBe('/api/core/v1/applications?brand_id=b1&cursor=cursor-1');
    fetcher.mockResolvedValue(reply({ items: [], next_cursor: 'same' }));
    await expect(coreAll('/brands')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    fetcher.mockResolvedValue(reply({ items: [] }));
    await expect(coreList('/brands')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
  it('never accepts redirecting responses through the compatibility fetch', async () => {
    const fetcher = vi.fn().mockResolvedValue(reply({})); vi.stubGlobal('fetch', fetcher);
    await apiFetch('/me', { redirect: 'follow', credentials: 'include' });
    expect(fetcher.mock.calls[0][1].redirect).toBe('error'); expect(fetcher.mock.calls[0][1].credentials).toBe('same-origin');
  });
});

it.each(['POST', 'PATCH', 'PUT'])('treats HTTP 202 on %s as UNKNOWN even with a success-shaped body', async method => {
  const response = reply({ employee_id: 'employee1', revision: 2 }, 202);
  response.headers.set('X-Request-ID', 'synthetic-accepted');
  const fetcher = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetcher);
  await expect(coreRequest('/employees', { method, body: { name: 'Synthetic' }, idempotencyKey: 'accepted' }))
    .rejects.toMatchObject({ status: 202, code: 'HTTP_202', outcome: 'UNKNOWN', retryable: false, requestId: 'synthetic-accepted' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
