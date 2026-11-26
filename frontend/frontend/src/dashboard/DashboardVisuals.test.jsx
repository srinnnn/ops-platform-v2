// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import WorkloadTreemap from './WorkloadTreemap.jsx';
import DevelopmentProgress from './DevelopmentProgress.jsx';
import { BrandDistribution } from './Charts.jsx';

afterEach(cleanup);

const rows = [
  { id: 'w1', name: '合成工作项甲（完整长名称）', hours: 100, category: 'P1' },
  { id: 'w2', name: '合成工作项乙', hours: 25.5, category: 'P3' },
  { id: 'w3', name: '极小耗时项', hours: .5, category: 'P2' },
  { id: 'w0', name: '未量化事项', hours: 0, category: 'P4' },
];

it('groups tiny items into Other, exposes their details and recomputes search totals and shares', () => {
  const { container } = render(<WorkloadTreemap rows={rows} />);
  const chart = screen.getByRole('group', { name: '工作项月耗时矩形树图' });
  expect(within(chart).getAllByRole('button').length).toBeLessThan(4);
  expect(within(chart).getByRole('button', { name: /合成工作项甲/ }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(within(chart).getByRole('button', { name: /^其他/ }));
  expect(screen.getByLabelText('其他工作项明细').textContent).toContain('极小耗时项');
  expect(screen.getByLabelText('其他工作项明细').textContent).toContain('0.5');
  fireEvent.pointerEnter(within(chart).getByRole('button', { name: /合成工作项甲/ }), { pointerType: 'mouse' });
  expect(within(chart).getByRole('button', { name: /^其他/ }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.change(screen.getByRole('textbox', { name: '搜索工作项图表' }), { target: { value: '工作项乙' } });
  expect(within(chart).getAllByRole('button')).toHaveLength(1);
  expect(within(chart).getByRole('button').getAttribute('aria-label')).toContain('100%');
  expect(screen.getByRole('status').textContent).toContain('匹配 1 项合计 25.5');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '无匹配字符' } });
  expect(within(chart).queryAllByRole('button')).toHaveLength(0);
  expect(screen.getByText('没有匹配的工作项，试试其他名称')).toBeTruthy();
  expect(container.querySelector('.treemap-detail')).toBeNull();
});

it('keeps the selected detail valid after a global filter changes the work items', () => {
  const { rerender, container } = render(<WorkloadTreemap rows={rows} />);
  fireEvent.click(screen.getByRole('button', { name: /^其他/ }));
  rerender(<WorkloadTreemap rows={[rows[1]]} />);
  expect(container.querySelector('.treemap-detail').textContent).toContain('合成工作项乙');
  expect(screen.getByRole('button').getAttribute('aria-label')).toContain('100%');
});

it('can collapse Other, reopen it, and replay the reveal after selecting a different tile', async () => {
  const { container } = render(<WorkloadTreemap rows={rows} />);
  const other = screen.getByRole('button', { name: /^其他/ });
  const main = screen.getByRole('button', { name: /合成工作项甲/ });
  fireEvent.click(other);
  expect(other.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('region', { name: '其他工作项明细' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收起明细' }));
  expect(other.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(other);
  await waitFor(() => expect(container.querySelector('.treemap-other-reveal')).toBeNull());
  fireEvent.click(other);
  expect(screen.getByRole('region', { name: '其他工作项明细' })).toBeTruthy();
  fireEvent.click(main);
  await waitFor(() => expect(container.querySelector('.treemap-other-reveal')).toBeNull());
  fireEvent.click(other);
  expect(other.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(other);
  expect(other.getAttribute('aria-expanded')).toBe('false');
  await waitFor(() => expect(container.querySelector('.treemap-other-reveal')).toBeNull());
});

it('shows source progress values and missing values distinctly, including the completed item', () => {
  render(<DevelopmentProgress rows={[0, .5, .659, 1, null].map((progress, i) => ({
    id: `p${i}`, name: `合成进展${i}`, category: 'P1', progress,
    status: progress === 1 ? '已完成' : '进行中', start_date: null, end_date: null, developed_brands: i === 4 ? null : i,
  }))} />);
  ['0%', '50%', '65.9%', '100%', '进度待填'].forEach((value, i) => {
    const bar = screen.getByRole('progressbar', { name: `合成进展${i}：${value}` });
    expect(bar.getAttribute('aria-valuenow')).toBe(i === 4 ? null : value.slice(0, -1));
  });
  expect(screen.getAllByText('开始待定')).toHaveLength(5);
  expect(screen.getAllByText('结束待定')).toHaveLength(5);
  expect(screen.getByText('已完成')).toBeTruthy();
});

it('preserves vertical column height and exact fractional category values with zero categories omitted', () => {
  const { container } = render(<BrandDistribution rows={[
    { id: 'b1', name: '品牌甲', hours: 100, categories: { P1: 50, P2: 25.5, P3: 24.5, P4: 0 } },
    { id: 'b2', name: '品牌乙', hours: 25, categories: { P1: 25, P2: 0, P3: 0, P4: 0 } },
  ]} />);
  expect(container.querySelectorAll('.brand-column-fill')[1].style.height).toBe('25%');
  const segment = screen.getByRole('button', { name: '品牌甲 P2：25.5 小时' });
  expect(segment.style.height).toBe('25.5%');
  fireEvent.focus(segment);
  expect(screen.getByRole('status').textContent).toBe('品牌甲 · P2：25.5 小时');
  expect(screen.queryByRole('button', { name: /P4/ })).toBeNull();
});
