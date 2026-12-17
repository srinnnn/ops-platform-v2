// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth, companyLogoutURL } from './AuthProvider.jsx';
import { ApiError, coreRequest } from '../api/core';

vi.mock('../api/core', async original => ({ ...await original(), coreRequest: vi.fn() }));
function Probe() { const auth = useAuth(); return <><output>{auth.status}|{auth.user?.username}|{auth.error}|{auth.logoutNotice}</output><button onClick={auth.refresh}>refresh</button><button onClick={auth.logout}>logout</button></>; }
afterEach(() => { cleanup(); vi.clearAllMocks(); });
describe('Core session ownership', () => {
  it('uses actual employee fields and does not infer administrator from username', async () => {
    coreRequest.mockResolvedValue({ employee_id: 'e1', name: '员工', status: 'ACTIVE', is_superadmin: false });
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('authenticated|员工'));
    expect(coreRequest).toHaveBeenCalledWith('/me', { signal: expect.any(AbortSignal) });
  });
  it('插件晚加载只得到经中台核实的当前员工编号，登录过期后不再通知',async()=>{
    const owners=[];
    const collect=event=>owners.push(event.detail);
    window.addEventListener('portal-auth-confirmed',collect);
    try{
      coreRequest.mockResolvedValueOnce({employee_id:'owner',name:'合成',is_superadmin:false,status:'ACTIVE'});
      render(<AuthProvider><Probe/></AuthProvider>);
      window.dispatchEvent(new Event('portal-auth-check'));
      expect(owners).toEqual([]);
      await waitFor(()=>expect(owners).toEqual([{employee_id:'owner'}]));
      window.dispatchEvent(new Event('portal-auth-check'));
      act(()=>window.dispatchEvent(new Event('portal-auth-expired')));
      window.dispatchEvent(new Event('portal-auth-check'));
      expect(owners).toEqual([{employee_id:'owner'},{employee_id:'owner'}]);
      expect(coreRequest).toHaveBeenCalledTimes(1);
    }finally{window.removeEventListener('portal-auth-confirmed',collect);}
  });
  it('separates service failure from anonymous status', async () => {
    coreRequest.mockRejectedValue(new ApiError(503, 'DEPENDENCY_UNAVAILABLE'));
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('error|'));
  });
  it('never lets an old identity response restore access after expiration', async () => {
    let finish; coreRequest.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<AuthProvider><Probe /></AuthProvider>);
    const { signal } = coreRequest.mock.calls[0][1];
    act(() => window.dispatchEvent(new CustomEvent('portal-auth-expired')));
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ employee_id: 'e1', name: '旧身份', status: 'ACTIVE', is_superadmin: true }));
    expect(screen.getByRole('status').textContent).toContain('anonymous|');
    expect(screen.getByRole('status').textContent).not.toContain('旧身份');
  });
  const origin = 'https://portal.example';
  const endpoint = 'https://account-sit.baozun.com/oauth2/logout';
  const query = '?client_id=portal&state=' + 'a'.repeat(32) + '&post_logout_redirect_uri=' + encodeURIComponent(origin + '/');
  const result = { logged_out: true, upstream_revoked: true, upstream_logout: 'BROWSER_REDIRECT_REQUIRED', logout_url: endpoint + query };
  it('continues browser logout even after successful token revocation', async () => {
    const replace = vi.fn();
    const realWindow = window;
    const fakeWindow = Object.create(realWindow, {location: {value: {origin, replace}}});
    vi.stubGlobal('window', fakeWindow);
    try {
      coreRequest.mockResolvedValueOnce({ employee_id: 'e1', name: '员工', status: 'ACTIVE', is_superadmin: false }).mockResolvedValueOnce(result);
      render(<AuthProvider><Probe /></AuthProvider>);
      await waitFor(() => expect(screen.getByRole('status').textContent).toContain('authenticated|'));
      fireEvent.click(screen.getByText('logout'));
      await waitFor(() => expect(screen.getByRole('status').textContent).toContain('anonymous|'));
      expect(replace).toHaveBeenCalledExactlyOnceWith(result.logout_url);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('rejects unexpected providers, parameters, callbacks and missing logout instructions', () => {
    for (const logout_url of [
      'invalid', endpoint + query + '&state=bad', endpoint + query + '#extra',
      endpoint.replace('https:', 'http:') + query, endpoint.replace('com/', 'com.evil.example/') + query,
      endpoint.replace('https://', 'https://user@') + query, endpoint + '/other' + query,
      endpoint + query.replace('portal.example', 'other.example'), endpoint + query.replace('client_id', 'token'),
    ]) expect(companyLogoutURL({...result, logout_url}, origin)).toBeNull();
    expect(companyLogoutURL({...result, upstream_logout: 'NOT_EXECUTED'}, origin)).toBeNull();
  });
  it('records platform logout without following API-returned upstream URLs', async () => {
    coreRequest.mockResolvedValueOnce({ employee_id: 'e1', name: '员工', status: 'ACTIVE', is_superadmin: false }).mockResolvedValueOnce({ logged_out: true, upstream_revoked: false, upstream_logout: 'BROWSER_REDIRECT_REQUIRED', logout_url: 'https://unapproved.example' });
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('authenticated|'));
    fireEvent.click(screen.getByText('logout'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('anonymous|'));
    expect(screen.getByRole('status').textContent).toContain('公司登录会话退出尚未确认');
  });
});
