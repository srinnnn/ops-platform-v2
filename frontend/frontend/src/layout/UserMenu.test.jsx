// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import UserMenu from './UserMenu.jsx';

const { logout } = vi.hoisted(() => ({ logout: vi.fn() }));
vi.mock('../auth/AuthProvider.jsx', () => ({ useAuth: () => ({ user: { username: 'local.editor' }, logout }) }));

beforeEach(() => {
  logout.mockReset();
  vi.stubGlobal('confirm', vi.fn(() => true));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('supports keyboard focus, Escape without closing navigation, and outside dismissal', async () => {
  const navigationEscape = vi.fn();
  window.addEventListener('keydown', navigationEscape);
  try {
    render(<UserMenu />);
    const trigger = screen.getByRole('button', { name: '账户菜单：local.editor' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const action = screen.getByRole('menuitem', { name: '退出登录' });
    expect(document.activeElement).toBe(action);
    navigationEscape.mockClear();
    fireEvent.keyDown(action, { key: 'Escape' });
    expect(navigationEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(logout).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', navigationEscape);
  }
});

it('prevents duplicate logout requests and retains a recoverable error', async () => {
  let fail;
  logout.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  render(<UserMenu />);
  fireEvent.click(screen.getByRole('button', { name: /账户菜单/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
  const pending = screen.getByRole('menuitem', { name: '正在退出登录' });
  expect(pending.disabled).toBe(true);
  fireEvent.click(pending);
  fireEvent.pointerDown(document.body);
  expect(logout).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('menu')).toBeTruthy();
  fail(new Error('退出失败，请重试'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: '退出登录' }).disabled).toBe(false);
});

it('keeps the session when logout confirmation is cancelled', () => {
  window.confirm.mockReturnValue(false);
  render(<UserMenu />);
  fireEvent.click(screen.getByRole('button', { name: /账户菜单/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
  expect(logout).not.toHaveBeenCalled();
});
