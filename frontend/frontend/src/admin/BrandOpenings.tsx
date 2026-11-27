import { useCallback, useEffect, useState } from 'react';
import { ApiError, coreAll } from '../api/core';
import { readOpenings, type Opening } from '../api/management';
import type { Application } from '../workspace/catalog';
import useManagementRead from './useManagementRead';

interface BrandOpeningsProps {
  brand: { brand_id: string; name: string };
}

type CatalogState =
  | { status: 'loading' }
  | { status: 'error'; error: ApiError }
  | { status: 'ready'; names: Map<string, string> };

function readError(error: ApiError) {
  return error.requestId ? `${error.message}（请求编号 ${error.requestId}）` : error.message;
}

function applicationName(catalog: CatalogState, applicationId: string) {
  if (catalog.status === 'loading') return '正在读取名称';
  if (catalog.status === 'error') return '应用目录暂不可用';
  return catalog.names.get(applicationId) ?? '应用目录未找到名称';
}

function openingStatus(row: Opening) {
  if (!row.configured) return '未配置';
  return row.enabled ? '已开通' : '已关闭';
}

function BrandOpeningsPanel({ brand, recoverPermission }: BrandOpeningsProps & { recoverPermission: () => void }) {
  const [catalog, setCatalog] = useState<CatalogState>({ status: 'loading' });
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [continuationRequested, setContinuationRequested] = useState(false);
  const read = useCallback((cursor: string | null, signal: AbortSignal) =>
    readOpenings(brand.brand_id, cursor, signal), [brand.brand_id]);
  const { rows, loading, error, notice, nextCursor, reload, loadMore } = useManagementRead(brand.brand_id, read);
  const catalogDenied = catalog.status === 'error' && (catalog.error.status === 401 || catalog.error.status === 403);
  const unknownContinuation = continuationRequested && error?.outcome === 'UNKNOWN';

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setCatalog({ status: 'loading' });
    coreAll<Pick<Application, 'application_id' | 'name'>>('/applications', signal)
      .then(apps => {
        if (signal.aborted) return;
        const names = new Map<string, string>();
        for (const app of apps) {
          if (typeof app?.application_id === 'string' && typeof app.name === 'string' && app.name.trim()) {
            names.set(app.application_id, app.name);
          }
        }
        setCatalog({ status: 'ready', names });
      })
      .catch(failure => {
        if (signal.aborted) return;
        setCatalog({ status: 'error', error: failure instanceof ApiError ? failure : new ApiError(0, 'INVALID_RESPONSE') });
      });
    return () => controller.abort();
  }, [catalogAttempt]);

  return <section>
    <h3>{brand.name} · 应用开通</h3>
    <div className="admin-toolbar">
      {catalogDenied
        ? <button type="button" onClick={recoverPermission}>重新检查访问权限</button>
        : <button type="button" disabled={loading} onClick={() => { setContinuationRequested(false); reload(); }}>
          {unknownContinuation ? '从第一页重新读取开通记录' : '重新读取开通记录'}
        </button>}
      {catalog.status === 'error' && !catalogDenied && <button type="button" onClick={() => setCatalogAttempt(n => n + 1)}>重新读取应用目录</button>}
    </div>
    {loading && !catalogDenied && <p role="status">正在读取开通记录…</p>}
    {notice && !catalogDenied && <p role="status" className="admin-notice">{notice}</p>}
    {error && !catalogDenied && <p role="alert">开通记录读取失败。{readError(error)}
      {unknownContinuation && ' 分页结果未知，原游标已弃用。可发起新的第一页读取。'}
    </p>}
    {catalog.status === 'error' && <p role="alert">应用目录读取失败。{readError(catalog.error)}</p>}
    {!catalogDenied && rows.length > 0 && <div className="admin-table-scroll">
      <table aria-label={`${brand.name}应用开通记录`}>
        <thead><tr>
          <th scope="col">应用名称</th>
          <th scope="col">应用编号</th>
          <th scope="col">板块</th>
          <th scope="col">全局状态</th>
          <th scope="col">品牌开通</th>
          <th scope="col">配置版本</th>
          <th scope="col">品牌授权代次</th>
        </tr></thead>
        <tbody>{rows.map(row => <tr key={row.application_id}>
          <th scope="row">{applicationName(catalog, row.application_id)}</th>
          <td>{row.application_id}</td>
          <td>{row.module_id}</td>
          <td>{row.application_active ? '全局启用' : '全局停用'}</td>
          <td>{openingStatus(row)}</td>
          <td>{row.revision ?? '—'}</td>
          <td>{row.brand_access_epoch}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {!catalogDenied && !loading && !error && rows.length === 0 && <p className="admin-empty">当前没有应用开通记录。</p>}
    {!catalogDenied && nextCursor !== null && <button type="button" disabled={loading} onClick={() => { setContinuationRequested(true); loadMore(); }}>加载更多开通记录</button>}
  </section>;
}

export default function BrandOpenings({ brand }: BrandOpeningsProps) {
  const [readGeneration, setReadGeneration] = useState(0);
  return <BrandOpeningsPanel key={`${brand.brand_id}:${readGeneration}`} brand={brand} recoverPermission={() => setReadGeneration(n => n + 1)} />;
}
