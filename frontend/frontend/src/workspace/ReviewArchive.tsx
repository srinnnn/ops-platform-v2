import React, { useEffect, useRef, useState } from 'react';
import { coreRequest } from '../api/core';
import { apiFetch } from '../api/http.js';
import { downloadReviewOriginal } from './downloadReviewOriginal';

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

type ArchiveProps = { task: unknown; brandId: string; applicationId: string };
type Receipt = { file_id: string; authorization_id: string; expires_at: string };

export function FileDownload({ label, fileId, brandId, storageKey, reason, className, originalSha256 }: {
  label: string; fileId: string; brandId: string; storageKey: string; reason?:string; className?:string;
  originalSha256?: string;
}) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      if (originalSha256 !== undefined && !/^[a-f0-9]{64}$/.test(originalSha256)) {
        throw new Error('此任务缺少有效的原表校验信息，无法下载原表。');
      }
      // Keep only the opaque operation key. Core replays the same immutable grant
      // after an uncertain response, including when this task is opened again.
      const operation = sessionStorage.getItem(storageKey) || crypto.randomUUID();
      sessionStorage.setItem(storageKey, operation);
      const path = '/files/' + encodeURIComponent(fileId);
      const receipt = await coreRequest<Receipt>(path + '/access-authorizations', {
        method: 'POST', idempotencyKey: operation, signal,
        body: { brand_id: brandId, operation: 'DOWNLOAD', reason: reason ?? '下载本人复查任务的' + label },
      });
      if (signal.aborted) return;
      if (receipt?.file_id !== fileId || !isId(receipt.authorization_id) ||
          typeof receipt.expires_at !== 'string' || !Number.isFinite(Date.parse(receipt.expires_at))) {
        throw new Error('下载授权回执无法核对。');
      }
      if (Date.parse(receipt.expires_at) <= Date.now()) {
        sessionStorage.removeItem(storageKey);
        throw new Error('下载授权已到期，请重新下载。');
      }
      const query = new URLSearchParams({ brand_id: brandId, authorization_id: receipt.authorization_id });
      const source = path + '/content?' + query;
      let content: Blob;
      if (originalSha256 !== undefined) {
        // A confirmed grant cannot be renewed by replaying its operation after a broken transfer.
        sessionStorage.removeItem(storageKey);
        content = await downloadReviewOriginal(source, originalSha256, signal);
      } else {
        const response = await apiFetch(source, { signal });
        if (response.status === 403) {
          sessionStorage.removeItem(storageKey);
          throw new Error('当前没有文件下载权限或授权已过期。');
        }
        if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'application/octet-stream') {
          throw new Error('文件内容暂不可用。');
        }
        content = await response.blob();
      }
      if (signal.aborted) return;
      const url = URL.createObjectURL(content);
      const link = document.createElement('a');
      link.href = url;
      // The Biore pilot accepts an original XLSX and produces a ZIP evidence package.
      link.download = label + '-' + fileId + (label === '原表' ? '.xlsx' : '.zip');
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (originalSha256 === undefined) sessionStorage.removeItem(storageKey);
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : '下载失败。');
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  return <><button className={className} type="button" disabled={busy} onClick={() => void download()}>
    {busy ? '正在下载' : '下载'}{label}
  </button>{error && <p role="alert">{error}</p>}</>;
}

export default function ReviewArchive({ task, brandId, applicationId }: ArchiveProps) {
  const detail = task as Record<string, unknown> | null;
  if (!detail || detail.brand_id !== brandId || detail.application_id !== applicationId ||
      !isId(detail.task_id) || !isId(detail.employee_id)) {
    return <p role="alert">归档记录与当前任务范围无法核对。</p>;
  }
  const files = [
    { label: '原表', id: detail.original_file_id },
    { label: '结果包', id: detail.result_file_id },
  ];
  const distinct = files[0].id !== files[1].id;
  const complete = detail.archive_state === 'ARCHIVED' && distinct && files.every(file => isId(file.id));
  const partial = detail.archive_state === 'PARTIAL' && files.some(file => file.id === null) && files.some(file => isId(file.id));
  const pending = detail.archive_state === 'PENDING' && files.every(file => file.id === null);
  const status = complete ? '已归档' : partial ? '部分归档' : pending ? '等待归档' : '待确认';
  const prefix = [detail.employee_id, brandId, applicationId, detail.task_id].map(encodeURIComponent).join(':');
  return <section aria-label="归档文件">
    <h4>归档状态 · {status}</h4>
    <dl>{files.map(({ label, id }) => <React.Fragment key={label}>
      <dt>{label}</dt>
      <dd>{complete && isId(id)
        ? <FileDownload key={prefix + id} label={label} fileId={id} brandId={brandId} storageKey={'ops-portal:review-download:' + prefix + ':' + id}/>
        : partial && id === null ? '待补传' : partial ? '已收到' : pending ? '等待上传' : '待确认'}</dd>
    </React.Fragment>)}</dl>
  </section>;
}
