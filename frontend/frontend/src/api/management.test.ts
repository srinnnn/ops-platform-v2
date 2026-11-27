import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBrandMembership, readModuleMemberships, readOpenings } from './management';

const signal = new AbortController().signal;
const absent = {
  employee_id: 'employee-a', brand_id: 'brand-a', configured: false, active: null,
  brand_epoch: null, current_brand_access_epoch: 5, effective: false, revision: null,
};
const opening = {
  brand_id: 'brand-a', application_id: 'daily', module_id: 'P1', application_active: false,
  configured: false, enabled: null, revision: null, brand_access_epoch: 5,
};

function stubResponse(body: unknown, status = 200) {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

afterEach(() => vi.unstubAllGlobals());

describe('Core management reads', () => {
  it('reads the opening projection and forwards the opaque cursor once', async () => {
    const fetcher = stubResponse({ items: [opening], next_cursor: null });
    expect(await readOpenings('brand-a', 'opaque+/=', signal)).toEqual({ items: [opening], next_cursor: null });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/core/v1/brands/brand-a/application-openings?cursor=opaque%2B%2F%3D', expect.objectContaining({ method: 'GET', signal, credentials: 'same-origin' }));
  });

  it('consumes the single B1 object with its null relationship fields', async () => {
    const fetcher = stubResponse(absent);
    expect(await readBrandMembership('employee-a', 'brand-a', signal)).toEqual(absent);
    expect(fetcher.mock.calls[0][0]).toBe('/api/core/v1/employees/employee-a/brand-memberships?brand_id=brand-a');
  });

  it('consumes a scoped B2 page with historical active distinct from effective', async () => {
    const historical = { ...absent, module_id: 'P2', configured: true, active: true, brand_epoch: 4, revision: 7 };
    const fetcher = stubResponse({ items: [historical], next_cursor: 'page-2' });
    expect((await readModuleMemberships('employee-a', 'brand-a', null, signal)).items).toEqual([historical]);
    expect(fetcher.mock.calls[0][0]).toBe('/api/core/v1/employees/employee-a/brands/brand-a/module-memberships');
  });

  it.each([{ ...opening, brand_id: 'brand-b' }, { ...opening, revision: 0 }])('rejects invalid opening records', async row => {
    stubResponse({ items: [row], next_cursor: null });
    await expect(readOpenings('brand-a', null, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it.each([[absent], { ...absent, employee_id: 'employee-b' }])('rejects an incorrect B1 shape or target', async row => {
    stubResponse(row);
    await expect(readBrandMembership('employee-a', 'brand-a', signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects a module record from another brand', async () => {
    stubResponse({ items: [{ ...absent, brand_id: 'brand-b', module_id: 'P1' }], next_cursor: null });
    await expect(readModuleMemberships('employee-a', 'brand-a', null, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('keeps the Core error envelope and suppresses the server message', async () => {
    const fetcher = stubResponse({ error: { code: 'DEPENDENCY_UNAVAILABLE', request_id: 'synthetic-id', retryable: true, outcome: 'UNKNOWN', message: 'internal details' } }, 503);
    const error = await readOpenings('brand-a', 'old', signal).catch(failure => failure);
    expect(error).toMatchObject({ status: 503, requestId: 'synthetic-id', retryable: true, outcome: 'UNKNOWN' });
    expect(error.message).not.toContain('internal details');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
