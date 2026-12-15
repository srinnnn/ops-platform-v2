import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { API } from '../api/http.js';
import { ApiError, coreRequest } from '../api/core';

/** @type {import('react').Context<import('../api/core').CoreAuthContext | null>} */
const AuthContext = createContext(null);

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
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    identityRequest.current?.abort();
    const controller = new AbortController();
    identityRequest.current = controller;
    try {
      const employee = await coreRequest('/me', { signal: controller.signal });
      if (!employee || typeof employee.employee_id !== 'string' || typeof employee.name !== 'string' || employee.status !== 'ACTIVE' || typeof employee.is_superadmin !== 'boolean') throw new ApiError(200, 'INVALID_RESPONSE');
      if (request !== generation.current) return false;
      setState({ status: 'authenticated', user: { ...employee, username: employee.name }, error: '' });
      return true;
    } catch (error) {
      if (request !== generation.current) return false;
      setState({ status: error instanceof ApiError && error.status === 401 ? 'anonymous' : 'error', user: null, error: error.message || '身份服务暂不可用。' });
      return false;
    } finally {
      if (identityRequest.current === controller) identityRequest.current = null;
    }
  }, []);
  useEffect(() => {
    const expired = () => {
      ++generation.current;
      identityRequest.current?.abort();
      setState({ status: 'anonymous', user: null, error: '登录已失效，请重新登录。' });
    };
    window.addEventListener('portal-auth-expired', expired);
    refresh();
    return () => {
      ++generation.current;
      identityRequest.current?.abort();
      window.removeEventListener('portal-auth-expired', expired);
    };
  }, [refresh]);
  const login = useCallback(() => { window.location.assign(`${API}/auth/login`); }, []);
  const logout = useCallback(async () => {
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
    ++generation.current;
    setState({ status: 'anonymous', user: null, error: '' });
  }, []);
  const value = useMemo(() => ({ ...state, logoutNotice, refresh, login, logout }), [state, logoutNotice, refresh, login, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth 必须在 AuthProvider 内调用');
  return value;
}
