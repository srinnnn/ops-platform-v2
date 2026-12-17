import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { API } from '../api/http.js';
import { operationReceiptsChanged } from '../api/operations';
import { ApiError, coreRequest } from '../api/core';
import { MaintenanceContext, MaintenanceDialog } from './Maintenance';

/** @type {import('react').Context<import('../api/core').CoreAuthContext | null>} */
const AuthContext = createContext(null);

// Only signal a confirmed owner change. Device approval still requires the original Core flow.
function announceOwner(employee_id) {
  if (window === window.top && typeof employee_id === 'string' && employee_id.trim()) {
    window.dispatchEvent(new CustomEvent('portal-auth-confirmed', {detail:{employee_id}}));
  }
}

// Match Core's OIDC logout contract and the published UAC SIT discovery endpoint.
export function companyLogoutURL(result, origin) {
  if (result.upstream_logout !== 'BROWSER_REDIRECT_REQUIRED' || typeof result.logout_url !== 'string') return null;
  try {
    const url = new URL(result.logout_url);
    const params = url.searchParams;
    if (url.origin !== 'https://account-sit.baozun.com' || url.pathname !== '/oauth2/logout' ||
        url.username || url.password || url.hash || params.size !== 3 ||
        !params.get('client_id')?.trim() || !/^[a-f0-9]{32}$/.test(params.get('state') || '') ||
        params.get('post_logout_redirect_uri') !== origin + '/' || !origin.startsWith('https://')) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }) {
  const [state, setState] = useState({ status: 'booting', user: null, error: '' });
  const [logoutNotice, setLogoutNotice] = useState('');
  const generation = useRef(0);
  const identityRequest = useRef(null);
  const confirmedOwner = useRef(null);
  const recovery = useRef({ active: false, checks: new Set() });
  const [maintenance, setMaintenance] = useState(false);
  const finishMaintenance = useCallback(() => {
    recovery.current.active = false;
    setMaintenance(false);
  }, []);
  const verify = useCallback(async (restoring, previous) => {
    if (restoring !== recovery.current.active) return false;
    const request = ++generation.current;
    confirmedOwner.current = null;
    identityRequest.current?.abort();
    const controller = new AbortController();
    identityRequest.current = controller;
    const timeout = restoring ? window.setTimeout(() => controller.abort(), 15000) : undefined;
    try {
      const employee = await coreRequest('/me', { signal: controller.signal });
      if (request !== generation.current || controller.signal.aborted) return false;
      if (restoring && employee?.status === 'INACTIVE') throw new ApiError(403, 'PERMISSION_DENIED');
      if (!employee || typeof employee.employee_id !== 'string' || typeof employee.name !== 'string' || employee.status !== 'ACTIVE' || typeof employee.is_superadmin !== 'boolean') throw new ApiError(200, 'INVALID_RESPONSE');
      if (restoring) {
        if (!employee.employee_id.trim() || !Number.isSafeInteger(employee.revision) || employee.revision < 1) return false;
        if (previous && employee.employee_id !== previous.employee_id) {
          announceOwner(employee.employee_id);
          setState({ status: 'anonymous', user: null, error: '登录账号已变更，请重新登录。' });
          finishMaintenance();
          return false;
        }
        // A changed role mounts a fresh route. Otherwise check every mounted scope before revealing it.
        if (previous && employee.is_superadmin === previous.is_superadmin) {
          const checks = [...recovery.current.checks];
          const results = await Promise.all(checks.map(check => check(controller.signal)));
          if (request !== generation.current || controller.signal.aborted || results.includes(false)) return false;
          if (checks.length) {
            const current = await coreRequest('/me', { signal: controller.signal });
            if (request !== generation.current || controller.signal.aborted || document.hidden) return false;
            if (current?.status === 'ACTIVE' && current.employee_id !== employee.employee_id &&
                typeof current.name === 'string' && typeof current.is_superadmin === 'boolean' &&
                Number.isSafeInteger(current.revision) && current.revision > 0) announceOwner(current.employee_id);
            if (current?.employee_id !== employee.employee_id || current.status !== 'ACTIVE' ||
                current.is_superadmin !== employee.is_superadmin || current.revision !== employee.revision) {
              throw new ApiError(403, 'PERMISSION_DENIED');
            }
            const active = recovery.current.checks;
            if (checks.length !== active.size || !checks.every(check => active.has(check))) return false;
            // Hiding the page can cancel a scope while the last identity request is in flight.
            if (results.some(result => result.signal.aborted)) return false;
            results.forEach(result => result.apply());
          }
          window.dispatchEvent(new CustomEvent(operationReceiptsChanged));
        }
        finishMaintenance();
      }
      confirmedOwner.current = employee.employee_id;
      announceOwner(confirmedOwner.current);
      setState({ status: 'authenticated', user: { ...employee, username: employee.name }, error: '' });
      return true;
    } catch (error) {
      if (request !== generation.current) return false;
      if (restoring) {
        if (!(error instanceof ApiError && [401, 403].includes(error.status))) return false;
        finishMaintenance();
      }
      setState({ status: error instanceof ApiError && error.status === 401 ? 'anonymous' : 'error', user: null, error: error.message || '身份服务暂不可用。' });
      return false;
    } finally {
      window.clearTimeout(timeout);
      if (identityRequest.current === controller) identityRequest.current = null;
    }
  }, [finishMaintenance]);
  const refresh = useCallback(() => verify(false), [verify]);
  const restore = useCallback(() => verify(true, state.user), [verify, state.user]);
  useEffect(() => {
    const checkOwner = () => announceOwner(confirmedOwner.current);
    const enterMaintenance = () => {
      if (recovery.current.active) return;
      confirmedOwner.current = null;
      recovery.current.active = true;
      ++generation.current;
      identityRequest.current?.abort();
      setMaintenance(true);
    };
    const expired = () => {
      confirmedOwner.current = null;
      ++generation.current;
      identityRequest.current?.abort();
      finishMaintenance();
      setState({ status: 'anonymous', user: null, error: '登录已失效，请重新登录。' });
    };
    window.addEventListener('portal-maintenance', enterMaintenance);
    window.addEventListener('portal-auth-check', checkOwner);
    window.addEventListener('portal-auth-expired', expired);
    refresh();
    return () => {
      ++generation.current;
      identityRequest.current?.abort();
      window.removeEventListener('portal-maintenance', enterMaintenance);
      window.removeEventListener('portal-auth-check', checkOwner);
      window.removeEventListener('portal-auth-expired', expired);
    };
  }, [refresh, finishMaintenance]);
  const login = useCallback(async () => {
    // A page opened before downtime can still have a live login button.
    const response = await fetch(`${API}/maintenance-status`, {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (response.status === 200 && response.headers.get('X-Ops-Maintenance') === '1') {
      const marker = await response.json();
      if (marker?.status === 'maintenance' && marker.business_available === false) {
        window.dispatchEvent(new CustomEvent('portal-maintenance'));
        return false;
      }
    }
    if (recovery.current.active) return false;
    if (response.status >= 500) throw new Error('Login unavailable');
    window.location.assign(`${API}/auth/login`);
    return true;
  }, []);
  const logout = useCallback(async () => {
    confirmedOwner.current = null;
    ++generation.current;
    identityRequest.current?.abort();
    try {
      const result = await coreRequest('/auth/logout', { method: 'POST' });
      if (!result || result.logged_out !== true) throw new ApiError(200, 'INVALID_RESPONSE', '', 'UNKNOWN');
      const target = companyLogoutURL(result, window.location.origin);
      setLogoutNotice('已退出中台，公司登录会话退出尚未确认。共用电脑请关闭所有浏览器窗口。');
      if (target) {
        try {
          window.location.replace(target);
          setLogoutNotice('已退出中台，正在前往 UAC 完成退出。');
        } catch {
          // Keep the local logout and the warning if the browser blocks navigation.
        }
      }
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw error;
      setLogoutNotice('中台登录已失效，UAC 退出尚未确认。共用电脑请关闭所有浏览器窗口。');
    }
    window.dispatchEvent(new Event('portal-auth-expired'));
    setState({ status: 'anonymous', user: null, error: '' });
  }, []);
  const value = useMemo(() => ({ ...state, logoutNotice, refresh, login, logout }), [state, logoutNotice, refresh, login, logout]);
  return <AuthContext.Provider value={value}>
    <MaintenanceContext.Provider value={recovery.current}>{children}</MaintenanceContext.Provider>
    {maintenance && <MaintenanceDialog onCheck={restore}/>}
  </AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth 必须在 AuthProvider 内调用');
  return value;
}
