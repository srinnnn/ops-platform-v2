import GrantBatch from './GrantBatch';
import DetailDrawer from './DetailDrawer';
import EmployeeAccessDetail from './EmployeeAccessDetail';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { coreRequest, coreList, coreAll } from '../api/core';
import { readUacRegistration, uacRegistrationLabels, validUacLogin, verifyUacRegistration, type UacRegistration } from '../api/employeeUac';
import { message, MutationFeedback, useMutation, type Failure } from './OperationGuard';
import { operationReceiptUploadsEnabled, operationUploadFilename } from '../api/operations';
export { isUnknown } from './OperationGuard';
import { useAuth } from '../auth/AuthProvider.jsx';
import StatefulButton from '../ui/StatefulButton.jsx';
import AuditDashboard from './AuditDashboard';
import {auditAction, auditResult} from './auditLabels';
import AdminAreaOverview, {AdminAreaNotes} from './AdminAreaOverview';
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
function BrandProfile({ brand }: { brand: Row }) {
    const [revision, setRevision] = useState('读取中…');
    useEffect(() => {
        const controller = new AbortController();
        coreRequest<{brand_id: string; authorization_revision: number}>(
            '/me/permissions?brand_id=' + enc(brand.brand_id), { signal: controller.signal }
        ).then(result => {
            if (!controller.signal.aborted) setRevision(result?.brand_id === brand.brand_id && Number.isSafeInteger(result.authorization_revision)
                ? String(result.authorization_revision) : '暂无');
        }).catch(() => { if (!controller.signal.aborted) setRevision('无法读取'); });
        return () => controller.abort();
    }, [brand.brand_id]);
    const fields = [
        ['品牌编号', brand.brand_id], ['官方名称', brand.official_name || '未填写'],
        ['品牌别名', brand.aliases?.join('、') || '未填写'], ['品牌状态', brand.status === 'ACTIVE' ? '已启用' : '已停用'],
        ['核验状态', brand.verification_status === 'VERIFIED' ? '已核验' : '待核验'],
        ['资料版本', brand.revision], ['授权代次', brand.access_epoch], ['当前账号授权版本', revision],
    ];
    return <section className="admin-form" aria-label="品牌资料"><h3>{brand.display_name || brand.name} · 品牌资料</h3>
        <dl className="admin-brand-facts">{fields.map(([label, value]) => <div key={label}>
            <dt>{label}</dt><dd>{value ?? '暂无'}</dd></div>)}</dl></section>;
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
    employees: { label: '员工', path: '/employees', id: 'employee_id', columns: [['name', '姓名'], ['work_id', '工号 ID'], ['uac_id', 'UAC 回传 ID'], ['status', '状态'], ['uac_registration', 'UAC 登录状态'], ['is_superadmin', '超级管理员'], ['revision', '版本']] },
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
const employeeOverviewColumns: [string, string][] = [
    ['name', '员工'], ['work_id', '工号 ID'], ['uac_id', 'UAC 回传 ID'], ['status', '账号状态'], ['is_superadmin', '角色'],
    ['brand_access', '品牌授权'], ['module_access', '模块授权'], ['last_activity', '最后活动'],
];
const unfilteredDirectory = {query: '', status: '', role: ''};

function EntityManager({ kind, areaPresentation }: {
    kind: string; areaPresentation?: boolean;
}) {
    const def = entities[kind];
    const employeeDirectory = kind === 'employees' && areaPresentation;
    const [rows, setRows] = useState<Row[]>([]), [apps, setApps] = useState<Row[]>([]), [cursor, setCursor] = useState<string | null>(null), [loading, setLoading] = useState(false), [error, setError] = useState('');
    const [editing, setEditing] = useState<Row | null>(null);
    const [editorTrigger, setEditorTrigger] = useState<HTMLButtonElement | null>(null);
    const [uacLogin, setUacLogin] = useState('');
    const [uacError, setUacError] = useState('');
    const [registrations, setRegistrations] = useState<Record<string, UacRegistration | null>>({});
    const [managementRow, setManagementRow] = useState<Row | null>(null);
    const [detail,setDetail]=useState<{row:Row;button:HTMLButtonElement}>();
    const [directoryFilters, setDirectoryFilters] = useState(unfilteredDirectory);
    const [directoryRead, setDirectoryRead] = useState(false);
    const [name, setName] = useState(''), [status, setStatus] = useState('ACTIVE'), [reason, setReason] = useState(''), [appId, setAppId] = useState(''), [module, setModule] = useState('P1'), [actions, setActions] = useState('view'), [permissions, setPermissions] = useState<Row[]>([]), [superadmin, setSuperadmin] = useState(false);
    const mutation = useMutation();
    const generation = useRef(0);
    const editorInput = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => {
        if (editorTrigger) editorInput.current?.focus();
    }, [editorTrigger]);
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
                setDirectoryRead(true);
                if (!next) {
                    setRegistrations({});
                }
                const states = await Promise.allSettled(page.items.map(row => readUacRegistration(row.employee_id, signal)));
                if (current !== generation.current) return;
                const values = Object.fromEntries(states.map((state, index) => [
                    page.items[index].employee_id, state.status === 'fulfilled' ? state.value : null,
                ]));
                setRegistrations(previous => next ? { ...previous, ...values } : values);
            }
            return page.items;
        }
        catch (e) {
            if (current === generation.current && (e as Error).name !== 'AbortError') {
                setError(message(e as Failure));
                const status = (e as Failure).status;
                if (status === 401 || status === 403 || status === 404) {
                    setDirectoryRead(false);
                    setRegistrations({});
                    setRows([]);
                    setCursor(null);
                    setManagementRow(null);
                    setEditorTrigger(null);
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
            setRegistrations(previous => ({ ...previous, [saved.employee_id]: registration }));
        }
        select(registration ? saved : null);
    }
    const registration = editing ? registrations[editing.employee_id]?.status : undefined;
    function displayId(employeeId: string, key: 'uac_id' | 'work_id') {
        const record = registrations[employeeId];
        if (!record) return loading ? '读取中…' : '暂时无法读取';
        if (record[key]) return record[key];
        if (record.status === 'UNREGISTERED') return '未登记';
        if (key === 'uac_id' && record.status === 'PENDING') return '待首次登录';
        return '暂未获取';
    }
    const canRegister = !loading && editing?.status === 'ACTIVE' && registration === 'UNREGISTERED'
        && rows.some(row => row.employee_id === editing.employee_id && row.revision === editing.revision);
    function registrationLabel(employeeId: string) {
        const value = registrations[employeeId];
        return value ? uacRegistrationLabels[value.status] : loading ? '读取中…' : '状态暂不可用';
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
    const directoryComplete = directoryRead && !cursor && !error && !loading;
    const keyword = directoryFilters.query.trim().toLowerCase();
    const listedRows = employeeDirectory ? rows.filter(row =>
        (!keyword || [row.name, registrations[row.employee_id]?.work_id, registrations[row.employee_id]?.uac_id].some(value => typeof value === 'string' && value.toLowerCase().includes(keyword))) &&
        (!directoryFilters.status || row.status === directoryFilters.status) &&
        (!directoryFilters.role || (directoryFilters.role === 'admin' ? row.is_superadmin === true : row.is_superadmin === false))
    ) : rows;
    function beginEdit(row: Row | null, trigger: HTMLButtonElement) {
        select(row);
        if (!employeeDirectory) return;
        if (editorTrigger === trigger) editorInput.current?.focus();
        else setEditorTrigger(trigger);
    }
    function cancelEdit() {
        setEditorTrigger(null);
        select(null);
        if (editorTrigger?.isConnected) editorTrigger.focus();
    }
    const refresh = <button onClick={() => void load()} disabled={loading || mutation.busy}>重新读取列表</button>;
    const add = <button className={employeeDirectory ? 'area-demo-primary' : undefined} onClick={event => beginEdit(null, event.currentTarget)}
        disabled={mutation.busy || mutation.unknown}>{employeeDirectory && <span aria-hidden="true">＋ </span>}新增{def.label}</button>;
    return <>{employeeDirectory ? <>
      <AdminAreaOverview title="员工账号概况" source="以 Core 员工主数据为准" metrics={[
        ['员工账号', directoryComplete ? rows.length : null, cursor ? '加载完整目录后统计' : '当前账号目录'],
        ['有效账号', directoryComplete ? rows.filter(row => row.status === 'ACTIVE').length : null, '按账号状态统计'],
        ['已授权员工', null, '授权范围可按员工查询'], ['待处理授权', null, '暂无独立统计来源'],
      ]} notesTitle="权限管理原则" notesSource="现有权限模型" notes={[
        ['员工账号由管理员预先开通', '员工本人通过公司统一登录绑定预登记账号。'],
        ['按品牌和业务模块授权', '品牌成员关系与 P1–P4 模块权限分别管理。'],
        ['权限变更保留审计', '沿用 Core 管理接口的鉴权、操作回执和权限读回。'],
      ]}/>
      <div className="area-demo-directory"><h2>员工账号目录</h2></div>
      <div className="area-demo-filters" aria-label="筛选员工账号">
        <label>姓名、工号 ID 或 UAC 回传 ID<input type="search" value={directoryFilters.query} onChange={event =>
            setDirectoryFilters({...directoryFilters, query: event.target.value})}/></label>
        <label>账号状态<select value={directoryFilters.status} onChange={event => setDirectoryFilters({...directoryFilters, status: event.target.value})}>
          <option value="">全部账号状态</option><option value="ACTIVE">有效</option><option value="INACTIVE">停用</option>
        </select></label>
        <label>角色<select value={directoryFilters.role} onChange={event => setDirectoryFilters({...directoryFilters, role: event.target.value})}>
          <option value="">全部角色</option><option value="admin">超级管理员</option><option value="employee">员工</option>
        </select></label>
        <button type="button" onClick={() => setDirectoryFilters(unfilteredDirectory)}>清除筛选</button>{refresh}{add}
      </div>
      {cursor && <p className="area-demo-subtext">筛选仅覆盖已加载账号。可继续加载后查看其余员工。</p>}
    </> : <div className="admin-toolbar">{refresh}{add}</div>}{error && <p role="alert">{error}</p>}{loading && <p role="status">正在读取…</p>}
 {(!error && !loading || rows.length > 0) && <Table rows={listedRows} columns={employeeDirectory ? employeeOverviewColumns : def.columns} renderCell={(key,row)=>{
     if (kind === 'brands' && key === 'brand_id') return <details className="admin-record-id"><summary>查看编号</summary><code>{row.brand_id}</code></details>;
     if (key === 'uac_registration') return registrationLabel(row.employee_id);
     if (kind === 'employees' && (key === 'work_id' || key === 'uac_id')) {
         const value = displayId(row.employee_id, key);
         const label = registrationLabel(row.employee_id);
         return <span className="area-demo-account"><code>{value}</code>
           {employeeDirectory && key === 'uac_id' && value !== label && <small>{label}</small>}</span>;
     }
     if (employeeDirectory && key === 'status') return row.status === 'ACTIVE' ? '有效' : row.status === 'INACTIVE' ? '停用' : undefined;
     if (employeeDirectory && key === 'is_superadmin') return row.is_superadmin === true ? '超级管理员' : row.is_superadmin === false ? '员工' : '—';
     return undefined;
 }} actions={row => <>
     <button disabled={mutation.busy || mutation.unknown} onClick={event => beginEdit(row, event.currentTarget)}>编辑 {row.name}</button>
     {employeeDirectory && !error && <button type="button" aria-haspopup="dialog" onClick={event=>setDetail({row,button:event.currentTarget})}>查看 / 授权</button>}
     {managementAction && !employeeDirectory && !error && <button type="button" aria-expanded={managementRow?.[def.id] === row[def.id]}
         onClick={() => setManagementRow(previous => previous?.[def.id] === row[def.id] ? null : row)}>{managementAction} {row.name}</button>}
 </>}/>}{cursor && <button disabled={loading} onClick={() => void load(cursor)}>加载下一页</button>}
 {detail && !loading && !error && listedRows.includes(detail.row) && <DetailDrawer title={detail.row.name} closeLabel="关闭员工详情" trigger={detail.button} onClose={()=>setDetail(undefined)}>
   <EmployeeAccessDetail key={detail.row.employee_id} employeeId={detail.row.employee_id}
      workId={displayId(detail.row.employee_id, 'work_id')} uacId={displayId(detail.row.employee_id, 'uac_id')} status={detail.row.status} role={detail.row.is_superadmin}/>
 </DetailDrawer>}
 {employeeDirectory && <AdminAreaNotes title="授权管理说明" source="按员工查看成员关系" notes={[
     ['品牌授权', '指定员工可访问的品牌。品牌有效不授予员工访问权限。'],
     ['模块授权', '在品牌范围内分别配置 P1、P2、P3、P4 的访问权限。'],
     ['授权有效期与撤销', '可在员工授权标签查看有效期、撤销状态及对应操作回执。'],
 ]}/>}
 {managementRow && <div>
     <button type="button" onClick={() => setManagementRow(null)}>关闭查询</button>
     {kind === 'brands' && <BrandOpenings brand={{ brand_id: managementRow.brand_id, name: managementRow.name }}/>}
     {kind === 'employees' && <EmployeeMemberships key={managementRow.employee_id} employee={{ employee_id: managementRow.employee_id, name: managementRow.name, status: managementRow.status }} mutation={mutation}/>}
 </div>}
 {kind === 'brands' && editing && <BrandProfile key={editing.brand_id} brand={editing}/>}
 {(!employeeDirectory || editorTrigger) && <form className="admin-form" onSubmit={save}><h3>{editing ? '编辑' : '新增'}{def.label}{editing && ` · 版本 ${editing.revision}`}</h3><fieldset disabled={mutation.busy || mutation.unknown}><label>名称<input ref={editorInput} required maxLength={200} value={name} onChange={e => setName(e.target.value)}/></label>
 {kind === 'employees' && editing && <>
   <label>工号 ID<input readOnly value={displayId(editing.employee_id, 'work_id')}/></label>
   <label>UAC 回传 ID<input readOnly value={displayId(editing.employee_id, 'uac_id')}/></label>
   <p>UAC 登录状态 · {registrationLabel(editing.employee_id)}</p>
   {registration === 'PENDING' && <p>请由员工本人从 Portal 发起公司登录。</p>}
   {registration === 'UNREGISTERED' && editing.status !== 'ACTIVE' && <p>员工启用后可登记登录名。</p>}
 </>}
 {kind === 'employees' && (!editing || canRegister) && <>
   <label>UAC 登录名<input value={uacLogin} maxLength={256} autoComplete="off" autoCapitalize="none" spellCheck={false}
       aria-describedby="employee-uac-hint" aria-invalid={!!uacError}
       onKeyDown={e => { if (editing && e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void registerLogin(); } }}
       onChange={e => { setUacLogin(e.target.value); setUacError(''); }}/></label>
   <small id="employee-uac-hint">{editing ? '填写员工登录 UAC 使用的小写工号或拼音账号，保存后显示为工号 ID。' : '可选。填写员工的小写工号或拼音账号，创建后显示为工号 ID。'}</small>
   {uacError && <p role="alert">{uacError}</p>}
 </>}
 {kind === 'applications' && <><label>应用编号<input required disabled={!!editing} value={appId} onChange={e => setAppId(e.target.value)} maxLength={128}/></label><label>板块<select disabled={!!editing} value={module} onChange={e => setModule(e.target.value)}>{['P1', 'P2', 'P3', 'P4'].map(x => <option key={x}>{x}</option>)}</select></label><label>操作编号（逗号分隔）<input required value={actions} onChange={e => setActions(e.target.value)}/></label></>}
 {kind === 'roles' && <PermissionPicker apps={apps} value={permissions} onChange={setPermissions}/>}
 {editing && kind !== 'roles' && <label>状态<select value={status} onChange={e => setStatus(e.target.value)}><option value="ACTIVE">启用</option><option value="INACTIVE">停用</option></select></label>}{editing && <label>变更原因<textarea required maxLength={500} value={reason} onChange={e => setReason(e.target.value)}/></label>}
 {kind === 'brands' && !editing && <p>新品牌创建为停用状态，后续编辑启用。</p>}
 <ActionButton type="submit" busy={mutation.busy} disabled={mutation.unknown}>保存{def.label}</ActionButton>
 {kind === 'employees' && canRegister && <button type="button" disabled={!uacLogin || !reason.trim()} onClick={() => void registerLogin()}>保存登录名</button>}
 {kind === 'employees' && editing && <div className="admin-super"><label><input type="checkbox" checked={superadmin} onChange={e => setSuperadmin(e.target.checked)}/>超级管理员权限</label><button type="button" disabled={!reason.trim() || superadmin === editing.is_superadmin} onClick={() => void mutation.run('employees', `/employees/${enc(editing.employee_id)}/superadmin`, 'PUT', { enabled: superadmin, expected_revision: editing.revision, reason }, verifySaved)}>确认变更管理员权限</button></div>}
 </fieldset>
 {employeeDirectory && <button type="button" onClick={cancelEdit} disabled={mutation.busy || mutation.unknown}>取消编辑</button>}
 </form>}
 </>;
}
function Grants({initialEmployee}:{initialEmployee:string}) {
    const [employees, setEmployees] = useState<Row[]>([]), [brands, setBrands] = useState<Row[]>([]), [apps, setApps] = useState<Row[]>([]), [roles, setRoles] = useState<Row[]>([]), [rows, setRows] = useState<Row[]>([]);
    const [employee, setEmployee] = useState(''), [brand, setBrand] = useState(''), [app, setApp] = useState(''), [role, setRole] = useState(''), [selected, setSelected] = useState<string[]>([]), [reason, setReason] = useState(''), [starts, setStarts] = useState(''), [expires, setExpires] = useState(''), [error, setError] = useState(''), [loading, setLoading] = useState(false);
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
                if(e.some(row=>row.employee_id===initialEmployee))setEmployee(initialEmployee);
                setBrands(b);
                setApps(a);
                setRoles(r);
            }
        }).catch(e => {
            if (!abort.signal.aborted)
                setError(message(e));
        });
        return () => abort.abort();
    }, [initialEmployee]);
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
    const [batch,setBatch]=useState(false);
    function clearGrantDraft() {
        setVerifiedMembershipScope('');
        setRole('');
        setSelected([]);
        setReason('');
        setStarts('');
        setExpires('');
    }
    async function refresh(receipt: Row) {
        setEmployees(await all('/employees'));
        const grants = await load();
        if (!grants || !grants.some(row => matchesReceipt(row, receipt, 'grant_id') && row.employee_id === employee && row.brand_id === brand)) {
            throw new Error('READBACK_MISMATCH');
        }
    }
    if (batch) return <>
        <button type="button" className="dw-button" disabled={mutation.busy || mutation.unknown}
            onClick={()=>{setBatch(false);void load();}}>返回个人授权</button>
        <GrantBatch employees={employees} brands={brands} apps={apps}/>
    </>;
    return <><button type="button" className="dw-button"
        disabled={mutation.busy || mutation.unknown || !employees.length || !apps.length || !brands.length}
        onClick={()=>{clearGrantDraft();setApp('');setBatch(true);}}>批量授权</button>
        <p>选择员工和品牌查看已有授权。新增授权时请选择应用，切换员工、品牌或应用会清空未保存的内容。</p><div className="admin-form"><label>员工<select value={employee} onChange={e => { setRows([]); setError(''); clearGrantDraft(); setEmployee(e.target.value); }} disabled={mutation.busy || mutation.unknown}><option value="">选择员工</option>{employees.map(x => <option key={x.employee_id} value={x.employee_id}>{x.name}</option>)}</select></label><label>品牌<select value={brand} onChange={e => { setRows([]); setError(''); clearGrantDraft(); setBrand(e.target.value); }} disabled={mutation.busy || mutation.unknown}><option value="">选择品牌</option>{brands.map(x => <option key={x.brand_id} value={x.brand_id}>{x.name} · {x.status}</option>)}</select></label><label>应用<select disabled={mutation.busy || mutation.unknown} value={app} onChange={e => { clearGrantDraft(); setApp(e.target.value); }}><option value="">选择应用</option>{apps.map(x => <option key={x.application_id} value={x.application_id}>{x.name} · {x.module_id}</option>)}</select></label><button onClick={() => void load()} disabled={!employee || !brand || loading}>重新读取授权</button></div>{error && <p role="alert">{error}</p>}{loading && <p role="status">读取授权中…</p>}
        <label>授权或撤销原因<textarea form="employee-grant-form" disabled={mutation.busy || mutation.unknown} required maxLength={500} value={reason} onChange={e => setReason(e.target.value)}/></label>
        <Table rows={rows.map(row => ({...row,
            application_name: apps.find(item => item.application_id === row.application_id)?.name || row.application_id,
            role_name: roles.find(item => item.role_id === row.role_id)?.name || row.role_id,
        }))} columns={[['grant_id', '授权编号'], ['application_name', '应用'], ['role_name', '角色'], ['actions', '个人操作'], ['status', '状态'], ['starts_at', '生效时间'], ['expires_at', '到期时间'], ['reason', '原因']]} actions={row => <button disabled={row.status !== 'ACTIVE' || !reason.trim() || mutation.busy || mutation.unknown} onClick={() => void mutation.run('grants', `/employees/${enc(employee)}/grants/${enc(row.grant_id)}/revoke`, 'POST', { brand_id: brand, expected_revision: row.revision, reason }, refresh)}>撤销授权</button>}/>
 {emp && selectedBrand && moduleId && <EmployeeMemberships
      key={JSON.stringify([employee, brand, app])}
      employee={{ employee_id: employee, name: emp.name, status: emp.status }}
      selectedBrand={{ brand_id: brand, name: selectedBrand.name, status: selectedBrand.status }}
      moduleId={moduleId} mutation={mutation} onReadiness={onMembershipReadiness} />}
 <form id="employee-grant-form" className="admin-form" onSubmit={e => {
            e.preventDefault();
            if (!emp || !application || !membershipReady || (!role && !selected.length))
                return;
            void mutation.run('grants', `/employees/${enc(employee)}/grants`, 'POST', { brand_id: brand, module_id: application.module_id, application_id: app, role_id: role || null, actions: role ? [] : selected, starts_at: new Date(starts).toISOString(), expires_at: expires ? new Date(expires).toISOString() : null, expected_revision: emp.revision, reason }, async receipt => { await refresh(receipt); setReason(''); });
        }}><h3>新增个人授权</h3>
        {emp && selectedBrand && application && <p>为 {emp.name} 开通 {selectedBrand.name} 的 {application.name}。
            {membershipReady ? '请选择角色或具体操作，填写生效时间和原因后保存。' : '请先核对上方的品牌和板块成员关系。'}</p>}<fieldset disabled={mutation.busy || mutation.unknown}><label>角色模板<select value={role} onChange={e => setRole(e.target.value)}><option value="">直接选择操作</option>{roles.filter(x => x.permissions.some((p: Row) => p.application_id === app)).map(x => <option key={x.role_id} value={x.role_id}>{x.name}</option>)}</select></label>{!role && application && <fieldset><legend>操作</legend>{application.actions.map((action: string) => <label key={action}><input type="checkbox" checked={selected.includes(action)} onChange={() => setSelected(selected.includes(action) ? selected.filter(x => x !== action) : [...selected, action])}/>{action}</label>)}</fieldset>}<label>生效时间<input required type="datetime-local" value={starts} onChange={e => setStarts(e.target.value)}/></label><label>到期时间（留空为无到期时间）<input type="datetime-local" value={expires} onChange={e => setExpires(e.target.value)}/></label><ActionButton type="submit" busy={mutation.busy} disabled={!employee || !brand || !application || !membershipReady || (!role && !selected.length)}>保存个人授权</ActionButton></fieldset></form></>;
}
export function UsageStatistics() {
    type Daily = {date:string;items: Row[];login_employee_count:number;business_employee_count:number|null;business_execute_count:number};
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
    const [date,setDate]=useState(today);
    const [page,setPage]=useState<Daily>();
    const [error,setError]=useState('');
    const [refresh,reload]=useState(0);
    useEffect(()=>{
        const c=new AbortController();
        async function load(){
            try {
                const value=await coreRequest<Daily>('/statistics/usage?date='+encodeURIComponent(date),{signal:AbortSignal.any([c.signal,AbortSignal.timeout(15000)])});
                if(c.signal.aborted)return;
                if(value.date!==date || !Array.isArray(value.items) || ![value.login_employee_count,...(value.business_employee_count===null?[]:[value.business_employee_count]),value.business_execute_count].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error();
                setPage(value);
            } catch(e) {
                if(!c.signal.aborted){setPage(undefined);setError(message(e as Failure));}
            }
        }
        setError('');setPage(undefined);
        if(date)void load();
        const timer=setInterval(()=>{if(!document.hidden && date)reload(x=>x+1);},300000);
        return ()=>{clearInterval(timer);c.abort();};
    },[date,refresh]);
    const names:Record<string,string>={AUTHENTICATION:'身份认证',BUSINESS:'业务',MANAGEMENT:'管理',success:'成功',failed:'失败',partial:'未完整',cancelled:'已取消'};
    return <>
      <label>统计日期（北京时间）<input type="date" min="2000-01-01" max={today} value={date} onChange={e=>setDate(e.target.value)}/></label>
      <button disabled={!date} onClick={()=>reload(x=>x+1)}>刷新统计</button>
      {!date?<p>请选择统计日期。</p>:error?<p role="alert">{error}</p>:page?.date!==date?<p role="status">正在查询…</p>:<>
        <p>已记录登录 {page.login_employee_count} 人，{page.business_employee_count===null?"业务使用人数未核实":"成功执行业务 "+page.business_employee_count+" 人"}，共 {page.business_execute_count} 次。</p>
        <p>人数按员工跨品牌去重。下表展示已接入的审计事件，查询待领任务和心跳不计入业务执行次数。业务执行成功仍可能发现复查差异。</p>
        <Table rows={page.items} columns={[[ 'category','事件分类'],['actor_id','操作人'],['brand_id','品牌'],['module_id','模块'],['application_id','应用'],['action','操作'],['status','结果'],['count','事件数']]}
          renderCell={(k,row)=>{
            if(k==='action')return auditAction(row);
            if(k==='status')return auditResult(row)??(Object.hasOwn(names,row.status)?names[row.status]:undefined);
            if(k==='category' && Object.hasOwn(names,row.category))return names[row.category];
          }}/>
      </>}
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
export default function AdminPage({ section, showHeading=true, areaPresentation=false, initialEmployee='' }: {
    section: string;
    initialEmployee?: string;
    showHeading?: boolean;
    areaPresentation?: boolean;
}) {
    const { user } = useAuth() as {
        user: Row | null;
    };
    if (!user?.is_superadmin)
        return <section className="admin-page"><h2>系统管理</h2><p role="alert">当前账号无管理权限。服务端仍会逐次验证访问权限。</p></section>;
    const valid = section in sections;
    return <section className="admin-page">{showHeading && <header><h1>{sections[section] || '系统管理'}</h1></header>}<MutationFeedback/>{!valid ? <p>请选择管理菜单。</p> : entities[section] ? <EntityManager key={JSON.stringify([user.employee_id, section])} kind={section} areaPresentation={areaPresentation}/> : section === 'grants' ? <Grants key={JSON.stringify([user.employee_id,initialEmployee])} initialEmployee={initialEmployee} /> : section === 'audit' ? <AuditDashboard key={user.employee_id} areaPresentation={areaPresentation}/> : section === 'statistics' ? <UsageStatistics key={user.employee_id}/> : <Lookup key={section} kind={section}/>}</section>;
}
