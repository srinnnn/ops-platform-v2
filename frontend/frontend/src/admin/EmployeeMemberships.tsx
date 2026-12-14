import { useCallback, useEffect, useId, useState } from 'react';
import { coreAll, type ApiError } from '../api/core';
import { membershipPath, readBrandMembership, readModuleMemberships, type BrandMembership, type ModuleId } from '../api/management';
import type { Brand } from '../workspace/catalog';
import type { useMutation } from './OperationGuard';
import useManagementRead from './useManagementRead';

interface Props {
  employee: { employee_id: string; name: string; status?: string };
  selectedBrand?: Pick<Brand, 'brand_id' | 'name' | 'status'>;
  moduleId?: ModuleId;
  mutation?: ReturnType<typeof useMutation>;
  onReadiness?: (scope: string, ready: boolean) => void;
}

async function readBrands(_cursor: string | null, signal: AbortSignal) {
  return { items: await coreAll<Brand>('/admin/brands', signal), next_cursor: null };
}

function MembershipColumns({ canManage }: { canManage: boolean }) {
  return <>
    <th scope="col">配置状态</th>
    <th scope="col">启用</th>
    <th scope="col">成员授权代次</th>
    <th scope="col">当前品牌授权代次</th>
    <th scope="col">当前有效</th>
    <th scope="col">版本</th>
    {canManage && <th scope="col">操作</th>}
  </>;
}

function MembershipCells({ row, needsVerification = false }: { row: BrandMembership; needsVerification?: boolean }) {
  return <>
    <td>{row.configured ? '已配置' : '未配置'}</td>
    <td>{row.active === null ? '—' : row.active ? '是' : '否'}</td>
    <td>{row.brand_epoch ?? '—'}</td>
    <td>{row.current_brand_access_epoch}</td>
    <td>{needsVerification ? '待核对' : row.effective ? '是' : '否'}</td>
    <td>{row.revision ?? '—'}</td>
  </>;
}

function ReadError({ label, error }: { label: string; error: ApiError }) {
  return <p role="alert">{label}读取失败：{error.message}{error.requestId && ` · 请求编号 ${error.requestId}`}</p>;
}

export default function EmployeeMemberships({ employee, selectedBrand, moduleId, mutation, onReadiness }: Props) {
  const titleId = useId();
  const employeeId = employee.employee_id;
  const [selection, setSelection] = useState({ employeeId: '', brandId: '' });
  const [refreshVersion, setRefreshVersion] = useState(0);
  const directory = useManagementRead(selectedBrand ? '' : 'employee-membership-brand-directory', readBrands);
  const brands = directory.error ? [] : directory.rows;
  const brand = selectedBrand ?? (selection.employeeId === employeeId
    ? brands.find(item => item.brand_id === selection.brandId) : undefined);
  const brandId = brand?.brand_id ?? '';
  const [reason, setReason] = useState('');
  const reasonId = useId();
  useEffect(() => setReason(''), [employeeId, brandId, moduleId]);
  const scope = brandId ? JSON.stringify([employeeId, brandId, refreshVersion]) : '';

  const loadBrandMembership = useCallback(async (_cursor: string | null, signal: AbortSignal) => ({
    items: [await readBrandMembership(employeeId, brandId, signal)],
    next_cursor: null,
  }), [employeeId, brandId]);
  const loadModuleMemberships = useCallback(
    (cursor: string | null, signal: AbortSignal) => readModuleMemberships(employeeId, brandId, cursor, signal),
    [employeeId, brandId],
  );
  const brandMembership = useManagementRead(scope, loadBrandMembership);
  const moduleMemberships = useManagementRead(scope, loadModuleMemberships);
  const accessDenied = [brandMembership.error, moduleMemberships.error].some(error => error?.status === 401 || error?.status === 403);
  const parent = brandMembership.error || accessDenied ? undefined : brandMembership.rows[0];
  const modules = accessDenied ? [] : moduleMemberships.rows.filter(row => !moduleId || row.module_id === moduleId);
  const inconsistent = (row: BrandMembership) => row.effective && !!parent
    && (!parent.effective || parent.current_brand_access_epoch !== row.current_brand_access_epoch);
  const refreshBoth = () => setRefreshVersion(version => version + 1);
  const brandVerified = !!parent && !brandMembership.loading;
  const modulesVerified = !moduleMemberships.loading && !moduleMemberships.error;
  const ready = brandVerified && modulesVerified && parent.effective && modules.some(row => row.effective && !inconsistent(row));
  const readinessScope = JSON.stringify([employeeId, brandId, moduleId]);
  useEffect(() => onReadiness?.(readinessScope, ready), [onReadiness, readinessScope, ready]);

  const canManage = !!mutation && employee.status === 'ACTIVE' && brand?.status === 'ACTIVE';
  function action(row: BrandMembership, module?: ModuleId) {
    if (!mutation || !canManage || row.effective) return '—';
    const disabled = mutation.busy || mutation.unknown || !reason.trim() || !brandVerified
      || row.current_brand_access_epoch < 1
      || (module !== undefined && (!modulesVerified || !parent.effective || parent.current_brand_access_epoch !== row.current_brand_access_epoch));
    const label = `${row.configured ? '恢复' : '添加'}${module ? ` ${module} 板块` : '品牌'}成员`;
    return <button type="button" disabled={disabled} aria-describedby={reasonId} onClick={() => {
      if (disabled) return;
      void mutation.run('membership', membershipPath(employeeId, brandId, module), 'PUT', {
        active: true,
        expected_revision: row.revision ?? 0,
        expected_brand_epoch: row.current_brand_access_epoch,
        reason: reason.trim(),
      }, () => {
        setReason('');
        refreshBoth();
      });
    }}>{label}</button>;
  }

  return <section className="admin-form" aria-labelledby={titleId}>
    <h3 id={titleId}>员工成员关系 · {employee.name}</h3>
    {!selectedBrand && <><label>成员关系所属品牌
      <select value={brandId} onChange={event => setSelection({ employeeId, brandId: event.target.value })} disabled={directory.loading || !brands.length || mutation?.busy || mutation?.unknown}>
        <option value="">选择品牌</option>
        {brands.map(brand => <option key={brand.brand_id} value={brand.brand_id}>{brand.name} · {brand.status}</option>)}
      </select>
    </label>
    {directory.loading && <p role="status">正在读取品牌列表…</p>}
    {directory.error && <ReadError label="品牌列表" error={directory.error} />}
    {!directory.loading && !directory.error && !brands.length && <p className="admin-empty">当前没有可查询的品牌。</p>}
    {directory.error && <button type="button" onClick={directory.reload}>重新读取品牌列表</button>}</>}

    {brandId && <>
      {moduleId && !accessDenied && !brandMembership.error && !moduleMemberships.error && <p>
        {!canManage ? '请先确认员工账号和品牌均已启用。'
          : !brandVerified || !modulesVerified ? '正在核对品牌和板块权限…'
          : ready ? '品牌和板块成员资格已生效，可以设置应用权限。'
          : !parent.effective ? '请填写变更原因，先将员工加入品牌，再开通所属板块。'
          : !modules.length ? (moduleMemberships.nextCursor ? '请加载更多板块，查找应用所属板块。' : '未找到应用所属板块，请核对品牌的应用开通情况。')
          : modules.some(inconsistent) ? '品牌和板块信息不一致，请重新核对成员关系。'
          : '品牌已开通。请填写变更原因，将员工加入应用所属板块。'}
      </p>}
      {canManage && <label id={reasonId}>成员关系变更原因
        <input maxLength={500} value={reason} onChange={event => setReason(event.target.value)}
          disabled={mutation.busy || mutation.unknown} />
      </label>}
      {accessDenied && <button type="button" onClick={refreshBoth}>重新读取员工成员关系</button>}
      <section aria-label="品牌成员关系">
        <h4>品牌成员关系</h4>
        {!accessDenied && <button type="button" disabled={brandMembership.loading} onClick={brandMembership.reload}>重新读取品牌成员关系</button>}
        {brandMembership.loading && <p role="status">正在读取品牌成员关系…</p>}
        {brandMembership.error && <ReadError label="品牌成员关系" error={brandMembership.error} />}
        {parent && <div className="admin-table-scroll">
          <table aria-label="品牌成员关系">
            <thead><tr><MembershipColumns canManage={canManage} /></tr></thead>
            <tbody><tr><MembershipCells row={parent} />{canManage && <td>{action(parent)}</td>}</tr></tbody>
          </table>
        </div>}
      </section>

      <section aria-label="板块成员关系">
        <h4>板块成员关系</h4>
        {parent?.effective === false && <p role="status" className="admin-notice">上级品牌成员关系当前无效，板块授权需有有效的品牌成员关系。</p>}
        {modules.some(inconsistent) && <div className="admin-notice">
          <p role="status">品牌与板块的有效状态不一致，请重新读取后核对。</p>
          <button type="button" onClick={refreshBoth}>重新核对成员关系</button>
        </div>}
        {!accessDenied && <button type="button" disabled={moduleMemberships.loading} onClick={moduleMemberships.reload}>重新读取板块成员关系</button>}
        {moduleMemberships.loading && <p role="status">正在读取板块成员关系…</p>}
        {moduleMemberships.error && <ReadError label="板块成员关系" error={moduleMemberships.error} />}
        {!accessDenied && moduleMemberships.notice && <p role="status" className="admin-notice">{moduleMemberships.notice}</p>}
        {modules.length > 0 && <div className="admin-table-scroll">
          <table aria-label="板块成员关系">
            <thead><tr><th scope="col">板块</th><MembershipColumns canManage={canManage} /></tr></thead>
            <tbody>{modules.map(row => <tr key={row.module_id}><th scope="row">{row.module_id}</th><MembershipCells row={row} needsVerification={inconsistent(row)} />{canManage && <td>{action(row, row.module_id)}</td>}</tr>)}</tbody>
          </table>
        </div>}
        {!accessDenied && !moduleMemberships.loading && !moduleMemberships.error && !modules.length && <p className="admin-empty">当前没有板块成员关系记录。</p>}
        {!accessDenied && moduleMemberships.nextCursor !== null && <button type="button" disabled={moduleMemberships.loading} onClick={moduleMemberships.loadMore}>加载更多板块</button>}
      </section>
    </>}
  </section>;
}
