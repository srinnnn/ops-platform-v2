import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import InternalShell from './InternalShell.jsx';

vi.mock('../auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { username: 'test.user' }, logout: vi.fn() }),
}));
beforeEach(() => vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(null));
afterEach(cleanup);

it('omits the star background from brand tools and management', () => {
  const {container, rerender} = render(<InternalShell page="downloads" isAdmin />);
  expect(container.querySelector('.workspace-stars')).toBeNull();
  rerender(<InternalShell page="admin" isAdmin />);
  expect(container.querySelector('.workspace-stars')).toBeNull();
});

it('keeps the homepage clear and restores navigation on a workspace page', () => {
  const onNavigate = vi.fn();
  const {rerender} = render(<InternalShell page="hero" onNavigate={onNavigate} />);
  expect(screen.queryByRole('button',{name:'品牌工作台'})).toBeNull();
  expect(screen.queryByRole('button',{name:'品牌工具集'})).toBeNull();
  expect(screen.getByRole('timer')).toBeTruthy();
  rerender(<InternalShell page="workbench" onNavigate={onNavigate} />);
  expect(screen.getByRole('button',{name:'品牌工作台'}).getAttribute('aria-current')).toBe('page');
  fireEvent.click(screen.getByRole('button',{name:'品牌工具集'}));
  expect(onNavigate).toHaveBeenLastCalledWith('downloads');
  fireEvent.click(screen.getByRole('button',{name:'宝尊RSC一组，返回首页'}));
  expect(onNavigate).toHaveBeenLastCalledWith('hero');
});

it('exposes management and receipts only for their existing access conditions', () => {
  const onNavigate = vi.fn();
  const {rerender} = render(<InternalShell page="workbench" onNavigate={onNavigate} />);
  expect(screen.queryByRole('button',{name:'管理中台'})).toBeNull();
  expect(screen.queryByRole('button',{name:'我的操作'})).toBeNull();
  rerender(<InternalShell page="workbench" onNavigate={onNavigate} receiptsEnabled isAdmin />);
  fireEvent.click(screen.getByRole('button',{name:'我的操作'}));
  expect(onNavigate).toHaveBeenLastCalledWith('operations');
  fireEvent.click(screen.getByRole('button',{name:'管理中台'}));
  expect(onNavigate).toHaveBeenLastCalledWith('admin');
});

it('keeps the background and header mounted as workspace pages change', () => {
  const onNavigate = vi.fn();
  const {container,rerender} = render(<InternalShell page="hero" onNavigate={onNavigate} />);
  const background = container.querySelector('.workspace-stars');
  const header = container.querySelector('header');
  const entrance = container.querySelector('.portal-page-transition');
  rerender(<InternalShell page="workbench" onNavigate={onNavigate} />);
  expect(container.querySelector('.workspace-stars')).toBe(background);
  expect(container.querySelector('header')).toBe(header);
  expect(container.querySelector('.portal-page-transition')).not.toBe(entrance);
});
