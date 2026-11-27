// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import HomePage from './HomePage.jsx';
import { dashboardFixture } from '../dashboard/testData.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows imported analytics and excludes the three crossed-out KPI cards', async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify(dashboardFixture())));
  vi.stubGlobal('fetch', fetch);
  const { container } = render(<HomePage dashboardEnabled />);
  expect(await screen.findByRole('heading', { name: '各品牌 P1–P4 耗时分布' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '各品牌月耗时排行' })).toBeNull();
  expect(container.querySelector('.analytics-business-row').textContent).toContain('开发进展');
  expect(screen.getByRole('heading', { name: '状态分布' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '分类 HC 分布' })).toBeTruthy();
  expect(screen.getByRole('group', { name: '工作项月耗时矩形树图' })).toBeTruthy();
  expect(screen.getByRole('progressbar', { name: '合成工作项：50%' }).getAttribute('aria-valuenow')).toBe('50');
  expect(screen.queryByText('运营一组 · 品牌业务总览')).toBeNull();
  const labels = Array.from(container.querySelectorAll('.analytics-kpis article>span')).map(el => el.textContent);
  expect(labels).toEqual(['品牌总数', '已排期项数', '月度总耗时', '已完成事项']);
  expect(screen.queryByText('总工作项数')).toBeNull();
  expect(screen.queryByText('品牌总HC')).toBeNull();
  expect(screen.queryByText('品牌涉及工作项总数')).toBeNull();
  fireEvent.change(screen.getByLabelText('分类'), { target: { value: 'P1' } });
  await waitFor(() => expect(fetch.mock.calls.at(-1)[0]).toContain('category=P1'));
});

it('keeps service failure visible instead of showing fabricated zero metrics', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ message: '看板暂不可用' }), { status: 503 })));
  const { container } = render(<HomePage dashboardEnabled />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(container.querySelector('.analytics-kpis')).toBeNull();
});
