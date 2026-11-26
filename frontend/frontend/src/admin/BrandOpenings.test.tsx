// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, coreAll, type CorePage } from '../api/core';
import { readOpenings, type Opening } from '../api/management';
import BrandOpenings from './BrandOpenings';

vi.mock('../api/core', async importOriginal => ({
  ...await importOriginal<typeof import('../api/core')>(),
  coreAll: vi.fn(),
}));
vi.mock('../api/management', () => ({ readOpenings: vi.fn() }));

const firstBrand = { brand_id: 'brand-one', name: '合成品牌一' };
const secondBrand = { brand_id: 'brand-two', name: '合成品牌二' };
const openings = vi.mocked(readOpenings);
const catalog = vi.mocked(coreAll);

function opening(applicationId: string, fields: Partial<Opening> = {}): Opening {
  return {
    brand_id: firstBrand.brand_id,
    application_id: applicationId,
    module_id: 'P1',
    application_active: true,
    configured: true,
    enabled: true,
    revision: 2,
    brand_access_epoch: 8,
    ...fields,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks();
  catalog.mockResolvedValue([]);
});
afterEach(cleanup);

describe('brand application openings', () => {
  it('reads the configured state separately from global status and leaves absent revision empty', async () => {
    catalog.mockResolvedValue([{ application_id: 'opened', name: '合成应用甲' }]);
    openings.mockResolvedValue({
      items: [opening('opened', { application_active: false }), opening('closed', { enabled: false }),
        opening('unconfigured', { configured: false, enabled: null, revision: null })],
      next_cursor: null,
    });
    render(<BrandOpenings brand={firstBrand} />);
    const opened = within(await screen.findByRole('row', { name: /合成应用甲 opened/ }));
    expect(opened.getByText('已开通')).toBeTruthy();
    expect(opened.getByText('全局停用')).toBeTruthy();
    const closed = within(screen.getByRole('row', { name: /目录未找到名称 closed/ }));
    expect(closed.getByText('已关闭')).toBeTruthy();
    const unconfigured = within(screen.getByRole('row', { name: /目录未找到名称 unconfigured/ }));
    expect(unconfigured.getByText('未配置')).toBeTruthy();
    expect(unconfigured.getByText('—')).toBeTruthy();
    expect(unconfigured.getByText('8')).toBeTruthy();
  });

  it('keeps openings visible when the application catalog fails and retries only the catalog', async () => {
    openings.mockResolvedValue({ items: [opening('opened')], next_cursor: null });
    catalog.mockRejectedValueOnce(new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'catalog-request'))
      .mockResolvedValueOnce([{ application_id: 'opened', name: '恢复的应用名称' }]);
    render(<BrandOpenings brand={firstBrand} />);
    expect((await screen.findByRole('alert')).textContent).toContain('catalog-request');
    expect(await screen.findByText('应用目录暂不可用')).toBeTruthy();
    expect(screen.getByText('已开通')).toBeTruthy();
    expect(screen.queryByText('当前没有应用开通记录。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重新读取应用目录' }));
    expect(await screen.findByText('恢复的应用名称')).toBeTruthy();
    expect(openings).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])('hides records and pagination after the catalog returns %s', async status => {
    const delayedCatalog = deferred<never>();
    const recoveryRead = deferred<CorePage<Opening>>();
    catalog.mockReturnValueOnce(delayedCatalog.promise).mockResolvedValueOnce([]);
    openings.mockResolvedValueOnce({ items: [opening('previous-app')], next_cursor: 'previous-cursor' })
      .mockReturnValueOnce(recoveryRead.promise);
    render(<BrandOpenings brand={firstBrand} />);
    expect(await screen.findByText('previous-app')).toBeTruthy();
    expect(screen.getByRole('button', { name: '加载更多开通记录' })).toBeTruthy();
    await act(async () => delayedCatalog.reject(new ApiError(status, 'PERMISSION_DENIED', 'denied-catalog')));
    expect(screen.getByRole('alert').textContent).toContain('denied-catalog');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: '加载更多开通记录' })).toBeNull();
    expect(screen.queryByText('当前没有应用开通记录。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重新检查访问权限' }));
    expect(screen.queryByText('previous-app')).toBeNull();
    expect(openings.mock.calls[1].slice(0, 2)).toEqual([firstBrand.brand_id, null]);
    await act(async () => recoveryRead.resolve({ items: [opening('current-app')], next_cursor: null }));
    expect(await screen.findByText('current-app')).toBeTruthy();
    expect(screen.queryByText('previous-app')).toBeNull();
  });

  it('cancels the prior scope and drops late opening and catalog responses', async () => {
    const firstPage = deferred<CorePage<Opening>>();
    const firstCatalog = deferred<{ application_id: string; name: string }[]>();
    openings.mockReturnValueOnce(firstPage.promise).mockResolvedValueOnce({
      items: [opening('new-app', { brand_id: secondBrand.brand_id })], next_cursor: null,
    });
    catalog.mockReturnValueOnce(firstCatalog.promise)
      .mockResolvedValueOnce([{ application_id: 'new-app', name: '当前品牌应用' }]);
    const { rerender } = render(<BrandOpenings brand={firstBrand} />);
    await waitFor(() => expect(openings).toHaveBeenCalledTimes(1));
    const oldRead = openings.mock.calls[0][2];
    const oldCatalog = catalog.mock.calls[0][1];
    rerender(<BrandOpenings brand={secondBrand} />);
    expect(await screen.findByText('当前品牌应用')).toBeTruthy();
    expect(oldRead.aborted).toBe(true);
    expect(oldCatalog?.aborted).toBe(true);
    await act(async () => {
      firstPage.resolve({ items: [opening('old-app')], next_cursor: null });
      firstCatalog.resolve([{ application_id: 'old-app', name: '旧品牌应用' }]);
    });
    expect(screen.queryByText('旧品牌应用')).toBeNull();
    expect(screen.queryByText('old-app')).toBeNull();
    expect(screen.getByText('当前品牌应用')).toBeTruthy();
  });

  it('appends a new page using the supplied cursor without reloading the catalog', async () => {
    openings.mockResolvedValueOnce({ items: [opening('first-app')], next_cursor: 'cursor:one' })
      .mockResolvedValueOnce({ items: [opening('next-app')], next_cursor: null });
    render(<BrandOpenings brand={firstBrand} />);
    fireEvent.click(await screen.findByRole('button', { name: '加载更多开通记录' }));
    expect(await screen.findByText('next-app')).toBeTruthy();
    expect(screen.getByText('first-app')).toBeTruthy();
    expect(openings.mock.calls[1].slice(0, 2)).toEqual([firstBrand.brand_id, 'cursor:one']);
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  it('abandons an unknown continuation and starts a separate first-page read on request', async () => {
    openings.mockResolvedValueOnce({ items: [opening('first-app')], next_cursor: 'unknown-cursor' })
      .mockRejectedValueOnce(new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'unknown-page', 'UNKNOWN'))
      .mockResolvedValueOnce({ items: [opening('replacement-app')], next_cursor: null });
    render(<BrandOpenings brand={firstBrand} />);
    fireEvent.click(await screen.findByRole('button', { name: '加载更多开通记录' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('unknown-page');
    expect(alert.textContent).toContain('原游标已弃用');
    expect(openings).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: '加载更多开通记录' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '从第一页重新读取开通记录' }));
    expect(await screen.findByText('replacement-app')).toBeTruthy();
    expect(openings.mock.calls.map(call => call[1])).toEqual([null, 'unknown-cursor', null]);
  });
});
