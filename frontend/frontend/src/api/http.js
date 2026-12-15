// Core is served by the same origin. Never send session/CSRF material to a configurable URL.
export const API = '/api/core/v1';

export function isMaintenanceResponse(response, payload) {
  return response.status === 503 && response.headers.get('X-Ops-Maintenance') === '1'
    && payload?.status === 'maintenance' && payload.business_available === false;
}

export function corePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\\') || path.includes('#') || path.startsWith('//')) throw new Error('无效的 Core API 路径');
  const full = path.startsWith(`${API}/`) ? path : `${API}${path}`;
  const url = new URL(full, window.location.origin);
  const decoded = decodeURIComponent(url.pathname);
  if (!url.pathname.startsWith(`${API}/`) || decoded.split('/').some(part => part === '.' || part === '..') || decoded.includes('\\')) throw new Error('无效的 Core API 路径');
  return url.pathname + url.search;
}

export function csrfValue() {
  const entry = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith('__Host-ops-core-csrf='));
  if (!entry) return '';
  try { return decodeURIComponent(entry.slice('__Host-ops-core-csrf='.length)); } catch { return ''; }
}

export async function apiFetch(path, options = {}) {
  const target = corePath(path);
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrf = csrfValue();
    if (csrf) headers.set('X-CSRF-Token', csrf);
  }
  const response = await fetch(target, { ...options, method, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (response.status === 503 && response.headers.get('X-Ops-Maintenance') === '1') {
    const payload = await response.clone().json().catch(() => null);
    if (!options.signal?.aborted && isMaintenanceResponse(response, payload)) {
      window.dispatchEvent(new CustomEvent('portal-maintenance'));
    }
  }
  if (response.status === 401 && !options.signal?.aborted) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  return response;
}
