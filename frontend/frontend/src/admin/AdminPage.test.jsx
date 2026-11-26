import { webcrypto } from 'node:crypto';
// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as renderComponent, screen, waitFor, within } from '@testing-library/react';
const mocks = vi.hoisted(() => ({ request: vi.fn(), list: vi.fn(), uac: vi.fn(), user: { is_superadmin: true, employee_id: 'synthetic-admin' } }));
vi.mock('../api/core', async importOriginal => ({ ...await importOriginal(), coreRequest: mocks.request, coreList: mocks.list, coreAll: async (path, signal) => (await mocks.list(path, signal)).items }));
vi.mock('../api/employeeUac', async importOriginal => ({
    ...await importOriginal(),
    readUacRegistration: mocks.uac,
    verifyUacRegistration: async employeeId => {
        const status = await mocks.uac(employeeId);
        if (status === 'UNREGISTERED') throw new Error('synthetic unverified registration');
        return status;
    },
}));
vi.mock('../auth/AuthProvider.jsx', () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock('../ui/StatefulButton.jsx', () => ({ default: ({ children, busy, disabled, ...props }) => <button {...props} disabled={busy || disabled}>{children}</button> }));
import { OperationGuard } from './OperationGuard';
const render = ui => renderComponent(ui, { wrapper: OperationGuard });
import AdminPage, { isUnknown } from './AdminPage';
const employee = { employee_id: 'employee-one', name: '合成员工', status: 'ACTIVE', is_superadmin: false, revision: 7 };
const membershipBase = { employee_id: 'employee-one', brand_id: 'brand-one', current_brand_access_epoch: 3 };
const membershipView = (revision, moduleId) => ({
    ...membershipBase, ...(moduleId ? { module_id: moduleId } : {}), configured: revision !== null,
    active: revision === null ? null : true, brand_epoch: revision === null ? null : 3,
    revision, effective: revision !== null,
});
const totals = { audit_event_count: 12, audited_employee_count: null, failed_audit_event_count: 2 };
const summary = {
    date: '2026-11-13', timezone: 'Asia/Shanghai', as_of: '2026-11-13T06:15:30Z',
    window_start: '2026-11-12T16:00:00Z', window_end: '2026-11-13T16:00:00Z',
    coverage: { source: 'CORE_STORED_AUDIT', employee_scope: 'UNVERIFIED', complete: false },
    totals,
    hourly: Array.from({ length: 24 }, (_, hour) => ({
        start_at: new Date(Date.parse('2026-11-12T16:00:00Z') + hour * 3600000).toISOString(),
        is_partial: hour === 14, audit_event_count: hour > 14 ? null : hour === 0 ? 12 : 0,
        audited_employee_count: null, failed_audit_event_count: hour > 14 ? null : hour === 0 ? 2 : 0,
    })),
};
const auditQuery = path => new URL(path, 'http://localhost').searchParams;
const pageOf = (receipt, cursor = null) => ({ items: [{ receipt_id: receipt }], next_cursor: cursor });
beforeEach(() => { mocks.user = { is_superadmin: true, employee_id: 'synthetic-admin' }; mocks.request.mockReset(); mocks.uac.mockReset().mockResolvedValue('UNREGISTERED'); mocks.list.mockReset(); mocks.list.mockResolvedValue({ items: [employee], next_cursor: null }); });
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });
describe('UAC 登录名登记', () => {
    it('登记已有员工，只写入登录名并按原员工 ID 读回状态', async () => {
        mocks.request.mockImplementation(async () => {
            mocks.uac.mockResolvedValue('PENDING');
            return employee;
        });
        render(<AdminPage section="employees"/>);
        fireEvent.click(await screen.findByRole('button', { name: '编辑 合成员工' }));
        expect(screen.getByLabelText('系统 ID').readOnly).toBe(true);
        const login = await screen.findByLabelText('UAC 登录名');
        fireEvent.change(login, { target: { value: 'fixture.pinyin' } });
        fireEvent.change(screen.getByLabelText('变更原因'), { target: { value: '首次开通' } });
        fireEvent.click(screen.getByRole('button', { name: '保存登录名' }));
        await screen.findByText('请由员工本人从 Portal 发起公司登录。');
        expect(mocks.request.mock.calls).toHaveLength(1);
        expect(mocks.request).toHaveBeenCalledWith('/employees/employee-one', expect.objectContaining({
            method: 'PATCH', body: { uac_login: 'fixture.pinyin', expected_revision: 7, reason: '首次开通' },
            idempotencyKey: expect.any(String),
        }));
        expect(screen.getByText('待首次登录')).toBeTruthy();
        expect(screen.queryByRole('button', { name: '保存登录名' })).toBeNull();
        mocks.uac.mockResolvedValue('BOUND');
        fireEvent.click(screen.getByRole('button', { name: '重新读取列表' }));
        expect(await screen.findByText('已绑定')).toBeTruthy();
        expect(screen.queryByLabelText('UAC 登录名')).toBeNull();
    });

    it('新增员工一次提交，冲突保留输入，且大写不发请求', async () => {
        mocks.request.mockRejectedValueOnce(Object.assign(new Error('冲突'), {
            status: 409, code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED',
        }));
        render(<AdminPage section="employees"/>);
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: '合成新员工' } });
        const login = screen.getByLabelText('UAC 登录名');
        const submit = screen.getByRole('button', { name: '保存员工管理' });
        fireEvent.change(login, { target: { value: 'Fixture.Pinyin' } });
        fireEvent.click(submit);
        expect(await screen.findByText(/请填写员工实际的小写/)).toBeTruthy();
        expect(mocks.request).not.toHaveBeenCalled();
        fireEvent.change(login, { target: { value: 'fixture.pinyin' } });
        fireEvent.click(submit);
        expect(await screen.findByText(/登录名可能已被占用/)).toBeTruthy();
        expect(login.value).toBe('fixture.pinyin');
        expect(screen.getByLabelText('名称').value).toBe('合成新员工');
        expect(mocks.request).toHaveBeenCalledExactlyOnceWith('/employees', expect.objectContaining({
            method: 'POST', body: { name: '合成新员工', uac_login: 'fixture.pinyin' },
        }));
    });

    it('员工写入返回成功但登记没有读到时，只允许重新读取', async () => {
        mocks.request.mockResolvedValue(employee);
        render(<AdminPage section="employees"/>);
        fireEvent.click(await screen.findByRole('button', { name: '编辑 合成员工' }));
        fireEvent.change(await screen.findByLabelText('UAC 登录名'), { target: { value: 'fixture.pinyin' } });
        fireEvent.change(screen.getByLabelText('变更原因'), { target: { value: '首次开通' } });
        fireEvent.click(screen.getByRole('button', { name: '保存登录名' }));
        await screen.findByText(/已锁定再次提交/);
        mocks.uac.mockResolvedValue('PENDING');
        fireEvent.click(screen.getByRole('button', { name: '重新读取已保存结果' }));
        await screen.findByText('待首次登录');
        expect(mocks.request).toHaveBeenCalledTimes(1);
    });
});
describe('Core management trust and recovery', () => {
    it('clears the previous rows, cursor, selected management object and editor after a list 404', async () => {
        const brand = { brand_id: 'brand-one', name: '合成旧品牌', status: 'ACTIVE', revision: 3 };
        mocks.list.mockImplementation(async path => {
            if (path === '/admin/brands') return { items: [brand], next_cursor: 'old-cursor' };
            if (path.startsWith('/brands/brand-one/application-openings')) {
                return { items: [], next_cursor: null };
            }
            return { items: [], next_cursor: null };
        });
        render(<AdminPage section="brands"/>);
        fireEvent.click(await screen.findByRole('button', { name: '编辑 合成旧品牌' }));
        fireEvent.click(screen.getByRole('button', { name: '查看应用开通 合成旧品牌' }));
        expect(screen.getByRole('button', { name: '关闭查询' })).toBeTruthy();
        expect(screen.getByLabelText('名称').value).toBe(brand.name);
        mocks.list.mockRejectedValueOnce(Object.assign(new Error('记录不存在或当前无权访问'), { status: 404 }));
        fireEvent.click(screen.getByRole('button', { name: '重新读取列表' }));
        await screen.findByText('记录不存在或当前无权访问');
        expect(screen.queryByText(brand.name)).toBeNull();
        expect(screen.queryByRole('button', { name: '关闭查询' })).toBeNull();
        expect(screen.queryByRole('button', { name: '加载下一页' })).toBeNull();
        expect(screen.getByLabelText('名称').value).toBe('');
    });
    it.each(['brands', 'employees'])('keeps an UNKNOWN employee write locked when opening %s', async target => {
        mocks.request.mockRejectedValue(Object.assign(new Error('合成断线'), { status: 503, outcome: 'UNKNOWN' }));
        const page = render(<AdminPage section="employees"/>);
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: '待核验员工' } });
        fireEvent.submit(screen.getByRole('button', { name: '保存员工管理' }).closest('form'));
        await screen.findByText(/提交结果未知/);
        page.rerender(<AdminPage section="brands"/>);
        if (target === 'employees') page.rerender(<AdminPage section="employees"/>);
        const save = screen.getByRole('button', { name: target === 'brands' ? '保存品牌管理' : '保存员工管理' });
        expect(save.disabled || save.closest('fieldset').disabled).toBe(true);
        fireEvent.submit(save.closest('form'));
        expect(mocks.request).toHaveBeenCalledTimes(1);
    });
    it('retains the confirmed operation and its read-only recovery after switching sections', async () => {
        mocks.list.mockResolvedValueOnce({ items: [], next_cursor: null })
            .mockRejectedValueOnce(new Error('合成读回失败'))
            .mockResolvedValue({ items: [employee], next_cursor: null });
        mocks.request.mockResolvedValue(employee);
        const page = render(<AdminPage section="employees"/>);
        await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: employee.name } });
        fireEvent.submit(screen.getByRole('button', { name: '保存员工管理' }).closest('form'));
        await screen.findByText(/已锁定再次提交/);
        page.rerender(<AdminPage section="brands"/>);
        fireEvent.click(screen.getByRole('button', { name: '重新读取已保存结果' }));
        await screen.findByText(/结果已更新/);
        expect(mocks.request).toHaveBeenCalledTimes(1);
        expect(mocks.list.mock.calls.at(-1)[0]).toBe('/employees');
    });
    it('restores an unverified write after reload without generating a key or sending another write', async () => {
        mocks.request.mockRejectedValueOnce(Object.assign(new Error('合成断线'), { status: 503, outcome: 'UNKNOWN' }));
        const page = render(<AdminPage section="employees"/>);
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: '只在表单中的名字' } });
        fireEvent.submit(screen.getByRole('button', { name: '保存员工管理' }).closest('form'));
        await screen.findByText(/提交结果未知/);
        const storageKey = sessionStorage.key(0);
        const raw = sessionStorage.getItem(storageKey);
        expect(JSON.parse(raw)).toEqual({ key: mocks.request.mock.calls[0][1].idempotencyKey, type: 'employees', phase: 'unverified' });
        expect(raw).not.toContain('只在表单中的名字');
        page.unmount();
        render(<AdminPage section="employees"/>);
        await screen.findByText(/提交结果未知/);
        const save = screen.getByRole('button', { name: '保存员工管理' });
        expect(save.disabled || save.closest('fieldset').disabled).toBe(true);
        fireEvent.submit(save.closest('form'));
        expect(mocks.request).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem(storageKey)).toBe(raw);
    });
    it('records the operation before sending it and rejects a second write during dispatch', async () => {
        let finish;
        mocks.request.mockImplementationOnce((_path, options) => {
            expect(JSON.parse(sessionStorage.getItem(sessionStorage.key(0))).key).toBe(options.idempotencyKey);
            return new Promise((_, reject) => { finish = reject; });
        });
        const page = render(<AdminPage section="employees"/>);
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: employee.name } });
        fireEvent.submit(screen.getByRole('button', { name: '保存员工管理' }).closest('form'));
        page.rerender(<AdminPage section="brands"/>);
        fireEvent.submit(screen.getByRole('button', { name: '保存品牌管理' }).closest('form'));
        expect(mocks.request).toHaveBeenCalledTimes(1);
        finish(Object.assign(new Error('Core 明确拒绝'), { status: 422, outcome: 'NOT_APPLIED' }));
        await screen.findByText('Core 明确拒绝');
        expect(sessionStorage.length).toBe(0);
    });
    it('blocks writes if session storage cannot record the lock', async () => {
        const store = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('storage unavailable'); });
        try {
            render(<AdminPage section="employees"/>);
            fireEvent.change(screen.getByLabelText('名称'), { target: { value: employee.name } });
            fireEvent.submit(screen.getByRole('button', { name: '保存员工管理' }).closest('form'));
            await screen.findByText(/无法安全读取或更新/);
            expect(mocks.request).not.toHaveBeenCalled();
        } finally {
            store.mockRestore();
        }
    });
    it('restores a confirmed write and releases only after GET finds the original record version', async () => {
        const saved = { ...employee, revision: 8 };
        mocks.list.mockResolvedValueOnce({ items: [], next_cursor: null })
            .mockRejectedValueOnce(new Error('合成读回失败'))
            .mockResolvedValue({ items: [employee], next_cursor: null });
        mocks.request.mockResolvedValueOnce(saved);
        const page = render(<AdminPage section="employees"/>);
        await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: saved.name } });
        fireEvent.submit(screen.getByRole('button', { name: '保存员工管理' }).closest('form'));
        await screen.findByText(/已锁定再次提交/);
        const key = sessionStorage.key(0);
        expect(JSON.parse(sessionStorage.getItem(key))).toEqual({ key: mocks.request.mock.calls[0][1].idempotencyKey, type: 'employees', phase: 'applied', target: { id: saved.employee_id, version: 8 } });
        page.unmount();
        render(<AdminPage section="audit"/>);
        fireEvent.click(screen.getByRole('button', { name: '重新读取已保存结果' }));
        await screen.findByText(/已锁定再次提交/);
        expect(sessionStorage.getItem(key)).not.toBeNull();
        mocks.list.mockResolvedValueOnce({ items: [saved], next_cursor: null });
        fireEvent.click(screen.getByRole('button', { name: '重新读取已保存结果' }));
        await screen.findByText(/结果已更新/);
        expect(mocks.request.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
        expect(sessionStorage.getItem(key)).toBeNull();
    });
    it('discards old audit rows and cursor when a new brand filter fails', async () => {
        mocks.request.mockResolvedValue(summary);
        mocks.list.mockImplementation(async path => {
            const query = auditQuery(path);
            if (query.get('status') === 'failed') return { items: [], next_cursor: null };
            if (query.get('brand_id')) throw Object.assign(new Error('新范围读取失败'), { status: 503 });
            return pageOf('old-receipt', 'old-cursor');
        });
        render(<AdminPage section="audit"/>);
        await screen.findByText('old-receipt');
        fireEvent.change(screen.getByLabelText('品牌编号'), { target: { value: 'new-brand' } });
        fireEvent.click(screen.getByRole('button', { name: '查询审计' }));
        expect((await screen.findByRole('alert')).textContent).toContain('新范围读取失败');
        expect(screen.queryByText('old-receipt')).toBeNull();
        expect(screen.queryByRole('button', { name: '加载更多审计明细' })).toBeNull();
        const query = auditQuery(mocks.list.mock.calls.at(-1)[0]);
        expect(query.get('brand_id')).toBe('new-brand');
        expect(query.get('sort')).toBe('occurred_at_desc');
        expect(query.get('cursor')).toBeNull();
    });
    it('keeps Core totals and the two cursors independent, including detail-only filters', async () => {
        mocks.request.mockResolvedValue(summary);
        mocks.list.mockImplementation(async path => {
            const q = auditQuery(path);
            const failures = q.get('limit') === '10';
            return pageOf(q.has('cursor') ? 'failure-next' : failures ? 'failure-first' : 'audit-first',
                q.has('cursor') ? null : failures ? 'failed+/=' : 'all-cursor');
        });
        render(<AdminPage section="audit"/>);
        await screen.findByText('暂不可统计');
        const cards = screen.getByRole('region', { name: /审计趋势/ });
        expect(within(cards.querySelector('.audit-metrics')).getByText('12')).toBeTruthy();
        expect(within(cards).getAllByText(/尚未开始/)).toHaveLength(9);
        fireEvent.click(await screen.findByRole('button', { name: '加载更多失败记录' }));
        await screen.findByText('failure-next');
        expect(auditQuery(mocks.list.mock.calls.at(-1)[0]).get('cursor')).toBe('failed+/=');
        expect(screen.getByRole('button', { name: '加载更多审计明细' })).toBeTruthy();
        fireEvent.change(screen.getByLabelText('结果'), { target: { value: 'partial' } });
        fireEvent.change(screen.getByLabelText('起始时间'), { target: { value: '2026-11-13T09:30' } });
        fireEvent.change(screen.getByLabelText('结束时间（不含）'), { target: { value: '2026-11-13T10:30' } });
        fireEvent.click(screen.getByRole('button', { name: '查询审计' }));
        await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(4));
        const details = auditQuery(mocks.list.mock.calls.at(-1)[0]);
        expect(details.get('status')).toBe('partial');
        expect(details.get('occurred_from')).toBe('2026-11-13T09:30:00+08:00');
        expect(details.get('cursor')).toBeNull();
        expect(mocks.request).toHaveBeenCalledTimes(1);
        expect(screen.getByText('failure-next')).toBeTruthy();
        expect(within(cards.querySelector('.audit-metrics')).getByText('12')).toBeTruthy();
    });
    it.each([401, 403])('clears all regions and ignores late data after %s on another list', async status => {
        let late;
        mocks.request.mockResolvedValue(summary);
        mocks.list.mockImplementation(async path => {
            const q = auditQuery(path);
            if (q.get('cursor') === 'failure-cursor') return new Promise(resolve => { late = resolve; });
            if (q.get('cursor') === 'detail-cursor') throw Object.assign(new Error('denied'), { status });
            return q.get('status') === 'failed' ? pageOf('old-failure','failure-cursor') : pageOf('old-detail','detail-cursor');
        });
        render(<AdminPage section="audit"/>);
        await screen.findByText('old-detail');
        fireEvent.click(screen.getByRole('button',{name:'加载更多失败记录'}));
        const pending = mocks.list.mock.calls.at(-1)[1];
        fireEvent.click(screen.getByRole('button',{name:'加载更多审计明细'}));
        await screen.findByRole('alert');
        expect(pending.aborted).toBe(true);
        await act(async () => late(pageOf('late-data','late-cursor')));
        expect(screen.queryByText('old-failure')).toBeNull();
        expect(screen.queryByText('old-detail')).toBeNull();
        expect(screen.queryByText('late-data')).toBeNull();
        expect(screen.queryByText('暂不可统计')).toBeNull();
    });
    it('retries a failed summary independently and rechecks permissions after tab restore', async () => {
        mocks.request.mockRejectedValueOnce(Object.assign(new Error('汇总暂不可用'), {status:503})).mockResolvedValueOnce(summary);
        mocks.list.mockResolvedValue(pageOf('session-event'));
        render(<AdminPage section="audit"/>);
        await screen.findByText('汇总暂不可用');
        fireEvent.click(screen.getByRole('button',{name:'重试审计汇总'}));
        await screen.findByText('暂不可统计');
        expect(mocks.list).toHaveBeenCalledTimes(2);
        const visibility = vi.spyOn(document,'hidden','get').mockReturnValue(true);
        fireEvent(document, new Event('visibilitychange'));
        expect(screen.queryByText('暂不可统计')).toBeNull();
        expect(screen.queryByText('session-event')).toBeNull();
        mocks.request.mockRejectedValueOnce(Object.assign(new Error('revoked'), {status:403}));
        visibility.mockReturnValue(false);
        fireEvent(document, new Event('visibilitychange'));
        await screen.findByText('当前账号无权查看审计数据。');
        expect(mocks.request).toHaveBeenCalledTimes(3);
        expect(screen.queryByText('session-event')).toBeNull();
    });
    it('ignores the old filter response even when the transport resolves it after cancellation', async () => {
        let late;
        mocks.request.mockResolvedValue(summary);
        mocks.list.mockImplementation(async path => {
            const q = auditQuery(path);
            if (q.get('limit') === '10') return {items:[],next_cursor:null};
            if (q.get('brand_id')) return pageOf('new-filter-record');
            return new Promise(resolve => { late = resolve; });
        });
        render(<AdminPage section="audit"/>);
        await waitFor(() => expect(late).toBeTypeOf('function'));
        const initial = mocks.list.mock.calls.at(-1)[1];
        fireEvent.change(screen.getByLabelText('品牌编号'), {target:{value:'brand-next'}});
        fireEvent.click(screen.getByRole('button',{name:'查询审计'}));
        await screen.findByText('new-filter-record');
        expect(initial.aborted).toBe(true);
        await act(async () => late(pageOf('old-filter-record','old-cursor')));
        expect(screen.queryByText('old-filter-record')).toBeNull();
        expect(screen.queryByRole('button',{name:'加载更多审计明细'})).toBeNull();
    });
    it('does not request admin records for a non-admin', () => { mocks.user = { is_superadmin: false }; render(<AdminPage section="employees"/>); expect(screen.getByRole('alert').textContent).toContain('无管理权限'); expect(mocks.list).not.toHaveBeenCalled(); });
    it('uses loaded revision, writes once, and reads back automatically', async () => { mocks.request.mockResolvedValue({ ...employee, revision: 8 }); mocks.list.mockResolvedValueOnce({ items: [employee], next_cursor: null }).mockResolvedValue({ items: [{ ...employee, revision: 8 }], next_cursor: null }); render(<AdminPage section="employees"/>); fireEvent.click(await screen.findByRole('button', { name: '编辑 合成员工' })); fireEvent.change(screen.getByLabelText('名称'), { target: { value: '更新姓名' } }); fireEvent.change(screen.getByLabelText('变更原因'), { target: { value: '合成验证' } }); fireEvent.click(screen.getByRole('button', { name: '保存员工管理' })); await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1)); expect(mocks.request.mock.calls[0][0]).toBe('/employees/employee-one'); expect(mocks.request.mock.calls[0][1]).toMatchObject({ method: 'PATCH', body: { expected_revision: 7, name: '更新姓名', reason: '合成验证' } }); expect(mocks.request.mock.calls[0][1].idempotencyKey).toBeTruthy(); await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2)); });
    it('locks a confirmed create after readback failure and retries only its GET',async()=>{
        mocks.list.mockResolvedValueOnce({items:[],next_cursor:null}).mockRejectedValueOnce(Object.assign(new Error('读取失败'),{status:503,outcome:'NOT_APPLIED'})).mockResolvedValueOnce({items:[{...employee,name:'新增姓名'}],next_cursor:null});
        mocks.request.mockResolvedValue({...employee,name:'新增姓名'});
        render(<AdminPage section="employees"/>);
        await waitFor(()=>expect(mocks.list).toHaveBeenCalledTimes(1));
        fireEvent.change(screen.getByLabelText('名称'),{target:{value:'新增姓名'}});
        fireEvent.click(screen.getByRole('button',{name:'保存员工管理'}));
        await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('已锁定再次提交'));
        expect(screen.getByRole('status').textContent).toContain('employee-one');
        const save=screen.getByRole('button',{name:'保存员工管理'});
        expect(save.disabled||save.closest('fieldset').disabled).toBe(true);
        fireEvent.click(save);fireEvent.submit(save.closest('form'));
        expect(mocks.request).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button',{name:'重新读取已保存结果'}));
        await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('结果已更新'));
        expect(mocks.request).toHaveBeenCalledTimes(1);
        expect(mocks.list).toHaveBeenCalledTimes(3);
        expect(screen.getByLabelText('名称').value).toBe('');
    });
    it('preserves inputs after revision conflict', async () => { mocks.request.mockRejectedValue(Object.assign(new Error('版本冲突'), { status: 409, code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })); render(<AdminPage section="employees"/>); fireEvent.click(await screen.findByRole('button', { name: '编辑 合成员工' })); fireEvent.change(screen.getByLabelText('名称'), { target: { value: '保留编辑' } }); fireEvent.change(screen.getByLabelText('变更原因'), { target: { value: '验证冲突' } }); fireEvent.click(screen.getByRole('button', { name: '保存员工管理' })); await waitFor(() => expect(screen.getByRole('status').textContent).toContain('输入已保留')); expect(screen.getByLabelText('名称').value).toBe('保留编辑'); expect(mocks.request).toHaveBeenCalledTimes(1); });
    it.each([false, true])('locks unknown writes without blind replay when retryable=%s', async retryable => { mocks.request.mockRejectedValue(Object.assign(new Error('连接断开'), { status: 503, outcome: 'UNKNOWN', retryable })); render(<AdminPage section="employees"/>); fireEvent.change(screen.getByLabelText('名称'), { target: { value: '新增合成人员' } }); fireEvent.click(screen.getByRole('button', { name: '保存员工管理' })); await waitFor(() => expect(screen.getByRole('status').textContent).toContain('结果未知')); const button = screen.getByRole('button', { name: '保存员工管理' }); expect(button.disabled || button.closest('fieldset').disabled).toBe(true); fireEvent.click(button); fireEvent.submit(button.closest('form')); expect(mocks.request).toHaveBeenCalledTimes(1); });
    it('does not automatically resubmit a retryable NOT_APPLIED write', async () => {
        mocks.request.mockRejectedValue(Object.assign(new Error('依赖服务暂不可用'), { status: 503, outcome: 'NOT_APPLIED', retryable: true }));
        render(<AdminPage section="employees"/>);
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: '保留合成输入' } });
        fireEvent.click(screen.getByRole('button', { name: '保存员工管理' }));
        await waitFor(() => expect(screen.getByRole('status').textContent).toContain('依赖服务暂不可用'));
        expect(screen.getByLabelText('名称').value).toBe('保留合成输入');
        expect(mocks.request).toHaveBeenCalledTimes(1);
    });
    it('opens the real read panel from the brand row without a write', async () => {
        mocks.list.mockImplementation(async path => ({ items: path === '/admin/brands'
            ? [{ brand_id: 'brand-one', name: '合成品牌', status: 'ACTIVE' }]
            : path === '/applications' ? [{ application_id: 'daily', name: '合成日报' }]
            : [{ brand_id: 'brand-one', application_id: 'daily', module_id: 'P1', application_active: true, configured: false, enabled: null, revision: null, brand_access_epoch: 1 }], next_cursor: null }));
        render(<AdminPage section="brands"/>);
        fireEvent.click(await screen.findByRole('button', { name: '查看应用开通 合成品牌' }));
        expect(await screen.findByText('合成日报')).toBeTruthy();
        expect(screen.getByText('未配置')).toBeTruthy();
        expect(mocks.list).toHaveBeenCalledWith('/brands/brand-one/application-openings', expect.any(AbortSignal));
        expect(mocks.request).not.toHaveBeenCalled();
    });
    it('clears the selected management view when the logged-in employee changes', async () => {
        const brand = { brand_id: 'brand-one', name: '合成品牌', status: 'ACTIVE' };
        let readSignal;
        mocks.user = { is_superadmin: true, employee_id: 'admin-one' };
        mocks.list.mockImplementation(async (path, signal) => {
            if (path.includes('application-openings')) {
                readSignal = signal;
                return new Promise(() => {});
            }
            return { items: path === '/admin/brands' ? [brand] : [], next_cursor: null };
        });
        const view = render(<AdminPage section="brands"/>);
        fireEvent.click(await screen.findByRole('button', { name: '查看应用开通 合成品牌' }));
        await waitFor(() => expect(readSignal).toBeDefined());
        mocks.user = { is_superadmin: true, employee_id: 'admin-two' };
        view.rerender(<AdminPage section="brands"/>);
        expect(readSignal.aborted).toBe(true);
        expect(screen.queryByRole('button', { name: '关闭查询' })).toBeNull();
    });
    it('opens both membership reads from an employee row and the chosen brand', async () => {
        const relation = { employee_id: 'employee-one', brand_id: 'brand-one', configured: false, active: null,
            brand_epoch: null, current_brand_access_epoch: 2, effective: false, revision: null };
        mocks.request.mockResolvedValue(relation);
        mocks.list.mockImplementation(async path => ({ items: path === '/employees' ? [employee]
            : path === '/admin/brands' ? [{ brand_id: 'brand-one', name: '合成品牌', status: 'ACTIVE' }]
            : [{ ...relation, module_id: 'P1' }], next_cursor: null }));
        render(<AdminPage section="employees"/>);
        fireEvent.click(await screen.findByRole('button', { name: '查看成员关系 合成员工' }));
        await screen.findByRole('option', { name: /合成品牌/ });
        fireEvent.change(screen.getByRole('combobox', { name: '成员关系所属品牌' }), { target: { value: 'brand-one' } });
        expect(await screen.findByRole('table', { name: '品牌成员关系' })).toBeTruthy();
        expect(await screen.findByRole('table', { name: '板块成员关系' })).toBeTruthy();
        expect(mocks.request).toHaveBeenCalledExactlyOnceWith('/employees/employee-one/brand-memberships?brand_id=brand-one', { signal: expect.any(AbortSignal) });
        expect(mocks.list).toHaveBeenCalledWith('/employees/employee-one/brands/brand-one/module-memberships', expect.any(AbortSignal));
    });
    it('retains page records while loading a next cursor', async () => { mocks.list.mockResolvedValueOnce({ items: [employee], next_cursor: 'opaque-cursor' }).mockResolvedValueOnce({ items: [{ ...employee, employee_id: 'employee-two', name: '第二员工' }], next_cursor: null }); render(<AdminPage section="employees"/>); fireEvent.click(await screen.findByRole('button', { name: '加载下一页' })); expect(await screen.findByText('第二员工')).toBeTruthy(); expect(screen.getByText('合成员工')).toBeTruthy(); expect(mocks.list.mock.calls[1][0]).toBe('/employees?cursor=opaque-cursor'); });
    it('uses the exact Core download authorization contract without automatically downloading', async () => {
        mocks.list.mockResolvedValue({ items: [], next_cursor: null });
        mocks.request.mockResolvedValueOnce({ file_id: 'file-one', brand_id: 'brand-one', original_name: 'synthetic.txt', version: 1 }).mockResolvedValueOnce({ authorization_id: 'authorization-one', file_id: 'file-one', expires_at: new Date(Date.now() + 60_000).toISOString() });
        render(<AdminPage section="files"/>);
        fireEvent.change(screen.getByLabelText('文件编号'), { target: { value: 'file-one' } });
        fireEvent.change(screen.getByLabelText('品牌编号'), { target: { value: 'brand-one' } });
        fireEvent.click(screen.getByRole('button', { name: '查询详情' }));
        await screen.findByText('synthetic.txt');
        fireEvent.change(screen.getByLabelText('下载原因'), { target: { value: '人工核对合成文件' } });
        fireEvent.click(screen.getByRole('button', { name: '申请下载授权' }));
        const link = await screen.findByRole('link', { name: '下载已授权文件' });
        expect(mocks.request.mock.calls[1]).toEqual(['/files/file-one/access-authorizations', expect.objectContaining({ method: 'POST', body: { brand_id: 'brand-one', operation: 'DOWNLOAD', reason: '人工核对合成文件' } })]);
        expect(link.getAttribute('href')).toBe('/api/core/v1/files/file-one/content?brand_id=brand-one&authorization_id=authorization-one');
        expect(mocks.request).toHaveBeenCalledTimes(2);
    });
    it('uploads only declared multipart fields and reads metadata after success', async () => {
        vi.stubGlobal('crypto', webcrypto);
        mocks.list.mockImplementation(async (path) => ({ items: path === '/admin/brands' ? [{ brand_id: 'brand-one', name: '合成品牌', status: 'ACTIVE' }] : path === '/applications' ? [{ application_id: 'files-app', module_id: 'P1', name: '文件应用', active: true, actions: ['file.upload'] }] : [], next_cursor: null }));
        const metadata = { file_id: 'uploaded-file', brand_id: 'brand-one', original_name: 'test.txt', version: 1, sha256: 'synthetic-hash' };
        mocks.request.mockResolvedValue(metadata);
        render(<AdminPage section="files"/>);
        await screen.findByRole('option', { name: '文件应用 · P1' });
        fireEvent.change(screen.getByLabelText('所属品牌'), { target: { value: 'brand-one' } });
        fireEvent.change(screen.getByLabelText('所属应用'), { target: { value: 'files-app' } });
        const file = new File(['test'], 'test.txt', { type: 'text/plain' });
        Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([116, 101, 115, 116]).buffer });
        fireEvent.change(screen.getByLabelText('文件', { exact: true }), { target: { files: [file] } });
        fireEvent.submit(screen.getByRole('button', { name: '上传并读取文件元数据' }).closest('form'));
        await screen.findByText('test.txt');
        expect(mocks.request).toHaveBeenCalledTimes(2);
        const options = mocks.request.mock.calls[0][1];
        expect(mocks.request.mock.calls[0][0]).toBe('/files');
        expect(options.method).toBe('POST');
        expect(options.idempotencyKey).toBeTruthy();
        expect([...options.body.keys()]).toEqual(['brand_id', 'module_id', 'application_id', 'file']);
        expect(options.body.get('module_id')).toBe('P1');
        expect(mocks.request.mock.calls[1][0]).toBe('/files/uploaded-file/metadata?brand_id=brand-one');
    });
    it('refreshes employee revision before a second grant',async()=>{
        let employeeReads=0;
        const grant = { grant_id: 'grant-one', revision: 1, employee_id: 'employee-one', brand_id: 'brand-one' };
        mocks.list.mockImplementation(async(path)=>({items:path==='/employees'?[{...employee,revision:7+employeeReads++}]:path==='/admin/brands'?[{brand_id:'brand-one',name:'合成品牌',status:'ACTIVE'}]:path==='/applications'?[{application_id:'test-app',module_id:'P1',name:'合成应用',active:true,actions:['view']}]:path.includes('/grants?')?[grant]:path.endsWith('/module-memberships')?[membershipView(1, 'P1')]:[],next_cursor:null}));
        mocks.request.mockImplementation(async path => path.includes('/brand-memberships?') ? membershipView(1) : grant);
        render(<AdminPage section="grants"/>);await screen.findByRole('option',{name:'合成应用 · P1'});
        fireEvent.change(screen.getByLabelText('员工'),{target:{value:'employee-one'}});fireEvent.change(screen.getByLabelText('品牌'),{target:{value:'brand-one'}});fireEvent.change(screen.getByLabelText('应用'),{target:{value:'test-app'}});fireEvent.click(screen.getByLabelText('view'));fireEvent.change(screen.getByLabelText('授权或撤销原因'),{target:{value:'第一次授权'}});
        await waitFor(() => expect(screen.getByRole('button',{name:'保存个人授权'}).disabled).toBe(false));
        fireEvent.click(screen.getByRole('button',{name:'保存个人授权'}));
        await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('结果已更新'));
        const grants = () => mocks.request.mock.calls.filter(([path]) => path.endsWith('/grants'));
        expect(grants()[0][1].body.expected_revision).toBe(7);
        fireEvent.change(screen.getByLabelText('授权或撤销原因'),{target:{value:'第二次授权'}});fireEvent.click(screen.getByRole('button',{name:'保存个人授权'}));
        await waitFor(()=>expect(grants()).toHaveLength(2));expect(grants()[1][1].body.expected_revision).toBe(8);
    });
    it('treats a transport failure as unknown but explicit input refusal as known', () => { expect(isUnknown(new TypeError('fetch failed'))).toBe(true); expect(isUnknown(Object.assign(new Error(), { status: 422, outcome: 'NOT_APPLIED' }))).toBe(false); });
});

it('keeps a saved employee locked when Core returns the readback revision as a string', async () => {
    mocks.request.mockResolvedValue(employee);
    mocks.list.mockResolvedValue({ items: [{ ...employee, revision: String(employee.revision) }], next_cursor: null });
    render(<AdminPage section="employees"/>);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: employee.name } });
    fireEvent.submit(screen.getByRole('button', { name: '保存员工管理' }).closest('form'));
    await screen.findByText(/已锁定再次提交/);
    expect(screen.getByRole('button', { name: '新增员工管理' }).disabled).toBe(true);
    expect(mocks.request).toHaveBeenCalledTimes(1);
});

it('adds the brand and selected P4 membership before allowing an individual grant', async () => {
    let brandRevision = null;
    let moduleRevision = null;
    const employeePath = '/employees/employee-one';
    const membershipPath = employeePath + '/brands/brand-one';
    mocks.list.mockImplementation(async path => {
        const items = path === '/employees' ? [employee]
            : path === '/admin/brands' ? [{ brand_id: 'brand-one', name: '合成品牌', status: 'ACTIVE' }]
            : path === '/applications' ? [
                { application_id: 'app-p4', module_id: 'P4', name: '复查', active: true, actions: ['execute'] },
                { application_id: 'second-p4', module_id: 'P4', name: '另一复查应用', active: true, actions: ['execute'] },
            ]
            : path.includes('/module-memberships') ? [membershipView(moduleRevision, 'P4')] : [];
        return { items, next_cursor: null };
    });
    mocks.request.mockImplementation(async (path, options) => {
        if (path.includes('/brand-memberships?')) return membershipView(brandRevision);
        expect(options.method).toBe('PUT');
        expect(options.idempotencyKey).toBeTruthy();
        expect(options.body).toEqual({ active: true, expected_revision: 0, expected_brand_epoch: 3, reason: '复查试点' });
        if (path === membershipPath) {
            brandRevision = 1;
            return membershipView(brandRevision);
        }
        expect(path).toBe(membershipPath + '/modules/P4');
        moduleRevision = 1;
        return membershipView(moduleRevision, 'P4');
    });

    render(<AdminPage section="grants"/>);
    await screen.findByRole('option', { name: '复查 · P4' });
    fireEvent.change(screen.getByLabelText('员工'), { target: { value: employee.employee_id } });
    fireEvent.change(screen.getByLabelText('品牌'), { target: { value: 'brand-one' } });
    fireEvent.change(screen.getByLabelText('应用'), { target: { value: 'app-p4' } });
    fireEvent.click(screen.getByLabelText('execute'));
    fireEvent.change(screen.getByLabelText('授权或撤销原因'), { target: { value: '复查试点' } });
    expect(screen.getByRole('button', { name: '保存个人授权' }).disabled).toBe(true);
    expect((await screen.findByRole('button', { name: '添加品牌成员' })).disabled).toBe(true);

    const moduleAction = () => screen.getByRole('button', { name: '添加 P4 板块成员' });
    const enterReason = () => fireEvent.change(screen.getByLabelText('成员关系变更原因'), { target: { value: '复查试点' } });
    enterReason();
    expect(moduleAction().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '添加品牌成员' }));
    await waitFor(() => expect(screen.getByLabelText('成员关系变更原因').disabled).toBe(false));
    enterReason();
    await waitFor(() => expect(moduleAction().disabled).toBe(false));
    fireEvent.click(moduleAction());
    await waitFor(() => expect(screen.getByRole('button', { name: '保存个人授权' }).disabled).toBe(false));
    expect(mocks.request.mock.calls.filter(([, options]) => options?.method === 'PUT').map(([path]) => path))
        .toEqual([membershipPath, membershipPath + '/modules/P4']);
    expect(mocks.list).toHaveBeenCalledWith(membershipPath + '/module-memberships?module_id=P4', expect.any(AbortSignal));

    fireEvent.change(screen.getByLabelText('应用'), { target: { value: 'second-p4' } });
    fireEvent.click(screen.getByLabelText('execute'));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存个人授权' }).disabled).toBe(false));
});
