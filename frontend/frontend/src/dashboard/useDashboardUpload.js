import { useRef, useState } from 'react';
import { dashboardRequest } from './useDashboard.js';
import { format } from './Charts.jsx';

export default function useDashboardUpload(data, onUpdated) {
  const inputRef = useRef(null);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const upload = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || running.current || !data?.can_edit) return;
    if (!/\.xlsx$/i.test(file.name) || file.size > 5 * 1024 * 1024) {
      setNotice({ error: true, text: '请选择不超过 5 MB 的 P1–P4 Excel 文件（.xlsx）。' }); return;
    }
    const revision = data.revision;
    running.current = true; setBusy(true);
    setNotice({ text: '正在校验 P1–P4 文件…' });
    try {
      const preview = await dashboardRequest('/import-preview', { method: 'POST', headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, body: file });
      setNotice({ text: '校验通过，正在更新首页看板…' });
      const saved = await dashboardRequest('', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expected_revision: revision, document: { ...preview.document, source_name: file.name }, reason: '首页上传 P1–P4 工作簿更新看板' }) });
      setNotice({ text: `已更新：${file.name} · ${preview.summary.brand_count} 个品牌 · 月耗时 ${format(preview.summary.monthly_hours)} 小时 · v${saved.revision}` });
      onUpdated();
    } catch (error) {
      setNotice({ error: true, text: error.status === 409 ? '看板已被其他人更新，请刷新首页后重新上传。此次上传未覆盖现有数据。' : `${error.message}；此次上传未覆盖现有数据。` });
    } finally { running.current = false; setBusy(false); }
  };
  return { inputRef, upload, busy, notice };
}
