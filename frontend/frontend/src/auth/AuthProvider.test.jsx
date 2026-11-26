// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './AuthProvider.jsx';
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
  it('records platform logout without following API-returned upstream URLs', async () => {
    coreRequest.mockResolvedValueOnce({ employee_id: 'e1', name: '员工', status: 'ACTIVE', is_superadmin: false }).mockResolvedValueOnce({ logged_out: true, upstream_revoked: false, upstream_logout: 'BROWSER_REDIRECT_REQUIRED', logout_url: 'https://unapproved.example' });
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('authenticated|'));
    fireEvent.click(screen.getByText('logout'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('anonymous|'));
    expect(screen.getByRole('status').textContent).toContain('公司登录会话退出尚未确认');
  });
});
