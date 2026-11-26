// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from './AuthProvider.jsx';
import LoginPage from './LoginPage.jsx';
import { coreAll } from '../api/core';
import mountGalaxy from '../pages/galaxy.js';

vi.mock('./AuthProvider.jsx', () => ({ useAuth: vi.fn() }));
vi.mock('../pages/galaxy.js', () => ({ default: vi.fn(() => null) }));
vi.mock('../api/core', () => ({ coreAll: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });
describe('OIDC login on the shared galaxy welcome surface', () => {
  it.each(['anonymous', 'booting', 'error'])('keeps all 26 public artworks visible when identity is %s, without scene toolbar or protected requests', status => {
    mountGalaxy.mockReturnValueOnce({ dispose: vi.fn(), redraw: vi.fn(), depart: vi.fn() });
    useAuth.mockReturnValue({ status, login: vi.fn(), refresh: vi.fn(), error: status === 'error' ? '请求未完成（HTTP_503）' : '' });
    render(<LoginPage />);
    const orbit = screen.getByRole('list', { name: '星场品牌' });
    expect(orbit.children).toHaveLength(26);
    expect(new Set(Array.from(orbit.querySelectorAll('svg[data-brand]'), node => node.dataset.brand)).size).toBe(26);
    expect(orbit.querySelectorAll('svg image[href]')).toHaveLength(26);
    expect(orbit.querySelectorAll('a,button,.brand-name-mark')).toHaveLength(0);
    expect(coreAll).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '暂停自动旋转' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重播星场聚合' })).toBeNull();
    expect(screen.queryByText('拖动星场')).toBeNull();
    expect(screen.getByRole('button', { name: '拖动或按方向键转动星场' }).hidden).toBe(false);
  });
  it('shows the galaxy and starts company login without reading protected brands or collecting a password', () => {
    const login = vi.fn(); useAuth.mockReturnValue({ status: 'anonymous', login, error: '', logoutNotice: '' });
    render(<LoginPage />);
    expect(screen.getByRole('heading',{name:'品牌运营中台'})).toBeTruthy();
    expect(document.querySelector('.space-hero canvas')).toBeTruthy();
    expect(coreAll).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('密码')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '公司统一登录' }));
    fireEvent.click(screen.getByRole('button', { name: '正在前往公司登录…' }));
    expect(login).toHaveBeenCalledTimes(1);
  });
  it('allows retry when opening company login fails', () => {
    const login=vi.fn().mockImplementationOnce(()=>{throw new Error('navigation failed');});
    useAuth.mockReturnValue({status:'anonymous',login,error:'',logoutNotice:''});
    render(<LoginPage/>);
    fireEvent.click(screen.getByRole('button',{name:'公司统一登录'}));
    expect(screen.getByRole('alert').textContent).toBe('无法打开公司登录，请重试。');
    fireEvent.click(screen.getByRole('button',{name:'公司统一登录'}));
    expect(login).toHaveBeenCalledTimes(2);
  });
  it('keeps identity checking disabled on the same galaxy surface and retains logout notices',()=>{
    const login=vi.fn();useAuth.mockReturnValue({status:'booting',login,error:'',logoutNotice:'已退出本平台。'});
    render(<LoginPage/>);
    const button=screen.getByRole('button',{name:'正在确认登录状态…'});
    expect(button.disabled).toBe(true);
    fireEvent.click(button);expect(login).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe('已退出本平台。');
    expect(coreAll).not.toHaveBeenCalled();
  });
  it('offers a service check after failure, without claiming anonymous login success', () => {
    const refresh = vi.fn(); useAuth.mockReturnValue({ status: 'error', login: vi.fn(), refresh, error: '身份服务不可用' });
    render(<LoginPage />);
    expect(screen.getByRole('alert').textContent).toBe('身份服务不可用');
    fireEvent.click(screen.getByRole('button', { name: '重新检查登录服务' }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
