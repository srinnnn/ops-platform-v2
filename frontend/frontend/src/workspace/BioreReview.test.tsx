import React from 'react';
import { createHash, webcrypto } from 'node:crypto';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BioreReview from './BioreReview';
import { bioreApp, bioreBrand, taskDetail, taskPage } from '../api/p4';

vi.mock('./ReviewArchive', () => ({ default: () => null }));
const employee = 'employee-sample';
const row = {
  task_id: 'review-1',
  application_id: bioreApp,
  brand_id: bioreBrand,
  employee_id: employee,
  execution_state: 'COMPLETED',
  review_outcome: 'FAIL',
};
const standard = {
  standard_id: 'standard-1',
  version: '2',
  name: '礼品核查',
  sha256: 'a'.repeat(64),
  available: true,
};
const resolveJson = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data)));
function CurrentLocation() {
  return <output data-testid="location">{useLocation().search}</output>;
}
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal('crypto', webcrypto);
});
const source = {
  name: 'sample.xlsx',
  size: 4,
  sha256: createHash('sha256').update('test').digest('hex'),
};
const upload = {
  ...source,
  file_id: 'core-original-1',
  sheets: ['商品'],
  options: [
    {
      id: 'block',
      block_id: 'block1',
      item_rows: 2,
      sheet: '商品',
      start_row: 2,
      end_row: 3,
      columns: { item_id: 'A', activity_price: 'B' },
      period: { start: '2026-11-20T00:00', end: '2026-11-25T23:59' },
    },
  ],
};
const awaiting = { ...row, execution_state: 'AWAITING_CONFIRMATION', source: upload };
const unuploaded = { ...row, execution_state: 'AWAITING_UPLOAD', source };
function preparation(url: URL, method: string | undefined = undefined) {
  if (url.pathname.endsWith('/device')) return resolveJson({ state: 'READY', message: '在线' });
  if (url.pathname.includes('/service-task-bindings/'))
    return resolveJson({ binding_id: 'b1', revision: 1, expires_at: '2099-01-01T00:00:00Z' });
  if (url.pathname.endsWith('/drafts'))
    return resolveJson({ task_id: row.task_id, state: 'AWAITING_UPLOAD', source });
  if (url.pathname.endsWith('/original')) return resolveJson(awaiting);
  if (url.pathname.endsWith('/review-1') && method === 'GET') return resolveJson(awaiting);
  if (url.pathname.endsWith('/preview'))
    return resolveJson({
      input_manifest_ref: 'input1',
      standard,
      entries: [{ item_id: 'sample' }],
      gift_rules: [],
      warnings: [],
    });
}
function selectWorkbook() {
  const file = new File(['test'], 'sample.xlsx');
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('test').buffer });
  fireEvent.change(screen.getByLabelText('上传机制表（XLSX）'), { target: { files: [file] } });
}
async function prepare() {
  await screen.findByText('助手已连接');
  selectWorkbook();
  await screen.findByLabelText('店铺名称');
  fireEvent.change(screen.getByLabelText('店铺名称'), { target: { value: 'shop1' } });
  fireEvent.click(screen.getByText('预览商品和规则'));
  await screen.findByRole('button', { name: '确认并开始复查' });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each(['disconnect', 'conflict'])(
  'recovers confirmation after %s and remount using only the original task',
  async (failure) => {
    let checked = false;
    let confirmationCount = 0;
    const transport = vi.fn((path: string, opts: RequestInit) => {
      const url = new URL(path, 'https://portal.invalid');
      if (url.pathname.endsWith('/confirmation')) {
        confirmationCount++;
        expect(opts.method).toBe('PUT');
        expect(JSON.parse(String(opts.body))).toEqual({ input_manifest_ref: 'input1' });
        if (failure === 'conflict')
          return Promise.resolve(new Response(JSON.stringify({ outcome: 'NOT_APPLIED' }), { status: 409 }));
        return Promise.reject(new TypeError('connection closed'));
      }
      if (url.pathname.endsWith('/review-1') && checked) {
        return resolveJson({ ...row, source: upload, input_manifest_ref: 'input1' });
      }
      return preparation(url, opts.method) ?? resolveJson({ items: [], next_cursor: null });
    });
    vi.stubGlobal('fetch', transport);
    const props = { employee, canCreate: true, onDenied: vi.fn() };
    const view = render(
      <MemoryRouter>
        <BioreReview {...props} />
        <CurrentLocation />
      </MemoryRouter>,
    );
    await prepare();
    fireEvent.click(screen.getByText('确认并开始复查'));
    await screen.findByText('确认或派发尚未完成，系统将继续核对原任务。');
    expect(confirmationCount).toBe(1);
    view.unmount();
    checked = true;
    render(
      <MemoryRouter>
        <BioreReview {...props} />
        <CurrentLocation />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText('上传机制表（XLSX）').closest('fieldset')?.disabled).toBe(true);
    fireEvent.click(screen.getByText('查回原任务'));
    await screen.findByText('未通过');
    expect(screen.getByText('执行完成')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?task_id=review-1'));
    expect(confirmationCount).toBe(1);
    expect(sessionStorage.length).toBe(0);
  },
);

it('does not dispatch a different frozen preview after a concurrent confirmation', async () => {
  let confirmedElsewhere = false;
  const transport = vi.fn((path: string, opts: RequestInit) => {
    const url = new URL(path, 'https://portal.invalid');
    if (url.pathname.endsWith('/confirmation')) {
      confirmedElsewhere = true;
      return Promise.resolve(new Response('{}', { status: 409 }));
    }
    if (confirmedElsewhere && url.pathname.endsWith('/tasks/review-1')) {
      return resolveJson({ ...awaiting, execution_state: 'PREPARED', input_manifest_ref: 'other-input' });
    }
    return preparation(url, opts.method) ?? resolveJson({ items: [], next_cursor: null });
  });
  vi.stubGlobal('fetch', transport);
  render(
    <MemoryRouter>
      <BioreReview employee={employee} canCreate onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  await prepare();
  fireEvent.click(screen.getByText('确认并开始复查'));
  await screen.findByText('确认或派发尚未完成，系统将继续核对原任务。');
  fireEvent.click(screen.getByText('查回原任务'));
  await screen.findByText('该任务已确认了另一份预览，请先核对当前任务。');
  expect(transport.mock.calls.some(([path]) => path.endsWith('/dispatch'))).toBe(false);
});

it.each([
  { ...row, employee_id: 'other' },
  { ...row, task_id: 'other' },
  { ...row, brand_id: 'other' },
  { ...row, application_id: 'other' },
])('rejects a mismatched detail before rendering', async (data) => {
  vi.stubGlobal('fetch', () => resolveJson(data));
  await expect(taskDetail(row.task_id, employee, new AbortController().signal)).rejects.toThrow();
});

it.each(['draft-a', undefined])('preserves an explicit task when an older upload is pending (%s)', async (taskId) => {
  const key = 'portal:p4:create:' + JSON.stringify([employee, bioreBrand, bioreApp]) + ':input';
  localStorage.setItem(key, JSON.stringify({ ...source, key: 'old-upload', task_id: taskId }));
  const calls: URL[] = [];
  vi.stubGlobal('fetch', (path: string) => {
    const url = new URL(path, 'https://portal.invalid');
    calls.push(url);
    if (url.pathname.endsWith('/' + row.task_id)) return resolveJson(row);
    return resolveJson({ items: [], next_cursor: null });
  });
  render(
    <MemoryRouter initialEntries={['/workspace/p4?task_id=review-1']}>
      <BioreReview employee={employee} canCreate onDenied={vi.fn()} />
      <CurrentLocation />
    </MemoryRouter>,
  );
  await screen.findByText('未通过');
  expect(screen.getByTestId('location').textContent).toBe('?task_id=review-1');
  expect(calls.some(url => url.pathname.endsWith('/draft-a') || url.searchParams.has('idempotency_key'))).toBe(false);
  expect(localStorage.getItem(key)).toBeTruthy();
});

it('opens a task deep link, refreshes its status and ignores a late response to an earlier read', async () => {
  let reads = 0;
  let release: (response: Response) => void = () => {};
  const transport = vi.fn((path: string) => {
    if (path.includes('/review-1?')) {
      reads++;
      if (reads === 1)
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      return resolveJson({ ...row, execution_state: reads === 2 ? 'RUNNING' : 'COMPLETED' });
    }
    return resolveJson({ items: [], next_cursor: null });
  });
  vi.stubGlobal('fetch', transport);
  render(
    <MemoryRouter initialEntries={['/brands/p4?task_id=review-1']}>
      <BioreReview employee={employee} canCreate={true} onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  await waitFor(() => expect(reads).toBe(1));
  fireEvent.click(screen.getByRole('button', { name: '刷新任务详情' }));
  await screen.findByText('执行中');
  expect(screen.getByRole('progressbar', { name: '复查执行进度' }).getAttribute('aria-valuenow')).toBe('3');
  release(new Response(JSON.stringify({ ...row, execution_state: 'FAILED' })));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('执行完成');
  expect(screen.getByRole('progressbar', { name: '复查执行进度' }).getAttribute('aria-valuenow')).toBe('4');
  expect(screen.queryByText('执行失败')).toBeNull();
});

it.each([
  ['AWAITING_UPLOAD', '待保存原表'],
  ['AWAITING_CONFIRMATION', '待核对并开始'],
])('shows draft state %s in the preparation stage', async (state, label) => {
  vi.stubGlobal('fetch', (path: string) =>
    path.includes('/review-1?')
      ? resolveJson({ ...row, execution_state: null, state })
      : resolveJson({ items: [], next_cursor: null }),
  );
  render(
    <MemoryRouter initialEntries={['/brands/p4?task_id=review-1']}>
      <BioreReview employee={employee} canCreate={false} onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  const bar = await screen.findByRole('progressbar', { name: '复查执行进度' });
  expect(bar.getAttribute('aria-valuenow')).toBe('1');
  expect(bar.getAttribute('aria-valuetext')).toContain(label);
});

it.each([
  ['WAITING_LOGIN', '等待登录'],
  ['FAILED', '执行失败'],
  ['CANCELLED', '已取消'],
  ['UNKNOWN', '待确认'],
])('shows %s without guessing an execution phase', async (execution_state, label) => {
  vi.stubGlobal('fetch', (path: string) =>
    path.includes('/review-1?')
      ? resolveJson({ ...row, execution_state })
      : resolveJson({ items: [], next_cursor: null }),
  );
  render(
    <MemoryRouter initialEntries={['/brands/p4?task_id=review-1']}>
      <BioreReview employee={employee} canCreate={false} onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  const bar = await screen.findByRole('progressbar', { name: '复查执行进度' });
  expect(bar.getAttribute('aria-valuetext')).toBe(label);
  expect(bar.hasAttribute('aria-valuenow')).toBe(false);
});

it('keeps platform task creation behind durable submission key storage', async () => {
  const transport = vi.fn(
    (path: string, opts: RequestInit) =>
      preparation(new URL(path, 'https://portal.invalid'), opts.method) ?? resolveJson({ items: [], next_cursor: null }),
  );
  vi.stubGlobal('fetch', transport);
  render(
    <MemoryRouter>
      <BioreReview employee={employee} canCreate onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByText('助手已连接');
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw Error('quota');
  });
  try {
    selectWorkbook();
    await screen.findByText('quota');
    expect(transport.mock.calls.filter(([path]) => path.endsWith('/drafts'))).toHaveLength(0);
  } finally {
    save.mockRestore();
  }
});

it('creates and binds at upload and dispatches only after confirmation of the same task', async () => {
  const sequence: string[] = [];
  let dispatched = false;
  const transport = vi.fn((path: string, opts: RequestInit) => {
    const url = new URL(path, 'https://portal.invalid');
    if (url.pathname.endsWith('/drafts') && opts.method === 'POST') {
      sequence.push('create');
      expect(JSON.parse(String(opts.body))).toEqual({ filename: source.name, size: source.size, sha256: source.sha256 });
      return resolveJson({ task_id: row.task_id, state: 'AWAITING_UPLOAD', source });
    }
    if (url.pathname.endsWith('/intent')) {
      sequence.push('intent');
      return resolveJson({});
    }
    if (url.pathname.includes('/service-task-bindings/')) {
      sequence.push('bind');
      expect(opts.method).toBe('PUT');
      expect(JSON.parse(String(opts.body))).toEqual({
        module_id: 'P4',
        brand_id: bioreBrand,
        application_id: bioreApp,
      });
      return resolveJson({ binding_id: 'b1', revision: 1, expires_at: '2099-01-01T00:00:00Z' });
    }
    if (url.pathname.endsWith('/original')) {
      sequence.push('upload');
      expect(opts.method).toBe('PUT');
      expect(opts.body).toBeInstanceOf(File);
      return resolveJson(awaiting);
    }
    if (url.pathname.endsWith('/confirmation')) {
      sequence.push('confirm');
      expect(url.pathname).toContain('/review-1/');
      return resolveJson({ ...awaiting, execution_state: 'PREPARED', input_manifest_ref: 'input1' });
    }
    if (url.pathname.endsWith('/dispatch')) {
      sequence.push('dispatch');
      dispatched = true;
      return resolveJson({});
    }
    if (url.pathname.endsWith('/review-1'))
      return resolveJson({ ...awaiting, execution_state: dispatched ? 'QUEUED' : 'AWAITING_CONFIRMATION' });
    return preparation(url, opts.method) ?? resolveJson({ items: [], next_cursor: null });
  });
  vi.stubGlobal('fetch', transport);
  render(
    <MemoryRouter>
      <BioreReview employee={employee} canCreate onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  await prepare();
  expect(sequence).toEqual(['create', 'bind', 'upload']);
  fireEvent.click(screen.getByText('确认并开始复查'));
  await screen.findByText('排队中');
  expect(screen.getByRole('progressbar', { name: '复查执行进度' }).getAttribute('aria-valuenow')).toBe('2');
  expect(sequence).toEqual(['create', 'bind', 'upload', 'confirm', 'bind', 'dispatch']);
});

it('recovers a draft create lost before reaching P4 with the original upload key', async () => {
  const posts: { body: string; key: string | null }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, opts: RequestInit) => {
      const url = new URL(path, 'https://portal.invalid');
      if (url.pathname.endsWith('/drafts') && opts.method === 'POST') {
        posts.push({ body: String(opts.body), key: new Headers(opts.headers).get('Idempotency-Key') });
        return posts.length === 1
          ? Promise.reject(new TypeError('offline'))
          : resolveJson({ task_id: row.task_id, state: 'AWAITING_UPLOAD', source });
      }
      return preparation(url, opts.method) ?? resolveJson({ items: [], next_cursor: null });
    }),
  );
  const props = { employee, canCreate: true, onDenied: vi.fn() };
  const view = render(
    <MemoryRouter>
      <BioreReview {...props} />
    </MemoryRouter>,
  );
  await screen.findByText('助手已连接');
  selectWorkbook();
  await screen.findByText('offline');
  view.unmount();
  render(
    <MemoryRouter>
      <BioreReview {...props} />
    </MemoryRouter>,
  );
  await screen.findByText('助手已连接');
  selectWorkbook();
  await screen.findByLabelText('店铺名称');
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
});

it('recovers the same task when the original upload response is lost', async () => {
  let committed = false;
  const transport = vi.fn((path: string, opts: RequestInit) => {
    const url = new URL(path, 'https://portal.invalid');
    if (url.pathname.endsWith('/original')) {
      committed = true;
      return Promise.reject(new TypeError('offline'));
    }
    if (url.pathname.endsWith('/tasks/review-1')) return resolveJson(committed ? awaiting : unuploaded);
    return preparation(url, opts.method) ?? resolveJson({ items: [], next_cursor: null });
  });
  vi.stubGlobal('fetch', transport);
  render(
    <MemoryRouter>
      <BioreReview employee={employee} canCreate onDenied={vi.fn()} />
      <CurrentLocation />
    </MemoryRouter>,
  );
  await screen.findByText('助手已连接');
  selectWorkbook();
  await screen.findByLabelText('店铺名称');
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?task_id=review-1'));
  expect(transport.mock.calls.filter(([path]) => path.endsWith('/drafts'))).toHaveLength(1);
  expect(transport.mock.calls.filter(([path]) => path.endsWith('/dispatch'))).toHaveLength(0);
});

it('repairs a draft with a missing Core intent using the same task ID', async () => {
  const sequence: string[] = [];
  const transport = vi.fn((path: string, opts: RequestInit) => {
    const url = new URL(path, 'https://portal.invalid');
    if (url.pathname.includes('/service-task-bindings/')) {
      sequence.push('binding');
      if (sequence.length === 1) {
        return Promise.resolve(new Response(JSON.stringify({ error: { code: 'RESOURCE_NOT_FOUND' } }), { status: 404 }));
      }
    }
    if (url.pathname.endsWith('/intent')) {
      expect(url.pathname).toContain('/review-1/');
      sequence.push('intent');
      return resolveJson({ task_id: row.task_id });
    }
    if (url.pathname.endsWith('/original')) sequence.push('upload');
    return preparation(url, opts.method) ?? resolveJson({ items: [], next_cursor: null });
  });
  vi.stubGlobal('fetch', transport);
  render(
    <MemoryRouter>
      <BioreReview employee={employee} canCreate onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByText('助手已连接');
  selectWorkbook();
  await screen.findByLabelText('店铺名称');
  expect(sequence).toEqual(['binding', 'intent', 'binding', 'upload']);
  expect(transport.mock.calls.filter(([path]) => path.endsWith('/drafts'))).toHaveLength(1);
});

it('passes only selected product rows to preview and invalidates the frozen review when its mapping changes', async () => {
  let body: Record<string, unknown> = {};
  vi.stubGlobal('fetch', (path: string, opts: RequestInit) => {
    const url = new URL(path, 'https://portal.invalid');
    if (url.pathname.endsWith('/preview')) body = JSON.parse(String(opts.body));
    if (url.pathname.endsWith('/tasks/review-1') || url.pathname.endsWith('/original')) {
      const withRows = { ...upload, options: [{ ...upload.options[0], row_numbers: [2, 3] }] };
      return resolveJson({ ...awaiting, source: withRows });
    }
    return preparation(url, opts.method) ?? resolveJson({ items: [], next_cursor: null });
  });
  render(
    <MemoryRouter>
      <BioreReview employee={employee} canCreate onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  await prepare();
  fireEvent.change(screen.getByLabelText('起始行'), { target: { value: '3' } });
  expect(screen.queryByRole('button', { name: '确认并开始复查' })).toBeNull();
  fireEvent.click(screen.getByText('预览商品和规则'));
  await screen.findByRole('button', { name: '确认并开始复查' });
  expect(body.block_id).toBe('block1');
  expect(body.row_numbers).toEqual([3]);
});

it('automatically previews a recognized option whose item_rows gives a count', async () => {
  vi.stubGlobal(
    'fetch',
    (path: string, opts: RequestInit) => {
      const url = new URL(path, 'https://portal.invalid');
      if (url.pathname.endsWith('/preview')) expect(JSON.parse(String(opts.body)).row_numbers).toBeUndefined();
      return preparation(url, opts.method) ?? resolveJson({ items: [], next_cursor: null });
    },
  );
  render(
    <MemoryRouter>
      <BioreReview employee={employee} canCreate onDenied={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByText('助手已连接');
  selectWorkbook();
  expect(await screen.findByRole('button', { name: '确认并开始复查' })).toBeTruthy();
});

it('accepts compact Core-backed task list sources and still requires mappings on task details', async () => {
  const summary = { ...awaiting, source: { ...source, file_id: upload.file_id } };
  const fetch = vi.fn()
    .mockImplementationOnce(() => resolveJson({ items: [summary], next_cursor: '125' }))
    .mockImplementationOnce(() => resolveJson(summary))
    .mockImplementationOnce(() => resolveJson(awaiting));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  await expect(taskPage(employee, signal)).resolves.toEqual({ items: [summary], next: '125' });
  await expect(taskDetail(row.task_id, employee, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(taskDetail(row.task_id, employee, signal)).resolves.toEqual(awaiting);
});
