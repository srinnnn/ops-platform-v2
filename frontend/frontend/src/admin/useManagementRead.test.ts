import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type CorePage } from '../api/core';
import useManagementRead from './useManagementRead';

function page(value: string, next_cursor: string | null = null): CorePage<string> {
  return { items: [value], next_cursor };
}

afterEach(cleanup);

describe('management cursor and scope handling', () => {
  it('preserves loaded records and consumes a next cursor once under repeated clicks', async () => {
    let resolveNext!: (value: CorePage<string>) => void;
    const read = vi.fn().mockResolvedValueOnce(page('first', 'next')).mockImplementationOnce(() => new Promise(resolve => { resolveNext = resolve; }));
    const { result } = renderHook(() => useManagementRead('brand-a', read));
    await waitFor(() => expect(result.current.rows).toEqual(['first']));
    const oldContinuation = result.current.loadMore;
    act(() => { result.current.loadMore(); result.current.loadMore(); });
    expect(result.current.rows).toEqual(['first']);
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => resolveNext(page('second')));
    expect(result.current.rows).toEqual(['first', 'second']);
    act(oldContinuation);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([[422, 'CURSOR_INVALID'], [409, 'CURSOR_CONFLICT']] as const)('restarts at page one after %s %s', async (status, code) => {
    const read = vi.fn().mockResolvedValueOnce(page('old', 'next')).mockRejectedValueOnce(new ApiError(status, code)).mockResolvedValueOnce(page('fresh', 'fresh-cursor'));
    const { result } = renderHook(() => useManagementRead('brand-a', read));
    await waitFor(() => expect(result.current.rows).toEqual(['old']));
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.rows).toEqual(['fresh']));
    expect(result.current.notice).toContain('第一页');
    expect(read.mock.calls.map(([cursor]) => cursor)).toEqual([null, 'next', null]);
  });

  it.each(['UNKNOWN', 'NOT_APPLIED'] as const)('keeps the previous page and discards a cursor after %s', async outcome => {
    const failure = new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'synthetic-id', outcome, true);
    const read = vi.fn().mockResolvedValueOnce(page('first', 'next')).mockRejectedValueOnce(failure).mockResolvedValueOnce(page('fresh'));
    const { result } = renderHook(() => useManagementRead('brand-a', read));
    await waitFor(() => expect(result.current.nextCursor).toBe('next'));
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.error).toBe(failure));
    expect(result.current.rows).toEqual(['first']);
    expect(result.current.nextCursor).toBeNull();
    act(() => result.current.loadMore());
    expect(read).toHaveBeenCalledTimes(2);
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.rows).toEqual(['fresh']));
    expect(read.mock.calls.map(([cursor]) => cursor)).toEqual([null, 'next', null]);
  });

  it('discards rows when Core denies access to the continuation', async () => {
    const read = vi.fn().mockResolvedValueOnce(page('first', 'next')).mockRejectedValueOnce(new ApiError(403, 'PERMISSION_DENIED'));
    const { result } = renderHook(() => useManagementRead('brand-a', read));
    await waitFor(() => expect(result.current.nextCursor).toBe('next'));
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.error?.status).toBe(403));
    expect(result.current.rows).toEqual([]);
  });

  it('aborts the old scope and ignores its late result', async () => {
    let resolveOld!: (value: CorePage<string>) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; })).mockResolvedValueOnce(page('current'));
    const { result, rerender } = renderHook(({ scope }) => useManagementRead(scope, read), { initialProps: { scope: 'employee-a/brand-a' } });
    rerender({ scope: 'employee-b/brand-b' });
    expect(read.mock.calls[0][1].aborted).toBe(true);
    await waitFor(() => expect(result.current.rows).toEqual(['current']));
    await act(async () => resolveOld(page('old')));
    expect(result.current.rows).toEqual(['current']);
  });
});
