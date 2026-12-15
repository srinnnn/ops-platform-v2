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
        const record = await mocks.uac(employeeId);
        if (record.status === 'UNREGISTERED') throw new Error('synthetic unverified registration');
        return record;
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
beforeEach(() => {
    // These recovery cases exercise the pre-receipt session record.
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS', 'false');
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPT_UPLOADS', 'false');
 mocks.user = { is_superadmin: true, employee_id: 'synthetic-admin' }; mocks.request.mockReset(); mocks.uac.mockReset().mockResolvedValue({status:'UNREGISTERED'}); mocks.list.mockReset(); mocks.list.mockResolvedValue({ items: [employee], next_cursor: null }); });
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('确认版管理区域', () => {
    it('审计按中文操作查询字典版本，区分状态记录和实际结果', async () => {
        mocks.request.mockResolvedValue(summary);
        const event = {occurred_at: summary.as_of, actor_id: 'admin', category: 'MANAGEMENT', source_application: 'ops-core', status: 'success'};
        const review = {...event, action: 'execute', category: 'BUSINESS', source_application: 'ops-p4-review',
            status: 'partial', details: {event_type: 'review.result', resource_id: 'review-2'}};
        const items = [
            {...event, action: 'platform_dictionary.read', receipt_id: 'r1', details: {platform_id: 'tencent-youshu', catalog_version: 'version-one', dataset_id: 'candidate-01', raw: 'private'}},
            {...event, action: 'task-notification.delivery', receipt_id: 'r2', details: {execution_id: 'ex-1', delivery_status: 'UNKNOWN', message_id: 'private'}},
            {...event, action: 'task-notification.delivery', receipt_id: 'r3', details: {delivery_status: 'ACCEPTED'}},
            {...event, action: 'warehouse.write.result', status: 'partial', receipt_id: 'r4', details: {operation_id: 'op-1'}},
            {...event, action: 'execute', category: 'BUSINESS', source_application: 'ops-p4-review', receipt_id: 'r5',
                details: {event_type: 'review.result.difference', review_outcome: 'FAIL', resource_id: 'review-1'}},
            {...event, action: 'warehouse.dataset.grant', receipt_id: 'r6', details: {dataset_id: 'daily', employee_id: 'target-employee'}},
            {...event, action: 'file.download', receipt_id: 'r7', details: {file_id: 'evidence-7', task_id: 'task-7'}},
            {...event, action: 'file.upload', receipt_id: 'r8', details: {file_id: 'evidence-8', task_id: 'task-8'}},
            {...event, action: 'employee-device.redeem', receipt_id: 'binding-version', details: {resource_id:'device-one',runtime_version:'0.3.1'}},
            {...review, receipt_id: 'r9'},
            {...review, receipt_id: 'other-source', source_application: 'ops-p1-data'},
            {...review, receipt_id: 'other-type', details: {event_type: 'other'}},
            {...review, receipt_id: 'other-action', action: 'view'},
            {...review, receipt_id: 'other-category', category: 'MANAGEMENT'},
            {...review, receipt_id: 'confirmed', status: 'success'},
        ];
        mocks.list.mockImplementation(async path => ({items: auditQuery(path).get('limit') === '50' ? items : [], next_cursor: null}));
        render(<AdminPage section="audit" areaPresentation/>);
        const region = within(screen.getByRole('region', {name: '审计明细'}));
        expect(await region.findByText('投递结果待确认')).toBeTruthy();
        expect(region.getByRole('row',{name:/执行复查（发现业务差异）.*成功/})).toBeTruthy();
        expect(region.getByText('复查结果待确认')).toBeTruthy();
        expect(region.getAllByText('部分完成')).toHaveLength(4);
        expect(region.queryByText('授权使用数仓数据集')).toBeNull();
        for (const text of ['飞书已受理', '写入结果待确认', 'op-1', 'ex-1']) expect(region.getByText(text)).toBeTruthy();
        fireEvent.change(screen.getByLabelText('操作者、对象或关联 ID'), {target: {value: '平台数据字典'}});
        expect(region.queryByText('ex-1')).toBeNull();
        expect(region.getByText('candidate-01')).toBeTruthy();
        const prototype = HTMLDialogElement.prototype;
        const {showModal, close} = prototype;
        prototype.showModal = function () { this.open = true; };
        prototype.close = function () { this.open = false; };
        try {
            fireEvent.click(region.getByRole('button', {name: '详情'}));
            expect(await screen.findByText('version-one')).toBeTruthy();
            expect(screen.queryByText('private')).toBeNull();
            fireEvent.click(screen.getByRole('button', {name: '关闭审计详情'}));
            for (const [primary, secondary, label, result] of [
                ['device-one','0.3.1','绑定时员工机版本','完成设备绑定'],
                ['daily','target-employee','目标员工','变更数仓数据集权限'],
                ['evidence-7','task-7','关联任务','请求下载文件'],
                ['evidence-8','task-8','关联任务','上传文件'],
                ['r9','r9','回执编号','复查结果待确认'],
            ]) {
                for (const value of new Set([primary,secondary])) {
                    fireEvent.change(screen.getByLabelText('操作者、对象或关联 ID'), {target: {value}});
                    expect(region.getByText(primary)).toBeTruthy();
                    expect(region.getByText(result)).toBeTruthy();
                    if (primary !== secondary) expect(region.getByText(label+' '+secondary)).toBeTruthy();
                }
                fireEvent.click(region.getByRole('button', {name: '详情'}));
                const drawer = within(await screen.findByRole('dialog'));
                for (const value of [primary,secondary,label,result]) expect(drawer.getByText(value)).toBeTruthy();
                fireEvent.click(screen.getByRole('button', {name: '关闭审计详情'}));
            }
        } finally {
            cleanup();
            if (showModal) prototype.showModal = showModal; else delete prototype.showModal;
            if (close) prototype.close = close; else delete prototype.close;
        }
    });
    it('员工目录按需显示新增表单，取消后还原入口焦点', async () => {
        render(<AdminPage section="employees" areaPresentation/>);
        await screen.findByRole('button', {name: '编辑 合成员工'});
        const add = screen.getByRole('button', {name: '新增员工'});
        expect(screen.queryByLabelText('名称')).toBeNull();

        fireEvent.click(add);
        const name = screen.getByLabelText('名称');
        expect(document.activeElement).toBe(name);
        fireEvent.change(name, {target: {value: '未提交员工'}});
        fireEvent.click(screen.getByRole('button', {name: '取消编辑'}));
        expect(screen.queryByLabelText('名称')).toBeNull();
        expect(document.activeElement).toBe(add);

        fireEvent.click(add);
        expect(screen.getByLabelText('名称').value).toBe('');
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('员工目录仅检索已读页面，加载完整目录后显示计数，撤权后清除目录', async () => {
        mocks.uac.mockImplementation(async id => id === 'employee-two'
            ? {status: 'BOUND', work_id: 'jm000234', uac_id: 'returned-42'} : {status: 'UNREGISTERED'});
        const inactive = {...employee, employee_id: 'employee-two', name: '停用合成员工', status: 'INACTIVE', is_superadmin: true};
        mocks.list.mockResolvedValueOnce({items: [employee], next_cursor: 'page-two'})
            .mockResolvedValueOnce({items: [inactive], next_cursor: null})
            .mockRejectedValueOnce(Object.assign(new Error('权限已撤销'), {status: 403}));
        render(<AdminPage section="employees" areaPresentation/>);
        await screen.findByText('筛选仅覆盖已加载账号。可继续加载后查看其余员工。');
        const metrics = screen.getByRole('region', {name: '员工账号概况'});
        expect(within(metrics).queryByText('1')).toBeNull();
        fireEvent.change(screen.getByLabelText('姓名、工号 ID 或 UAC 回传 ID'), {target: {value: 'JM000234'}});
        expect(screen.queryByRole('button', {name: '编辑 合成员工'})).toBeNull();
        fireEvent.click(screen.getByRole('button', {name: '加载下一页'}));
        await screen.findByRole('button', {name: '编辑 停用合成员工'});
        await within(metrics).findByText('2');
        expect(within(metrics).getByText('1')).toBeTruthy();
        fireEvent.change(screen.getByLabelText('账号状态'), {target: {value: 'ACTIVE'}});
        expect(screen.queryByRole('button', {name: '编辑 停用合成员工'})).toBeNull();
        fireEvent.click(screen.getByRole('button', {name: '清除筛选'}));
        fireEvent.click(screen.getByRole('button', {name: '编辑 停用合成员工'}));
        expect(document.activeElement).toBe(screen.getByLabelText('名称'));
        expect(screen.getByLabelText('工号 ID').value).toBe('jm000234');
        expect(screen.getByLabelText('UAC 回传 ID').value).toBe('returned-42');
        expect(document.body.textContent).not.toContain('employee-two');
        fireEvent.change(screen.getByRole('searchbox'), {target: {value: 'returned-42'}});
        expect(screen.getByText('停用合成员工')).toBeTruthy();
        expect(screen.queryByText('合成员工')).toBeNull();
        fireEvent.click(screen.getByRole('button', {name: '重新读取列表'}));
        await screen.findByRole('alert');
        expect(screen.queryByText(inactive.name)).toBeNull();
        expect(screen.queryByLabelText('名称')).toBeNull();
        expect(within(metrics).queryByText('2')).toBeNull();
        expect(mocks.list.mock.calls.map(([path]) => path)).toEqual(['/employees', '/employees?cursor=page-two', '/employees']);
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('审计概览只从专用计数读取管理事件和已发生的权限变更，保留零值', async () => {
        mocks.request.mockResolvedValue({...summary, totals: {...totals, management_event_count: 7, permission_change_event_count: 0}});
        render(<AdminPage section="audit" areaPresentation/>);
        const metrics = within(screen.getByRole('region', {name: '管理审计'}));
        expect(await metrics.findByText('7')).toBeTruthy();
        expect(metrics.getByText('管理操作事件').nextElementSibling.querySelector('strong').textContent).toBe('7');
        expect(metrics.getByText('权限变更').nextElementSibling.querySelector('strong').textContent).toBe('0');
        expect(metrics.queryByText('12')).toBeNull();
        expect(metrics.queryByText('2')).toBeNull();
        expect(screen.getByText('查看审计趋势')).toBeTruthy();
    });

    it.each([
        ['management_event_count', -1],
        ['permission_change_event_count', '4'],
        ['permission_change_event_count', Number.MAX_SAFE_INTEGER + 1],
    ])('审计概览拒绝无效的 %s 值 %s', async (field, value) => {
        mocks.request.mockResolvedValue({...summary, totals: {...totals, [field]: value}});
        render(<AdminPage section="audit" areaPresentation/>);
        expect(await screen.findByText(/服务响应不符合当前契约/)).toBeTruthy();
        expect(screen.queryByText('查看审计趋势')).toBeNull();
        expect(within(screen.getByRole('region', {name: '管理审计'})).getAllByText('—')).toHaveLength(4);
    });

    it('审计页仅显示可信汇总与允许的关联字段，筛选保留独立分页', async () => {
        mocks.request.mockResolvedValue(summary);
        const stored = {occurred_at: summary.as_of, actor_id: 'synthetic-admin', brand_id: 'brand-one', application_id: 'app-one',
            status: 'success', action: 'employee.update', category: 'MANAGEMENT', receipt_id: 'stored-receipt',
            details: {employee_id: 'employee-one', request_id: 'request-one', private: '不应展示的审计字段'}};
        mocks.list.mockImplementation(async path => {
            const query = auditQuery(path);
            if (query.get('status') === 'failed') return {items: [], next_cursor: null};
            if (query.has('cursor')) return {items: [{...stored, receipt_id: 'older-receipt', category: 'AUTHENTICATION'}], next_cursor: null};
            return {items: [stored], next_cursor: 'audit-cursor'};
        });
        render(<AdminPage section="audit" areaPresentation/>);
        const metrics = screen.getByRole('region', {name: '管理审计'});
        expect(await screen.findByText('查看审计趋势')).toBeTruthy();
        expect(within(metrics).getAllByText('—')).toHaveLength(4);
        expect(within(metrics).getAllByText('暂不可统计')).toHaveLength(2);
        expect(mocks.request).toHaveBeenCalledWith(
            expect.stringMatching(/^\/statistics\/audit-summary\?/), expect.objectContaining({auditManagementMetrics: true}),
        );
        const region = screen.getByRole('region', {name: '审计明细'});
        expect(await within(region).findByText('request-one')).toBeTruthy();
        expect(within(region).getByText('brand-one / app-one')).toBeTruthy();
        expect(screen.queryByText('不应展示的审计字段')).toBeNull();
        fireEvent.change(screen.getByLabelText('操作者、对象或关联 ID'), {target: {value: 'older'}});
        expect(within(region).queryByText('stored-receipt')).toBeNull();
        fireEvent.click(screen.getByRole('button', {name: '加载更多审计明细'}));
        expect(await within(region).findByText('older-receipt')).toBeTruthy();
        const request = auditQuery(mocks.list.mock.calls.at(-1)[0]);
        expect(request.get('cursor')).toBe('audit-cursor');
        expect(request.has('q')).toBe(false);
        fireEvent.change(screen.getByLabelText('事件类型'), {target: {value: 'MANAGEMENT'}});
        expect(within(region).queryByText('older-receipt')).toBeNull();
        const toolbar = within(screen.getByRole('group', {name: '审计快速筛选'}));
        const keyword = toolbar.getByLabelText('操作者、对象或关联 ID');
        const result = toolbar.getByLabelText('结果');
        const submit = toolbar.getByRole('button', {name: '查询审计'});
        expect(keyword.form).toBeNull();
        expect(submit.form.id).toBe('audit-filters');
        const before = mocks.list.mock.calls.length;
        fireEvent.change(result, {target: {value: 'cancelled'}});
        expect(mocks.list.mock.calls.length).toBe(before);
        fireEvent.click(submit);
        await waitFor(() => expect(mocks.list.mock.calls.slice(before).some(
            ([path]) => auditQuery(path).get('status') === 'cancelled',
        )).toBe(true));
        fireEvent.click(toolbar.getByRole('button', {name: '清除筛选'}));
        expect(result.value).toBe('');
        expect(keyword.value).toBe('');
        expect(toolbar.getByLabelText('事件类型').value).toBe('');
    });
});

describe('UAC 登录名登记', () => {
    it('登记已有员工，只写入登录名并按原员工 ID 读回状态', async () => {
        mocks.request.mockImplementation(async () => {
            mocks.uac.mockResolvedValue({status:'PENDING', work_id:'fixture.pinyin'});
            return employee;
        });
        render(<AdminPage section="employees"/>);
        fireEvent.click(await screen.findByRole('button', { name: '编辑 合成员工' }));
        expect(screen.queryByLabelText('系统 ID')).toBeNull();
        expect(screen.getByLabelText('工号 ID').readOnly).toBe(true);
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
        expect(screen.getByLabelText('工号 ID').value).toBe('fixture.pinyin');
        expect(screen.getByLabelText('UAC 回传 ID').value).toBe('待首次登录');
        expect(screen.queryByRole('button', { name: '保存登录名' })).toBeNull();
        mocks.uac.mockResolvedValue({status:'BOUND', work_id:'fixture.pinyin', uac_id:'subject-9'});
        fireEvent.click(screen.getByRole('button', { name: '重新读取列表' }));
        expect(await screen.findByText('已绑定')).toBeTruthy();
        expect(screen.queryByLabelText('UAC 登录名')).toBeNull();
    });

    it('新增时手填的工号在首次登录前可查，不能拿系统编号代替 UAC 回传值', async () => {
        mocks.request.mockImplementation(async () => {
            mocks.uac.mockResolvedValue({status:'PENDING', work_id:'jm000123'});
            return employee;
        });
        render(<AdminPage section="employees" areaPresentation/>);
        fireEvent.click(await screen.findByRole('button', {name:'新增员工'}));
        fireEvent.change(screen.getByLabelText('名称'), {target:{value:employee.name}});
        fireEvent.change(screen.getByLabelText('UAC 登录名'), {target:{value:'jm000123'}});
        fireEvent.click(screen.getByRole('button', {name:'保存员工'}));
        expect(await screen.findByText('jm000123')).toBeTruthy();
        expect(screen.getByLabelText('工号 ID').value).toBe('jm000123');
        expect(screen.getByLabelText('UAC 回传 ID').value).toBe('待首次登录');
        expect(document.body.textContent).not.toContain(employee.employee_id);
    });

    it('新增员工一次提交，冲突保留输入，且大写不发请求', async () => {
        mocks.request.mockRejectedValueOnce(Object.assign(new Error('冲突'), {
            status: 409, code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED',
        }));
        render(<AdminPage section="employees"/>);
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: '合成新员工' } });
        const login = screen.getByLabelText('UAC 登录名');
        const submit = screen.getByRole('button', { name: '保存员工' });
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
        mocks.uac.mockResolvedValue({status:'PENDING', work_id:'fixture.pinyin'});
        fireEvent.click(screen.getByRole('button', { name: '重新读取已保存结果' }));
        await screen.findByText('fixture.pinyin');
        expect(mocks.request).toHaveBeenCalledTimes(1);
    });
});
describe('Core management trust and recovery', () => {
    it('在管理中台显示所选品牌的完整资料', async () => {
        const brand = { brand_id:'brand-one', name:'合成资料品牌', official_name:'官方合成名', aliases:['别名甲','别名乙'], status:'INACTIVE', verification_status:'VERIFIED', revision:4, access_epoch:2 };
        mocks.list.mockResolvedValue({items:[brand], next_cursor:null});
        mocks.request.mockResolvedValue({brand_id:'brand-one', authorization_revision:7});
        render(<AdminPage section="brands"/>);
        fireEvent.click(await screen.findByRole('button',{name:'编辑 合成资料品牌'}));
        const panel = await screen.findByRole('region',{name:'品牌资料'});
        expect(await within(panel).findByText('7')).toBeTruthy();
        for (const label of ['官方合成名','别名甲、别名乙','已停用','已核验','4','2','brand-one']) expect(within(panel).getByText(label)).toBeTruthy();
    });
    it('clears the previous rows, cursor, selected management object and editor after a list 404', async () => {
        mocks.request.mockResolvedValue({brand_id:'brand-one', authorization_revision:3});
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
        fireEvent.submit(screen.getByRole('button', { name: '保存员工' }).closest('form'));
        await screen.findByText(/提交结果未知/);
        page.rerender(<AdminPage section="brands"/>);
        if (target === 'employees') page.rerender(<AdminPage section="employees"/>);
        const save = screen.getByRole('button', { name: target === 'brands' ? '保存品牌' : '保存员工' });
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
        fireEvent.submit(screen.getByRole('button', { name: '保存员工' }).closest('form'));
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
        fireEvent.submit(screen.getByRole('button', { name: '保存员工' }).closest('form'));
        await screen.findByText(/提交结果未知/);
        const storageKey = sessionStorage.key(0);
        const raw = sessionStorage.getItem(storageKey);
        expect(JSON.parse(raw)).toEqual({ key: mocks.request.mock.calls[0][1].idempotencyKey, type: 'employees', phase: 'unverified' });
        expect(raw).not.toContain('只在表单中的名字');
        page.unmount();
        render(<AdminPage section="employees"/>);
        await screen.findByText(/提交结果未知/);
        const save = screen.getByRole('button', { name: '保存员工' });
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
        fireEvent.submit(screen.getByRole('button', { name: '保存员工' }).closest('form'));
        page.rerender(<AdminPage section="brands"/>);
        fireEvent.submit(screen.getByRole('button', { name: '保存品牌' }).closest('form'));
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
            fireEvent.submit(screen.getByRole('button', { name: '保存员工' }).closest('form'));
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
        fireEvent.submit(screen.getByRole('button', { name: '保存员工' }).closest('form'));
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
    it('uses loaded revision, writes once, and reads back automatically', async () => { mocks.request.mockResolvedValue({ ...employee, revision: 8 }); mocks.list.mockResolvedValueOnce({ items: [employee], next_cursor: null }).mockResolvedValue({ items: [{ ...employee, revision: 8 }], next_cursor: null }); render(<AdminPage section="employees"/>); fireEvent.click(await screen.findByRole('button', { name: '编辑 合成员工' })); fireEvent.change(screen.getByLabelText('名称'), { target: { value: '更新姓名' } }); fireEvent.change(screen.getByLabelText('变更原因'), { target: { value: '合成验证' } }); fireEvent.click(screen.getByRole('button', { name: '保存员工' })); await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1)); expect(mocks.request.mock.calls[0][0]).toBe('/employees/employee-one'); expect(mocks.request.mock.calls[0][1]).toMatchObject({ method: 'PATCH', body: { expected_revision: 7, name: '更新姓名', reason: '合成验证' } }); expect(mocks.request.mock.calls[0][1].idempotencyKey).toBeTruthy(); await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2)); });
    it('locks a confirmed create after readback failure and retries only its GET',async()=>{
        mocks.list.mockResolvedValueOnce({items:[],next_cursor:null}).mockRejectedValueOnce(Object.assign(new Error('读取失败'),{status:503,outcome:'NOT_APPLIED'})).mockResolvedValueOnce({items:[{...employee,name:'新增姓名'}],next_cursor:null});
        mocks.request.mockResolvedValue({...employee,name:'新增姓名'});
        render(<AdminPage section="employees"/>);
        await waitFor(()=>expect(mocks.list).toHaveBeenCalledTimes(1));
        fireEvent.change(screen.getByLabelText('名称'),{target:{value:'新增姓名'}});
        fireEvent.click(screen.getByRole('button',{name:'保存员工'}));
        await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('已锁定再次提交'));
        expect(screen.getByRole('status').textContent).toContain('employee-one');
        const save=screen.getByRole('button',{name:'保存员工'});
        expect(save.disabled||save.closest('fieldset').disabled).toBe(true);
        fireEvent.click(save);fireEvent.submit(save.closest('form'));
        expect(mocks.request).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button',{name:'重新读取已保存结果'}));
        await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('结果已更新'));
        expect(mocks.request).toHaveBeenCalledTimes(1);
        expect(mocks.list).toHaveBeenCalledTimes(3);
        expect(screen.getByLabelText('名称').value).toBe('');
    });
    it('preserves inputs after revision conflict', async () => { mocks.request.mockRejectedValue(Object.assign(new Error('版本冲突'), { status: 409, code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })); render(<AdminPage section="employees"/>); fireEvent.click(await screen.findByRole('button', { name: '编辑 合成员工' })); fireEvent.change(screen.getByLabelText('名称'), { target: { value: '保留编辑' } }); fireEvent.change(screen.getByLabelText('变更原因'), { target: { value: '验证冲突' } }); fireEvent.click(screen.getByRole('button', { name: '保存员工' })); await waitFor(() => expect(screen.getByRole('status').textContent).toContain('输入已保留')); expect(screen.getByLabelText('名称').value).toBe('保留编辑'); expect(mocks.request).toHaveBeenCalledTimes(1); });
    it.each([false, true])('locks unknown writes without blind replay when retryable=%s', async retryable => { mocks.request.mockRejectedValue(Object.assign(new Error('连接断开'), { status: 503, outcome: 'UNKNOWN', retryable })); render(<AdminPage section="employees"/>); fireEvent.change(screen.getByLabelText('名称'), { target: { value: '新增合成人员' } }); fireEvent.click(screen.getByRole('button', { name: '保存员工' })); await waitFor(() => expect(screen.getByRole('status').textContent).toContain('结果未知')); const button = screen.getByRole('button', { name: '保存员工' }); expect(button.disabled || button.closest('fieldset').disabled).toBe(true); fireEvent.click(button); fireEvent.submit(button.closest('form')); expect(mocks.request).toHaveBeenCalledTimes(1); });
    it('does not automatically resubmit a retryable NOT_APPLIED write', async () => {
        mocks.request.mockRejectedValue(Object.assign(new Error('依赖服务暂不可用'), { status: 503, outcome: 'NOT_APPLIED', retryable: true }));
        render(<AdminPage section="employees"/>);
        fireEvent.change(screen.getByLabelText('名称'), { target: { value: '保留合成输入' } });
        fireEvent.click(screen.getByRole('button', { name: '保存员工' }));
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
    it.each(['员工','品牌','应用'])('clears the grant draft when switching employee, brand or application %s',async(field)=>{
        let employeeReads=0;
        const grant = { grant_id: 'grant-one', revision: 1, employee_id: 'employee-one', brand_id: 'brand-one' };
        mocks.list.mockImplementation(async(path)=>({items:path==='/employees'?[{...employee,revision:7+employeeReads++}]:path==='/admin/brands'?[{brand_id:'brand-one',name:'合成品牌',status:'ACTIVE'}]:path==='/applications'?[{application_id:'test-app',module_id:'P1',name:'合成应用',active:true,actions:['view']},{application_id:'other-app',module_id:'P1',name:'另一应用',active:true,actions:['view']}]:path.includes('/grants?')?[grant]:path.endsWith('/module-memberships')?[membershipView(1, 'P1')]:[],next_cursor:null}));
        mocks.request.mockImplementation(async path => path.includes('/brand-memberships?') ? membershipView(1) : grant);
        render(<AdminPage section="grants"/>);await screen.findByRole('option',{name:'合成应用 · P1'});
        fireEvent.change(screen.getByLabelText('员工'),{target:{value:'employee-one'}});fireEvent.change(screen.getByLabelText('品牌'),{target:{value:'brand-one'}});fireEvent.change(screen.getByLabelText('应用'),{target:{value:'test-app'}});fireEvent.click(screen.getByLabelText('view'));fireEvent.change(screen.getByLabelText('授权或撤销原因'),{target:{value:'第一次授权'}});

        fireEvent.change(screen.getByLabelText('生效时间'),{target:{value:'2030-01-02T09:30'}});
        fireEvent.change(screen.getByLabelText(field),{target:{value:field==='应用'?'other-app':''}});
        expect(screen.getByLabelText('授权或撤销原因').value).toBe('');
        expect(screen.getByLabelText('生效时间').value).toBe('');
        expect(screen.getByLabelText('view').checked).toBe(false);
        expect(screen.getByRole('button',{name:'保存个人授权'}).disabled).toBe(true);
        if (field === '应用') {
            fireEvent.click(screen.getByLabelText('view'));
            fireEvent.change(screen.getByLabelText('生效时间'),{target:{value:'2030-01-02T10:30'}});
            fireEvent.change(screen.getByLabelText('授权或撤销原因'),{target:{value:'新应用授权'}});
            const save = screen.getByRole('button',{name:'保存个人授权'});
            await waitFor(()=>expect(save.disabled).toBe(false));
            fireEvent.click(save);
            await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('结果已更新'));
            expect(mocks.request.mock.calls.find(([path])=>path.endsWith('/grants'))[1].body)
                .toMatchObject({application_id:'other-app',reason:'新应用授权'});
        }
    });
    it('refreshes employee revision before a second grant',async()=>{
        let employeeReads=0;
        const grant = { grant_id: 'grant-one', revision: 1, employee_id: 'employee-one', brand_id: 'brand-one' };
        mocks.list.mockImplementation(async(path)=>({items:path==='/employees'?[{...employee,revision:7+employeeReads++}]:path==='/admin/brands'?[{brand_id:'brand-one',name:'合成品牌',status:'ACTIVE'}]:path==='/applications'?[{application_id:'test-app',module_id:'P1',name:'合成应用',active:true,actions:['view']}]:path.includes('/grants?')?[grant]:path.endsWith('/module-memberships')?[membershipView(1, 'P1')]:[],next_cursor:null}));
        mocks.request.mockImplementation(async path => path.includes('/brand-memberships?') ? membershipView(1) : grant);
        render(<AdminPage section="grants"/>);await screen.findByRole('option',{name:'合成应用 · P1'});
        fireEvent.change(screen.getByLabelText('员工'),{target:{value:'employee-one'}});fireEvent.change(screen.getByLabelText('品牌'),{target:{value:'brand-one'}});fireEvent.change(screen.getByLabelText('应用'),{target:{value:'test-app'}});fireEvent.click(screen.getByLabelText('view'));fireEvent.change(screen.getByLabelText('授权或撤销原因'),{target:{value:'第一次授权'}});
        expect(screen.getByRole('button',{name:'保存个人授权'}).disabled).toBe(true);
        fireEvent.change(screen.getByLabelText('生效时间'),{target:{value:'2030-01-02T09:30'}});
        await waitFor(() => expect(screen.getByRole('button',{name:'保存个人授权'}).disabled).toBe(false));
        fireEvent.click(screen.getByRole('button',{name:'保存个人授权'}));
        await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('结果已更新'));
        const grants = () => mocks.request.mock.calls.filter(([path]) => path.endsWith('/grants'));
        expect(grants()[0][1].body.expected_revision).toBe(7);
        expect(grants()[0][1].body.starts_at).toBe(new Date('2030-01-02T09:30').toISOString());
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
    fireEvent.submit(screen.getByRole('button', { name: '保存员工' }).closest('form'));
    await screen.findByText(/已锁定再次提交/);
    expect(screen.getByRole('button', { name: '新增员工' }).disabled).toBe(true);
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
    fireEvent.change(screen.getByLabelText('生效时间'), { target: { value: '2030-01-02T09:30' } });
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
