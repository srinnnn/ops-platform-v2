// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import HomePage from '../pages/HomePage.jsx';
import { dashboardFixture } from './testData.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const respond = (payload, status = 200) => new Response(JSON.stringify(payload), { status });

it('uploads and validates a workbook then saves the expected version and reloads on the homepage', async () => {
  window.location.hash = '#/home';
  let data = dashboardFixture();
  let incomingHours = 50, pending;
  const fetch = vi.fn(async (url, options = {}) => {
    if (options.method === 'POST') {
      pending = dashboardFixture(); pending.revision = data.revision + 1;
      pending.document.allocations[0].hours = incomingHours;
      pending.summary.monthly_hours = incomingHours;
      pending.summary.brands[0].hours = incomingHours;
      pending.summary.categories[0].hours = incomingHours;
      pending.summary.work_items[0].hours = incomingHours;
      return respond({ document: pending.document, summary: pending.summary });
    }
    if (options.method === 'PUT') { pending.document = JSON.parse(options.body).document; data = pending; return respond({ revision: data.revision }); }
    return respond(data);
  });
  vi.stubGlobal('fetch', fetch);
  render(<HomePage dashboardEnabled />);
  expect(await screen.findByRole('button', { name: '更新 P1–P4 数据' })).toBeTruthy();
  const file = new File(['synthetic content'], 'P1-P4新版.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  fireEvent.change(screen.getByLabelText('上传 P1–P4 工作簿'), { target: { files: [file] } });
  await screen.findByText(/已更新：P1-P4新版.xlsx/);
  const post = fetch.mock.calls.find(([, options]) => options?.method === 'POST');
  expect(post[0]).toBe('/api/core/v1/dashboard/import-preview');
  expect(post[1].body).toBe(file);
  const saved = JSON.parse(fetch.mock.calls.find(([, options]) => options?.method === 'PUT')[1].body);
  expect(saved.expected_revision).toBe(1);
  expect(saved.document.source_name).toBe('P1-P4新版.xlsx');
  expect(window.location.hash).toBe('#/home');
  await waitFor(() => expect(fetch.mock.calls.filter(([, options]) => options?.method === 'GET').length).toBeGreaterThan(1));
  expect(await screen.findByRole('button', { name: /合成工作项，P1，50 小时/ })).toBeTruthy();
  incomingHours = 87.5;
  fireEvent.change(screen.getByLabelText('上传 P1–P4 工作簿'), { target: { files: [new File(['second'], '第二份.xlsx')] } });
  await screen.findByText(/已更新：第二份.xlsx/);
  expect(await screen.findByRole('button', { name: /合成工作项，P1，87.5 小时/ })).toBeTruthy();
  const writes = fetch.mock.calls.filter(([, options]) => options?.method === 'PUT');
  expect(JSON.parse(writes[1][1].body).expected_revision).toBe(2);
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'GET').every(([, options]) => options.cache === 'no-store')).toBe(true);
});

it('does not write invalid workbooks and keeps a revision conflict visible without retrying the write', async () => {
  const data = dashboardFixture();
  let invalid = true;
  const fetch = vi.fn(async (url, options = {}) => options.method === 'POST'
    ? invalid ? respond({ message: '工作簿缺少必要字段' }, 422) : respond({ document: data.document, summary: data.summary })
    : options.method === 'PUT' ? respond({ message: '版本冲突' }, 409) : respond(data));
  vi.stubGlobal('fetch', fetch);
  render(<HomePage dashboardEnabled />);
  await screen.findByRole('button', { name: '更新 P1–P4 数据' });
  const input = screen.getByLabelText('上传 P1–P4 工作簿');
  fireEvent.change(input, { target: { files: [new File(['x'], 'invalid.xlsx')] } });
  expect((await screen.findByRole('alert')).textContent).toContain('未覆盖现有数据');
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(0);
  invalid = false;
  fireEvent.change(input, { target: { files: [new File(['x'], 'valid.xlsx')] } });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('请刷新首页后重新上传'));
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
});

it('explains disabled upload to viewers and does not submit unsupported file types', async () => {
  const data = dashboardFixture();
  data.can_edit = false;
  const fetch = vi.fn(async () => respond(data));
  vi.stubGlobal('fetch', fetch);
  const { unmount } = render(<HomePage dashboardEnabled />);
  await screen.findByText('品牌总数');
  expect(screen.getByRole('button', { name: '更新 P1–P4 数据' }).disabled).toBe(true);
  expect(screen.getByText('当前账号仅可查看。更新 P1–P4 数据需由看板维护人操作。')).toBeTruthy();
  expect(screen.queryByLabelText('上传 P1–P4 工作簿')).toBeNull();
  unmount(); data.can_edit = true;
  render(<HomePage dashboardEnabled />);
  await screen.findByRole('button', { name: '更新 P1–P4 数据' });
  fireEvent.change(screen.getByLabelText('上传 P1–P4 工作簿'), { target: { files: [new File(['x'], 'data.json')] } });
  expect((await screen.findByRole('alert')).textContent).toContain('.xlsx');
  expect(fetch.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
});
