import { useCallback, useEffect, useState } from 'react';
import { apiFetch, API } from '../api/http.js';

export async function dashboardRequest(path = '', options = {}) {
  const response = await apiFetch(`${API}/dashboard${path}`, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = Array.isArray(payload.detail) ? payload.detail.map(item => item.msg).join('；') : '';
    const error = new Error(payload.message || detail || '看板服务暂不可用，请稍后重试');
    error.status = response.status;
    throw error;
  }
  return payload;
}

export default function useDashboard(query = '', enabled = false) {
  const [state, setState] = useState({ data: null, loading: true, error: '' });
  const [retry, setRetry] = useState(0);
  const reload = useCallback(() => setRetry(value => value + 1), []);
  useEffect(() => {
    if (!enabled) { setState({ data: null, loading: false, error: '' }); return; }
    let active = true;
    setState(value => ({ ...value, loading: true, error: '' }));
    dashboardRequest(query, { cache: 'no-store' }).then(data => {
      if (active) setState({ data, loading: false, error: '' });
    }).catch(error => { if (active) setState({ data: null, loading: false, error: error.message }); });
    return () => { active = false; };
  }, [query, retry, enabled]);
  return { ...state, reload };
}
