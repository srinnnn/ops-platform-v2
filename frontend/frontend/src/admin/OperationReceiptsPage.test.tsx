import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import { confirmOperation, operationReceiptUploadsEnabled, operationUploadFilename } from '../api/operations';

const operationID = '550e8400-e29b-41d4-a716-446655440001';
const actor = { employee_id: 'employee', name: '合成员工', status: 'ACTIVE', is_superadmin: false, revision: 2 };
const at = '2026-11-12T08:00:00Z';
const committed = {
    operation_id: operationID, operation_type: 'employee.superadmin.update', state: 'COMMITTED',
    acknowledgement_state: 'UNACKNOWLEDGED', acknowledgement_mode: null, acknowledgement_reason: null,
    acknowledged_at: null, acknowledged_by: null, available_acknowledgement_mode: 'OBJECT_VERIFIED',
    created_at: at, updated_at: at, result_ref: { type: 'employee', id: 'employee', revision: 2 },
};
const acknowledged = {
    ...committed, acknowledgement_state: 'ACKNOWLEDGED', acknowledgement_mode: 'OBJECT_VERIFIED',
    acknowledged_at: at, acknowledged_by: actor.employee_id, acknowledgement_reason: 'OBJECT_READBACK_VERIFIED',
    available_acknowledgement_mode: null,
};
const detail = '/api/core/v1/operations/' + operationID;
const ack = detail + '/acknowledgement';
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const page = (items: unknown[]) => ({ items, next_cursor: null });

beforeEach(() => { vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS', 'true'); });
afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    window.history.replaceState({}, '', '/');
});

it('allows an active former admin to recover on a clean page and confirms only after current self readback', async () => {
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
        if (url.endsWith('/me')) return response(actor);
        if (url === detail) return response(committed);
        if (url === ack && options?.method === 'PUT') return response(acknowledged);
        if (url.endsWith('/operations?view=recent')) return response(page([acknowledged]));
        if (url.endsWith('/operations')) {
            const confirmed = fetch.mock.calls.some(([path]) => path === ack);
            return response(page(confirmed ? [] : [committed]));
        }
        return response({ error: { code: 'RESOURCE_NOT_FOUND' } }, 404);
    });
    vi.stubGlobal('fetch', fetch);
    window.history.replaceState({}, '', '/operations');
    render(<App/>);
    expect(await screen.findByRole('heading', { name: '我的操作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '系统管理' })).toBeNull();
    expect(screen.getByRole('link', {name:'我的操作', hidden:true}).getAttribute('href')).toBe('/operations');
    expect(fetch.mock.calls.some(([path]) => path === ack)).toBe(false);
    fireEvent.click(await screen.findByRole('button', { name: '核验并确认' }));
    await screen.findByText('对象已核验');
    const detailIndex = fetch.mock.calls.findIndex(([path]) => path === detail);
    const putIndex = fetch.mock.calls.findIndex(([path]) => path === ack);
    expect(fetch.mock.calls.slice(detailIndex + 1, putIndex).some(([path]) => path.endsWith('/me'))).toBe(true);
    expect(fetch.mock.calls[putIndex][1]?.body).toBe(JSON.stringify({ mode: 'OBJECT_VERIFIED' }));
    fireEvent.click(screen.getByRole('button', { name: '近期记录' }));
    await screen.findByText(/确认时间/);
});

it('fails closed on a stale version and never converts the check to outcome acknowledgement', async () => {
    const fetch = vi.fn(async (url: string) => response(url === detail ? committed : { ...actor, revision: 1 }));
    vi.stubGlobal('fetch', fetch);
    await expect(confirmOperation(actor.employee_id, operationID, 'OBJECT_VERIFIED', new AbortController().signal)).rejects.toThrow(/不匹配/);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([detail, '/api/core/v1/me']);
    await expect(confirmOperation(actor.employee_id, operationID, 'OUTCOME_ACKNOWLEDGED', new AbortController().signal)).rejects.toThrow(/状态已变化/);
    expect(fetch.mock.calls.some(([path]) => path === ack)).toBe(false);
});

it('recovers a lost confirmation response by reading the receipt without repeating the PUT', async () => {
    let put = 0;
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
        if (url.endsWith('/me')) return response(actor);
        if (url === detail) return response(put ? acknowledged : committed);
        if (url === ack && options?.method === 'PUT') {
            put++;
            throw new TypeError('synthetic lost response');
        }
        return response(page(put ? [] : [committed]));
    });
    vi.stubGlobal('fetch', fetch);
    window.history.replaceState({}, '', '/operations');
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '核验并确认' }));
    await screen.findByText('对象已核验');
    expect(put).toBe(1);
    expect(fetch.mock.calls.filter(([path]) => path === detail)).toHaveLength(2);
});

it('checks upload receipt flag separately and percent encodes the filename once', () => {
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPT_UPLOADS', 'false');
    expect(operationReceiptUploadsEnabled()).toBe(false);
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPT_UPLOADS', 'true');
    expect(operationReceiptUploadsEnabled()).toBe(true);
    expect(operationUploadFilename('合成%2F+😀.txt')).toBe('合成%252F+😀.txt');
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS', 'false');
    expect(operationReceiptUploadsEnabled()).toBe(false);
});

it('uses the distinct outcome action without reading protected business data', async () => {
    const { result_ref: _hidden, ...generic } = committed;
    const unconfirmed = { ...generic, available_acknowledgement_mode: 'OUTCOME_ACKNOWLEDGED' };
    const done = {
        ...unconfirmed, acknowledgement_state: 'ACKNOWLEDGED', acknowledgement_mode: 'OUTCOME_ACKNOWLEDGED',
        acknowledgement_reason: 'RESOURCE_ACCESS_REVOKED', acknowledged_at: at, acknowledged_by: actor.employee_id,
        available_acknowledgement_mode: null,
    };
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
        if (url === ack && options?.method === 'PUT') return response(done);
        return response(unconfirmed);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(confirmOperation(actor.employee_id, operationID, 'OUTCOME_ACKNOWLEDGED', new AbortController().signal)).resolves.toMatchObject(done);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([detail, ack]);
});


it('sends the independent UUID pair and keeps an unobserved write locked without browser storage', async () => {
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
        if (url.endsWith('/me')) return response({ ...actor, is_superadmin: true });
        if (url === '/api/core/v1/employees' && options?.method === 'POST') throw new TypeError('synthetic disconnect');
        if (url.startsWith('/api/core/v1/operations/')) return response({ error: { code: 'RESOURCE_NOT_FOUND', outcome: 'NOT_APPLIED' } }, 404);
        return response(page([]));
    });
    vi.stubGlobal('fetch', fetch);
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    window.history.replaceState({}, '', '/admin/employees');
    render(<App/>);
    const add = await screen.findByRole('button', { name: '新增员工' });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    const name = await screen.findByLabelText('名称');
    fireEvent.change(name, { target: { value: '合成回执员工' } });
    const save = screen.getByRole('button', { name: '保存员工' });
    fireEvent.submit(save.closest('form')!);
    await screen.findByText(/当前还未找到回执/);
    const writes = () => fetch.mock.calls.filter(([url, opts]) => url === '/api/core/v1/employees' && opts?.method === 'POST');
    expect(writes()).toHaveLength(1);
    const headers = new Headers(writes()[0][1]?.headers);
    expect(headers.get('Operation-Id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.get('Operation-Id')).not.toBe(headers.get('Idempotency-Key'));
    expect((save as HTMLButtonElement).disabled || save.closest('fieldset')?.disabled).toBe(true);
    fireEvent.submit(save.closest('form')!);
    expect(writes()).toHaveLength(1);
    expect(storage).not.toHaveBeenCalled();
});

it('rejects file scope and exact immutable version mismatches before acknowledgement', async () => {
    const fileReceipt = {
        ...committed, operation_type: 'file.upload',
        result_ref: { type: 'file', id: 'file1', brand_id: 'brand1', module_id: 'P1', application_id: 'app1', version: 3 },
    };
    const metadata = { file_id: 'file1', brand_id: 'brand1', module_id: 'P1', application_id: 'app1', version: 3 };
    const metadataPath = '/api/core/v1/files/file1/metadata?brand_id=brand1';
    for (const changed of [{ ...metadata, version: 4 }, { ...metadata, application_id: 'app2' }, { ...metadata, brand_id: 'brand2' }]) {
        const fetch = vi.fn(async (url: string) => response(url === detail ? fileReceipt : changed));
        vi.stubGlobal('fetch', fetch);
        await expect(confirmOperation(actor.employee_id, operationID, 'OBJECT_VERIFIED', new AbortController().signal)).rejects.toThrow(/不匹配/);
        expect(fetch.mock.calls.map(([path]) => path)).toEqual([detail, metadataPath]);
    }
});


const legacyStorageKey = 'ops-portal:admin-operation:v1:employee';

function renderLegacyAdmin() {
    window.history.replaceState({}, '', '/admin/employees');
    return render(<App/>);
}

function legacyAdminFetch(employees: () => unknown[] = () => []) {
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
        if (url.endsWith('/me')) return response({ ...actor, is_superadmin: true });
        if (url === '/api/core/v1/employees' && (options?.method ?? 'GET') === 'GET') return response(page(employees()));
        return response(page([]));
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
}

it('preserves an unverified legacy record across receipt-mode reloads and blocks writes when Core returns no receipts', async () => {
    const record = JSON.stringify({ key: operationID, type: 'employees', phase: 'unverified' });
    sessionStorage.setItem(legacyStorageKey, record);
    const fetch = legacyAdminFetch();
    const app = renderLegacyAdmin();
    const add = await screen.findByRole('button', { name: '新增员工' });
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/operations'))).toBe(true));
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('link', { name: '查看审计记录' }).getAttribute('href')).toBe('/admin/cockpit/security');
    expect(screen.queryByRole('button', { name: '重新读取已保存结果' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存员工' })).toBeNull();
    app.unmount();
    renderLegacyAdmin();
    expect((await screen.findByRole('button', { name: '新增员工' }) as HTMLButtonElement).disabled).toBe(true);
    expect(sessionStorage.getItem(legacyStorageKey)).toBe(record);
    expect(fetch.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
});

it('clears an applied legacy record only after a matching object readback in receipt mode', async () => {
    const record = JSON.stringify({ key: operationID, type: 'employees', phase: 'applied', target: { id: 'saved', version: 3 } });
    sessionStorage.setItem(legacyStorageKey, record);
    let revision = 2;
    const fetch = legacyAdminFetch(() => [{ ...actor, employee_id: 'saved', revision }]);
    renderLegacyAdmin();
    const add = await screen.findByRole('button', { name: '新增员工' });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(sessionStorage.getItem(legacyStorageKey)).toBe(record);
    const readback = screen.getByRole('button', { name: '重新读取已保存结果' });
    fireEvent.click(readback);
    await screen.findByText(/已锁定再次提交/);
    expect(sessionStorage.getItem(legacyStorageKey)).toBe(record);
    expect((add as HTMLButtonElement).disabled).toBe(true);
    revision = 3;
    fireEvent.click(screen.getByRole('button', { name: '重新读取已保存结果' }));
    await screen.findByText(/结果已更新/);
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    expect(sessionStorage.getItem(legacyStorageKey)).toBeNull();
    expect(fetch.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
});

it('fails closed in receipt mode if the legacy record cannot be read safely', async () => {
    sessionStorage.setItem(legacyStorageKey, '{invalid');
    const fetch = legacyAdminFetch();
    renderLegacyAdmin();
    await screen.findByText(/无法安全读取或更新/);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/operations'))).toBe(true));
    const add = await screen.findByRole('button', { name: '新增员工' });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: '保存员工' })).toBeNull();
    expect(sessionStorage.getItem(legacyStorageKey)).toBe('{invalid');
    expect(fetch.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
});

it('checks the legacy store again before a protected write if it was empty at mount', async () => {
    const fetch = legacyAdminFetch();
    renderLegacyAdmin();
    const add = await screen.findByRole('button', { name: '新增员工' });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: '可能重复的合成员工' } });
    const record = JSON.stringify({ key: operationID, type: 'employees', phase: 'unverified' });
    sessionStorage.setItem(legacyStorageKey, record);
    fireEvent.submit(screen.getByRole('button', { name: '保存员工' }).closest('form')!);
    await screen.findByRole('link', { name: '查看审计记录' });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(sessionStorage.getItem(legacyStorageKey)).toBe(record);
    expect(fetch.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
});
