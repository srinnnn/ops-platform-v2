import React, { useCallback, useEffect, useRef, useState } from 'react';
import { coreRequest, coreList, coreAll } from '../api/core';
import { readUacRegistration, uacRegistrationLabels, validUacLogin, verifyUacRegistration, type UacRegistrationStatus } from '../api/employeeUac';
import { message, MutationFeedback, useMutation, type Failure } from './OperationGuard';
import { operationReceiptUploadsEnabled, operationUploadFilename } from '../api/operations';
export { isUnknown } from './OperationGuard';
import { useAuth } from '../auth/AuthProvider.jsx';
import StatefulButton from '../ui/StatefulButton.jsx';
import AuditDashboard from './AuditDashboard';
import TaskSummary from './TaskSummary';
import Table from './AdminTable';
import BrandOpenings from './BrandOpenings';
import EmployeeMemberships from './EmployeeMemberships';
import { isModule } from '../api/management';
import './admin.css';
const ActionButton = StatefulButton as React.ComponentType<any>;
type Row = Record<string, any>;
const enc = encodeURIComponent;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function matchesReceipt(row: Row, receipt: Row, idField: string) {
    return typeof receipt[idField] === 'string' && row[idField] === receipt[idField]
        && Number.isSafeInteger(receipt.revision) && Number.isSafeInteger(row.revision) && row.revision >= receipt.revision;
}
const sections: Record<string, string> = { employees: '员工管理', brands: '品牌管理', applications: '应用目录', roles: '角色模板', grants: '员工授权', audit: '操作审计', statistics: '使用统计', files: '文件访问', automation: '自动化资源', warehouse: '受控数仓' };
const entities: Record<string, {
    label: string;
    path: string;
    id: string;
    columns: [
        string,
        string
    ][];
}> = {
    employees: { label: '员工', path: '/employees', id: 'employee_id', columns: [['name', '姓名'], ['employee_id', '系统 ID'], ['status', '状态'], ['uac_registration', 'UAC 登录状态'], ['is_superadmin', '超级管理员'], ['revision', '版本']] },
    brands: { label: '品牌', path: '/admin/brands', id: 'brand_id', columns: [['name', '品牌'], ['brand_id', '品牌编号'], ['status', '状态'], ['access_epoch', '授权代次'], ['revision', '版本']] },
    applications: { label: '应用', path: '/applications', id: 'application_id', columns: [['name', '应用'], ['application_id', '应用编号'], ['module_id', '板块'], ['active', '启用'], ['actions', '操作集合'], ['revision', '版本']] },
    roles: { label: '角色模板', path: '/roles', id: 'role_id', columns: [['name', '角色'], ['role_id', '角色编号'], ['permissions', '权限'], ['revision', '版本']] }
};
function Blocked({ children }: {
    children: React.ReactNode;
}) { return <aside className="admin-blocked"><strong>待接口接入</strong><p>{children}</p></aside>; }
function PermissionPicker({ apps, value, onChange }: {
    apps: Row[];
    value: Row[];
    onChange: (value: Row[]) => void;
}) { return <fieldset><legend>应用操作权限</legend>{!apps.length && <p>请先登记应用及其操作。</p>}{apps.map(app => <div className="admin-permissions" key={app.application_id}><strong>{app.name} · {app.module_id}</strong>{app.actions.map((action: string) => { const selected = value.some(x => x.application_id === app.application_id && x.action === action); return <label key={action}><input type="checkbox" checked={selected} onChange={() => onChange(selected ? value.filter(x => !(x.application_id === app.application_id && x.action === action)) : [...value, { module_id: app.module_id, application_id: app.application_id, action }])}/>{action}</label>; })}</div>)}</fieldset>; }
function EntityManager({ kind }: {
    kind: string;
}) {
    const def = entities[kind];
    const [rows, setRows] = useState<Row[]>([]), [apps, setApps] = useState<Row[]>([]), [cursor, setCursor] = useState<string | null>(null), [loading, setLoading] = useState(false), [error, setError] = useState('');
    const [editing, setEditing] = useState<Row | null>(null);
    const [uacLogin, setUacLogin] = useState('');
    const [uacError, setUacError] = useState('');
    const [uacStatuses, setUacStatuses] = useState<Record<string, UacRegistrationStatus | null>>({});
    const [managementRow, setManagementRow] = useState<Row | null>(null);
    const [name, setName] = useState(''), [status, setStatus] = useState('ACTIVE'), [reason, setReason] = useState(''), [appId, setAppId] = useState(''), [module, setModule] = useState('P1'), [actions, setActions] = useState('view'), [permissions, setPermissions] = useState<Row[]>([]), [superadmin, setSuperadmin] = useState(false);
    const mutation = useMutation();
    const generation = useRef(0);
    async function load(next?: string, signal?: AbortSignal) {
        const current = ++generation.current;
        setLoading(true);
        setError('');
        try {
            const page: {
                items: Row[];
                next_cursor?: string | null;
            } = await coreList<Row>(def.path + (next ? '?cursor=' + enc(next) : ''), signal);
            if (current !== generation.current)
                return;
            setRows(previous => next ? [...previous, ...page.items] : page.items);
            setCursor(page.next_cursor || null);
            if (kind === 'employees') {
                if (!next) {
                    setUacStatuses({});
                }
                const states = await Promise.allSettled(page.items.map(row => readUacRegistration(row.employee_id, signal)));
                if (current !== generation.current) return;
                const values = Object.fromEntries(states.map((state, index) => [
                    page.items[index].employee_id, state.status === 'fulfilled' ? state.value : null,
                ]));
                setUacStatuses(previous => next ? { ...previous, ...values } : values);
            }
            return page.items;
        }
        catch (e) {
            if (current === generation.current && (e as Error).name !== 'AbortError') {
                setError(message(e as Failure));
                const status = (e as Failure).status;
                if (status === 401 || status === 403 || status === 404) {
                    setRows([]);
                    setCursor(null);
                    setManagementRow(null);
                    select(null);
                }
            }
            return false;
        }
        finally {
            if (current === generation.current)
                setLoading(false);
        }
    }
    useEffect(() => {
        const abort = new AbortController();
        void load(undefined, abort.signal);
        if (kind === 'roles') {
            (async () => {
                try {
                    const all = await coreAll<Row>('/applications', abort.signal);
                    if (!abort.signal.aborted)
                        setApps(all);
                }
                catch (e) {
                    if (!abort.signal.aborted)
                        setError(message(e as Failure));
                }
            })();
        }
        return () => { abort.abort(); generation.current++; };
    }, [kind]);
    function select(row: Row | null) { setEditing(row); setUacLogin(''); setUacError(''); setName(row?.name || ''); setStatus(row?.status || (row?.active === false ? 'INACTIVE' : 'ACTIVE')); setReason(''); setAppId(row?.application_id || ''); setModule(row?.module_id || 'P1'); setActions((row?.actions || ['view']).join(', ')); setPermissions(row?.permissions || []); setSuperadmin(!!row?.is_superadmin); }
    async function verifySaved(receipt: Row, includesUac = false) {
        if (includesUac && (typeof receipt.employee_id !== 'string' || !idPattern.test(receipt.employee_id))) {
            throw new Error('READBACK_MISMATCH');
        }
        const registration = includesUac ? await verifyUacRegistration(receipt.employee_id) : undefined;
        const firstPage = await load();
        if (!firstPage) throw new Error('READBACK_FAILED');
        const matches = (row: Row) => matchesReceipt(row, receipt, def.id);
        const saved = firstPage.find(matches) ?? (await coreAll<Row>(def.path)).find(matches);
        if (!saved) throw new Error('READBACK_MISMATCH');
        if (registration && !firstPage.some(matches)) {
            setUacStatuses(previous => ({ ...previous, [saved.employee_id]: registration }));
        }
        select(registration ? saved : null);
    }
    const registration = editing ? uacStatuses[editing.employee_id] : undefined;
    const canRegister = !loading && editing?.status === 'ACTIVE' && registration === 'UNREGISTERED'
        && rows.some(row => row.employee_id === editing.employee_id && row.revision === editing.revision);
    function registrationLabel(employeeId: string) {
        const value = uacStatuses[employeeId];
        return value ? uacRegistrationLabels[value] : loading ? '读取中…' : '状态暂不可用';
    }
    function checkUacLogin() {
        const valid = validUacLogin(uacLogin);
        setUacError(valid ? '' : '请填写员工实际的小写 UAC 登录名，前后不要加空格，最多 256 字节。');
        return valid;
    }
    async function registerLogin() {
        if (!editing || !canRegister || !reason.trim() || !checkUacLogin()) return;
        const employeeId = editing.employee_id;
        await mutation.run('employee-uac', `/employees/${enc(employeeId)}`, 'PATCH',
            { uac_login: uacLogin, expected_revision: editing.revision, reason }, async receipt => {
                if (receipt.employee_id !== employeeId) throw new Error('READBACK_MISMATCH');
                await verifySaved(receipt, true);
            });
    }
    async function save(event: React.FormEvent) {
        event.preventDefault();
        let body: Row = { name: name.trim() };
        const withUac = kind === 'employees' && !editing && uacLogin !== '';
        if (withUac) {
            if (!checkUacLogin()) return;
            body.uac_login = uacLogin;
        }
        const target = editing ? `${kind === 'brands' ? '/brands' : def.path}/${enc(editing[def.id])}` : kind === 'brands' ? '/brands' : def.path;
        if (kind === 'applications') {
            const list = [...new Set(actions.split(/[,，\s]+/).filter(Boolean))];
            if (!list.length || list.some(x => !idPattern.test(x)) || (!editing && !idPattern.test(appId))) {
                setError('请填写合法的应用编号和至少一个操作编号。');
                return;
            }
            body = { ...body, actions: list, ...(editing ? { active: status === 'ACTIVE' } : { application_id: appId, module_id: module }) };
        }
        else if (kind === 'roles') {
            if (!permissions.length) {
                setError('请选择至少一个应用操作。');
                return;
            }
            body.permissions = permissions;
        }
        else if (editing)
            body.status = status;
        if (editing) {
            body.expected_revision = editing.revision;
            body.reason = reason;
        }
        await mutation.run(withUac ? 'employee-uac' : kind as 'employees' | 'brands' | 'applications' | 'roles',
            target, editing ? 'PATCH' : 'POST', body, receipt => verifySaved(receipt, withUac));
    }
    const managementAction = kind === 'brands' ? '查看应用开通' : kind === 'employees' ? '查看成员关系' : '';
    return <><div className="admin-toolbar"><button onClick={() => void load()} disabled={loading || mutation.busy}>重新读取列表</button><button onClick={() => select(null)} disabled={mutation.busy || mutation.unknown}>新增{def.label}</button></div>{error && <p role="alert">{error}</p>}{loading && <p role="status">正在读取…</p>}
 {(!error && !loading || rows.length > 0) && <Table rows={rows} columns={def.columns} renderCell={(key,row)=>kind === 'brands' && key === 'brand_id' ?
   <details className="admin-record-id"><summary>查看编号</summary><code>{row.brand_id}</code></details> :
   key === 'uac_registration' ? registrationLabel(row.employee_id) : undefined} actions={row => <>
     <button disabled={mutation.busy || mutation.unknown} onClick={() => select(row)}>编辑 {row.name}</button>
     {managementAction && !error && <button type="button" aria-expanded={managementRow?.[def.id] === row[def.id]}
         onClick={() => setManagementRow(previous => previous?.[def.id] === row[def.id] ? null : row)}>{managementAction} {row.name}</button>}
 </>}/>}{cursor && <button disabled={loading} onClick={() => void load(cursor)}>加载下一页</button>}
 {managementRow && <div>
     <button type="button" onClick={() => setManagementRow(null)}>关闭查询</button>
     {kind === 'brands' && <BrandOpenings brand={{ brand_id: managementRow.brand_id, name: managementRow.name }}/>}
     {kind === 'employees' && <EmployeeMemberships key={managementRow.employee_id} employee={{ employee_id: managementRow.employee_id, name: managementRow.name, status: managementRow.status }} mutation={mutation}/>}
 </div>}
 <form className="admin-form" onSubmit={save}><h3>{editing ? '编辑' : '新增'}{def.label}{editing && ` · 版本 ${editing.revision}`}</h3><fieldset disabled={mutation.busy || mutation.unknown}><label>名称<input required maxLength={200} value={name} onChange={e => setName(e.target.value)}/></label>
 {kind === 'employees' && editing && <>
   <label>系统 ID<input readOnly value={editing.employee_id}/></label>
   <p>UAC 登录状态 · {registrationLabel(editing.employee_id)}</p>
   {registration === 'PENDING' && <p>请由员工本人从 Portal 发起公司登录。</p>}
   {registration === 'UNREGISTERED' && editing.status !== 'ACTIVE' && <p>员工启用后可登记登录名。</p>}
 </>}
 {kind === 'employees' && (!editing || canRegister) && <>
   <label>UAC 登录名<input value={uacLogin} maxLength={256} autoComplete="off" autoCapitalize="none" spellCheck={false}
       aria-describedby="employee-uac-hint" aria-invalid={!!uacError}
       onKeyDown={e => { if (editing && e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void registerLogin(); } }}
       onChange={e => { setUacLogin(e.target.value); setUacError(''); }}/></label>
   <small id="employee-uac-hint">{editing ? '填写员工实际在公司登录时使用的小写账号。' : '可选。填写实际的小写公司登录名，创建时一并登记。'}</small>
   {uacError && <p role="alert">{uacError}</p>}
 </>}
 {kind === 'applications' && <><label>应用编号<input required disabled={!!editing} value={appId} onChange={e => setAppId(e.target.value)} maxLength={128}/></label><label>板块<select disabled={!!editing} value={module} onChange={e => setModule(e.target.value)}>{['P1', 'P2', 'P3', 'P4'].map(x => <option key={x}>{x}</option>)}</select></label><label>操作编号（逗号分隔）<input required value={actions} onChange={e => setActions(e.target.value)}/></label></>}
 {kind === 'roles' && <PermissionPicker apps={apps} value={permissions} onChange={setPermissions}/>}
 {editing && kind !== 'roles' && <label>状态<select value={status} onChange={e => setStatus(e.target.value)}><option value="ACTIVE">启用</option><option value="INACTIVE">停用</option></select></label>}{editing && <label>变更原因<textarea required maxLength={500} value={reason} onChange={e => setReason(e.target.value)}/></label>}
 {kind === 'brands' && !editing && <p>新品牌创建为停用状态，后续编辑启用。</p>}
 <ActionButton type="submit" busy={mutation.busy} disabled={mutation.unknown}>保存{def.label}</ActionButton>
 {kind === 'employees' && canRegister && <button type="button" disabled={!uacLogin || !reason.trim()} onClick={() => void registerLogin()}>保存登录名</button>}
 {kind === 'employees' && editing && <div className="admin-super"><label><input type="checkbox" checked={superadmin} onChange={e => setSuperadmin(e.target.checked)}/>超级管理员权限</label><button type="button" disabled={!reason.trim() || superadmin === editing.is_superadmin} onClick={() => void mutation.run('employees', `/employees/${enc(editing.employee_id)}/superadmin`, 'PUT', { enabled: superadmin, expected_revision: editing.revision, reason }, verifySaved)}>确认变更管理员权限</button></div>}
 </fieldset></form>
 </>;
}
function Grants() {
    const [employees, setEmployees] = useState<Row[]>([]), [brands, setBrands] = useState<Row[]>([]), [apps, setApps] = useState<Row[]>([]), [roles, setRoles] = useState<Row[]>([]), [rows, setRows] = useState<Row[]>([]);
    const [employee, setEmployee] = useState(''), [brand, setBrand] = useState(''), [app, setApp] = useState(''), [role, setRole] = useState(''), [selected, setSelected] = useState<string[]>([]), [reason, setReason] = useState(''), [expires, setExpires] = useState(''), [error, setError] = useState(''), [loading, setLoading] = useState(false);
    const mutation = useMutation();
    const [verifiedMembershipScope, setVerifiedMembershipScope] = useState('');
    const onMembershipReadiness = useCallback((scope: string, ready: boolean) => {
        setVerifiedMembershipScope(ready ? scope : '');
    }, []);
    const request = useRef<AbortController | null>(null);
    async function all(path: string, signal?: AbortSignal) { return coreAll<Row>(path, signal); }
    useEffect(() => {
        const abort = new AbortController();
        Promise.all(['/employees', '/admin/brands', '/applications', '/roles'].map(x => all(x, abort.signal))).then(([e, b, a, r]) => {
            if (!abort.signal.aborted) {
                setEmployees(e);
                setBrands(b);
                setApps(a);
                setRoles(r);
            }
        }).catch(e => {
            if (!abort.signal.aborted)
                setError(message(e));
        });
        return () => abort.abort();
    }, []);
    async function load() {
        request.current?.abort();
        const { signal } = request.current = new AbortController();
        if (!employee || !brand) {
            setRows([]);
            setLoading(false);
            return;
        }
        setError('');
        setLoading(true);
        try {
            const data = await all(`/employees/${enc(employee)}/grants?brand_id=${enc(brand)}`, signal);
            if (signal.aborted) return false;
            setRows(data);
            return data;
        }
        catch (e) {
            if (!signal.aborted && (e as Error).name !== 'AbortError') {
                setError(message(e as Failure));
                if ([401, 403, 404].includes((e as Failure).status ?? 0)) setRows([]);
            }
            return false;
        }
        finally {
            if (!signal.aborted)
                setLoading(false);
        }
    }
    useEffect(() => { void load(); return () => request.current?.abort(); }, [employee, brand]);
    const application = apps.find(x => x.application_id === app);
    const emp = employees.find(x => x.employee_id === employee);
    const selectedBrand = brands.find(x => x.brand_id === brand);
    const moduleId = isModule(application?.module_id) ? application.module_id : undefined;
    const membershipReady = !!moduleId && verifiedMembershipScope === JSON.stringify([employee, brand, moduleId]);
    async function refresh(receipt: Row) {
        setEmployees(await all('/employees'));
        const grants = await load();
        if (!grants || !grants.some(row => matchesReceipt(row, receipt, 'grant_id') && row.employee_id === employee && row.brand_id === brand)) {
            throw new Error('READBACK_MISMATCH');
        }
    }
    return <><p>为员工选择品牌和应用。先补齐品牌及对应板块的成员关系，再保存个人授权。</p><div className="admin-form"><label>员工<select value={employee} onChange={e => { setRows([]); setError(''); setVerifiedMembershipScope(''); setEmployee(e.target.value); }} disabled={mutation.busy || mutation.unknown}><option value="">选择员工</option>{employees.map(x => <option key={x.employee_id} value={x.employee_id}>{x.name}</option>)}</select></label><label>品牌<select value={brand} onChange={e => { setRows([]); setError(''); setVerifiedMembershipScope(''); setBrand(e.target.value); }} disabled={mutation.busy || mutation.unknown}><option value="">选择品牌</option>{brands.map(x => <option key={x.brand_id} value={x.brand_id}>{x.name} · {x.status}</option>)}</select></label><label>应用<select disabled={mutation.busy || mutation.unknown} value={app} onChange={e => { setVerifiedMembershipScope(''); setApp(e.target.value); setSelected([]); setRole(''); }}><option value="">选择应用</option>{apps.map(x => <option key={x.application_id} value={x.application_id}>{x.name} · {x.module_id}</option>)}</select></label><button onClick={() => void load()} disabled={!employee || !brand || loading}>重新读取授权</button></div>{error && <p role="alert">{error}</p>}{loading && <p role="status">读取授权中…</p>}<Table rows={rows} columns={[['grant_id', '授权编号'], ['application_id', '应用'], ['role_id', '角色'], ['actions', '个人操作'], ['status', '状态'], ['expires_at', '有效期'], ['reason', '原因']]} actions={row => <button disabled={row.status !== 'ACTIVE' || !reason.trim() || mutation.busy || mutation.unknown} onClick={() => void mutation.run('grants', `/employees/${enc(employee)}/grants/${enc(row.grant_id)}/revoke`, 'POST', { brand_id: brand, expected_revision: row.revision, reason }, refresh)}>撤销授权</button>}/>
 {emp && selectedBrand && moduleId && <EmployeeMemberships
      key={JSON.stringify([employee, brand, app])}
      employee={{ employee_id: employee, name: emp.name, status: emp.status }}
      selectedBrand={{ brand_id: brand, name: selectedBrand.name, status: selectedBrand.status }}
      moduleId={moduleId} mutation={mutation} onReadiness={onMembershipReadiness} />}
 <form className="admin-form" onSubmit={e => {
            e.preventDefault();
            if (!emp || !application || !membershipReady || (!role && !selected.length))
                return;
            void mutation.run('grants', `/employees/${enc(employee)}/grants`, 'POST', { brand_id: brand, module_id: application.module_id, application_id: app, role_id: role || null, actions: role ? [] : selected, expires_at: expires ? new Date(expires).toISOString() : null, expected_revision: emp.revision, reason }, async receipt => { await refresh(receipt); setReason(''); });
        }}><h3>新增个人授权</h3><fieldset disabled={mutation.busy || mutation.unknown}><label>角色模板<select value={role} onChange={e => setRole(e.target.value)}><option value="">直接选择操作</option>{roles.filter(x => x.permissions.some((p: Row) => p.application_id === app)).map(x => <option key={x.role_id} value={x.role_id}>{x.name}</option>)}</select></label>{!role && application && <fieldset><legend>操作</legend>{application.actions.map((action: string) => <label key={action}><input type="checkbox" checked={selected.includes(action)} onChange={() => setSelected(selected.includes(action) ? selected.filter(x => x !== action) : [...selected, action])}/>{action}</label>)}</fieldset>}<label>到期时间（留空为无到期时间）<input type="datetime-local" value={expires} onChange={e => setExpires(e.target.value)}/></label><label>授权或撤销原因<textarea required maxLength={500} value={reason} onChange={e => setReason(e.target.value)}/></label><ActionButton type="submit" busy={mutation.busy} disabled={!employee || !brand || !application || !membershipReady || (!role && !selected.length)}>保存个人授权</ActionButton></fieldset></form></>;
}
function UsageStatistics() {
    const [rows, setRows] = useState<Row[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const request = useRef<AbortController | null>(null);
    async function load() {
        request.current?.abort();
        const { signal } = request.current = new AbortController();
        setRows([]);
        setLoading(true);
        setError('');
        try {
            const page = await coreRequest<{items: Row[]}>('/statistics/usage', { signal });
            if (!signal.aborted) setRows(page.items);
        } catch (error) {
            if (!signal.aborted) setError(message(error as Failure));
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }
    useEffect(() => { void load(); return () => request.current?.abort(); }, []);
    return <>
      <TaskSummary />
      <p>页面访问、管理操作与业务事件分类展示；事件数不等于任务成功数。当前接口不提供日期趋势或工时。</p>
      {error && <p role="alert">{error}</p>}
      {loading && <p role="status">正在查询…</p>}
      <Table rows={rows} columns={[['category','事件分类'],['actor_id','员工'],['brand_id','品牌'],['application_id','应用'],['status','结果'],['count','数量']]}/>
      <button disabled={loading} onClick={() => void load()}>刷新统计</button>
    </>;
}
function FileUpload({ onUploaded }: {
    onUploaded: (metadata: Row) => void;
}) {
    const [brands, setBrands] = useState<Row[]>([]), [apps, setApps] = useState<Row[]>([]), [brand, setBrand] = useState(''), [app, setApp] = useState(''), [task, setTask] = useState(''), [previous, setPrevious] = useState(''), [file, setFile] = useState<File | null>(null), [error, setError] = useState('');
    const fileInput = useRef<HTMLInputElement>(null);
    const uploadScope = useRef(0);
    useEffect(() => () => { uploadScope.current++; }, []);
    const mutation = useMutation();
    useEffect(() => { const abort = new AbortController(); Promise.all([coreAll<Row>('/admin/brands', abort.signal), coreAll<Row>('/applications', abort.signal)]).then(([b, a]) => { if (!abort.signal.aborted) {
        setBrands(b);
        setApps(a);
    } }).catch(e => { if (!abort.signal.aborted)
        setError(message(e)); }); return () => abort.abort(); }, []);
    async function upload(event: React.FormEvent) {
        event.preventDefault();
        if (mutation.busy || mutation.unknown) return;
        setError('');
        const application = apps.find(row => row.application_id === app && row.active && row.actions.includes('file.upload'));
        if (!file || !idPattern.test(brand) || !brands.some(row => row.brand_id === brand && row.status === 'ACTIVE')
            || !idPattern.test(app) || !application || !['P1', 'P2', 'P3', 'P4'].includes(application.module_id)) {
            setError('请选择已启用的品牌、支持文件上传的应用和文件。');
            return;
        }
        if (!file.name.trim() || Array.from(file.name).length > 255 || /[\\/\r\n\0]/.test(file.name) || ['.', '..'].includes(file.name)) {
            setError('文件名须在 255 个字符以内，并且符合 Core 文件名要求。');
            return;
        }
        if ([task, previous].some(value => value && !idPattern.test(value))) {
            setError('请检查关联任务编号和上一文件编号。');
            return;
        }
        const scope = uploadScope.current;
        try {
            const body = new FormData();
            // Core preauthorizes the upload before reading the file part.
            body.append('brand_id', brand);
            body.append('module_id', application.module_id);
            body.append('application_id', app);
            if (task) body.append('task_id', task);
            if (previous) body.append('previous_file_id', previous);
            if (operationReceiptUploadsEnabled()) body.append('file', file, operationUploadFilename(file.name));
            else body.append('file', file);
            await mutation.run('file-upload', '/files', 'POST', body, async (metadata: Row) => {
                setError('');
                try {
                    if (!metadata || typeof metadata.file_id !== 'string' || !idPattern.test(metadata.file_id) || metadata.brand_id !== brand) {
                        throw new Error('上传回执缺少匹配的文件或品牌编号。');
                    }
                    const verified = await coreRequest<Row>(`/files/${enc(metadata.file_id)}/metadata?brand_id=${enc(brand)}`);
                    if (!verified || verified.file_id !== metadata.file_id || verified.brand_id !== brand || verified.version !== metadata.version || verified.sha256 !== metadata.sha256) {
                        throw new Error('读取的文件元数据与上传回执不匹配。');
                    }
                    if (scope !== uploadScope.current) return;
                    onUploaded(verified);
                    setFile(null);
                    if (fileInput.current) fileInput.current.value = '';
                } catch (failure) {
                    setError(message(failure as Failure));
                    throw failure;
                }
            });
        }
        catch (e) {
            setError(message(e as Failure));
        }
    }
    return <form className="admin-form" onSubmit={upload}>
        <h3>上传文件或证据新版本</h3>
        <p>当前使用 Core 本地文件适配器，文件容量由服务端校验。填写上一文件编号会创建新版本。</p>
        <fieldset disabled={mutation.busy || mutation.unknown}>
            <label>所属品牌<select required value={brand} onChange={e => setBrand(e.target.value)}>
                <option value="">选择品牌</option>
                {brands.filter(b => b.status === 'ACTIVE').map(b => <option key={b.brand_id} value={b.brand_id}>{b.name}</option>)}
            </select></label>
            <label>所属应用<select required value={app} onChange={e => setApp(e.target.value)}>
                <option value="">选择应用</option>
                {apps.filter(a => a.active && a.actions.includes('file.upload')).map(a => <option key={a.application_id} value={a.application_id}>{a.name} · {a.module_id}</option>)}
            </select></label>
            <label>关联任务编号（可选）<input maxLength={128} value={task} onChange={e => setTask(e.target.value)}/></label>
            <label>上一文件编号（仅新增版本时填写）<input maxLength={128} value={previous} onChange={e => setPrevious(e.target.value)}/></label>
            <label>文件<input ref={fileInput} required type="file" onChange={e => setFile(e.target.files?.[0] || null)}/></label>
            <ActionButton type="submit" busy={mutation.busy} disabled={!file || !brand || !app || mutation.unknown}>上传并读取文件元数据</ActionButton>
        </fieldset>
        {error && <p role="alert">{error}</p>}
    </form>;
}
function Lookup({ kind }: {
    kind: string;
}) {
    const [id, setId] = useState(''), [brand, setBrand] = useState(''), [type, setType] = useState('resources'), [result, setResult] = useState<Row | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [reason, setReason] = useState('');
    const generation = useRef(0);
    const lookupRequest = useRef<AbortController | null>(null);
    const mutation = useMutation();
    const [download, setDownload] = useState<{ fileId: string; brandId: string; authorizationId: string; expiresAt: number } | null>(null);
    const [downloadExpired, setDownloadExpired] = useState(false);
    const [downloadError, setDownloadError] = useState('');
    function invalidateLookup() {
        generation.current++;
        lookupRequest.current?.abort();
    }
    useEffect(() => () => invalidateLookup(), []);
    useEffect(() => {
        if (!download) return;
        const checkExpiry = () => { if (Date.now() >= download.expiresAt) setDownloadExpired(true); };
        checkExpiry();
        const timer = window.setTimeout(checkExpiry, Math.min(2_147_483_647, Math.max(0, download.expiresAt - Date.now())));
        document.addEventListener('visibilitychange', checkExpiry);
        return () => {
            window.clearTimeout(timer);
            document.removeEventListener('visibilitychange', checkExpiry);
        };
    }, [download]);
    function clearDownload() {
        setDownload(null);
        setDownloadExpired(false);
        setDownloadError('');
    }
    async function lookup(e: React.FormEvent) {
        e.preventDefault();
        if (mutation.busy) return;
        if (!idPattern.test(id) || ((kind !== 'automation' || type === 'executions') && !idPattern.test(brand))) {
            setError('请填写合法的对象与品牌编号。');
            return;
        }
        invalidateLookup();
        const v = generation.current;
        const { signal } = lookupRequest.current = new AbortController();
        setBusy(true);
        setError('');
        setResult(null);
        clearDownload();
        try {
            const path = kind === 'files' ? `/files/${enc(id)}/metadata?brand_id=${enc(brand)}` : kind === 'warehouse' ? `/warehouse/write-requests/${enc(id)}?brand_id=${enc(brand)}` : `/automation/${type}/${enc(id)}${type === 'executions' ? '?brand_id=' + enc(brand) : ''}`;
            const data = await coreRequest<Row>(path, { signal });
            if (kind === 'files' && (!data || data.file_id !== id || data.brand_id !== brand)) {
                throw new Error('读取的文件元数据与查询条件不匹配。');
            }
            if (v === generation.current)
                setResult(data);
        }
        catch (e) {
            if (v === generation.current)
                setError(message(e as Failure));
        }
        finally {
            if (v === generation.current)
                setBusy(false);
        }
    }
    const currentDownload = download && download.fileId === result?.file_id && download.brandId === result.brand_id ? download : null;
    const expired = !!currentDownload && (downloadExpired || Date.now() >= currentDownload.expiresAt);
    function requestDownload() {
        if (!result || result.file_id !== id || result.brand_id !== brand || mutation.busy || mutation.unknown
            || (currentDownload && !expired) || !reason.trim()) return;
        clearDownload();
        const scope = generation.current;
        void mutation.run('download-authorization', `/files/${enc(id)}/access-authorizations`, 'POST', { brand_id: brand, operation: 'DOWNLOAD', reason: reason.trim() }, (auth: Row) => {
            const expiresAt = typeof auth?.expires_at === 'string' ? Date.parse(auth.expires_at) : NaN;
            if (auth?.file_id !== id || typeof auth.authorization_id !== 'string' || !idPattern.test(auth.authorization_id) || !Number.isFinite(expiresAt)) {
                setDownloadError('下载授权回执缺少匹配的文件编号、授权编号或到期时间，请核对请求结果。');
                throw new Error('INVALID_DOWNLOAD_RECEIPT');
            }
            if (scope !== generation.current) return;
            setDownload({ fileId: id, brandId: brand, authorizationId: auth.authorization_id, expiresAt });
            setDownloadExpired(Date.now() >= expiresAt);
        });
    }
    const flattened = result ? Object.entries(result).flatMap(([key, value]) => value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).map(([k, v]) => ({ field: key + '.' + k, value: v })) : [{ field: key, value }]) : [];
    return <>
        {kind === 'files' && <FileUpload onUploaded={metadata => {
            invalidateLookup();
            setBusy(false);
            setError('');
            setId(metadata.file_id);
            setBrand(metadata.brand_id);
            setResult(metadata);
            clearDownload();
        }}/>}
        <Blocked>{kind === 'files' ? '可用业务记录提供的文件编号查询文件及申请下载。' : kind === 'warehouse' ? '数据集列表、字段描述及管理读取契约未就绪，不提供任意SQL或猜测字段的查询；当前仅支持已知入仓批次状态回读。' : '资源与执行列表接口未就绪；当前可按已有编号查询。执行完成不等于业务成功，取消不等于清理完成。'}</Blocked>
        <form className="admin-form" onSubmit={lookup}>
            {kind === 'automation' && <label>查询对象<select value={type} onChange={e => { invalidateLookup(); setBusy(false); setType(e.target.value); setResult(null); }}>
                <option value="resources">资源</option><option value="executions">执行</option>
            </select></label>}
            <label>{kind === 'files' ? '文件编号' : kind === 'warehouse' ? '入仓操作编号' : '对象编号'}
                <input required disabled={mutation.busy} maxLength={128} value={id} onChange={e => { invalidateLookup(); setBusy(false); setId(e.target.value); setResult(null); clearDownload(); }}/>
            </label>
            {(kind !== 'automation' || type === 'executions') && <label>品牌编号<input required disabled={mutation.busy} maxLength={128} value={brand} onChange={e => { invalidateLookup(); setBusy(false); setBrand(e.target.value); setResult(null); clearDownload(); }}/></label>}
            <ActionButton type="submit" busy={busy} disabled={mutation.busy}>查询详情</ActionButton>
        </form>
        {error && <p role="alert">{error}</p>}
        {result && <Table rows={flattened} columns={[['field', '字段'], ['value', '内容']]}/>}
        {kind === 'files' && result && <div className="admin-form">
            <label>下载原因<input required maxLength={500} value={reason} onChange={e => setReason(e.target.value)}/></label>
            <ActionButton busy={mutation.busy} disabled={!reason.trim() || mutation.unknown || (!!currentDownload && !expired)} onClick={requestDownload}>
                {expired ? '重新申请下载授权' : '申请下载授权'}
            </ActionButton>
            {expired && <p role="status">下载授权已过期，请重新申请后下载。</p>}
            {currentDownload && !expired && <>
                <p>授权到期时间 <time dateTime={new Date(currentDownload.expiresAt).toISOString()}>{new Date(currentDownload.expiresAt).toLocaleString('zh-CN')}</time>。下载时 Core 会再次检查权限。</p>
                <a href={`/api/core/v1/files/${enc(currentDownload.fileId)}/content?brand_id=${enc(currentDownload.brandId)}&authorization_id=${enc(currentDownload.authorizationId)}`} onClick={event => {
                    if (Date.now() >= currentDownload.expiresAt) { event.preventDefault(); setDownloadExpired(true); }
                }}>下载已授权文件</a>
            </>}
            {downloadError && <p role="alert">{downloadError}</p>}
        </div>}
    </>;
}
export default function AdminPage({ section, showHeading=true }: {
    section: string;
    showHeading?: boolean;
}) {
    const { user } = useAuth() as {
        user: Row | null;
    };
    if (!user?.is_superadmin)
        return <section className="admin-page"><h2>系统管理</h2><p role="alert">当前账号无管理权限。服务端仍会逐次验证访问权限。</p></section>;
    const valid = section in sections;
    return <section className="admin-page">{showHeading && <header><h1>{sections[section] || '系统管理'}</h1></header>}<MutationFeedback/>{!valid ? <p>请选择管理菜单。</p> : entities[section] ? <EntityManager key={JSON.stringify([user.employee_id, section])} kind={section}/> : section === 'grants' ? <Grants key={user.employee_id} /> : section === 'audit' ? <AuditDashboard key={user.employee_id}/> : section === 'statistics' ? <UsageStatistics key={user.employee_id}/> : <Lookup key={section} kind={section}/>}</section>;
}
