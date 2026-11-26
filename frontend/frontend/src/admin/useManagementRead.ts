import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type CorePage } from '../api/core';

interface ReadState<T> {
  scope: string;
  rows: T[];
  loading: boolean;
  error: ApiError | null;
  notice: string;
  nextCursor: string | null;
}

function initial<T>(scope: string): ReadState<T> {
  return { scope, rows: [], loading: !!scope, error: null, notice: '', nextCursor: null };
}

export default function useManagementRead<T>(scope: string, read: (cursor: string | null, signal: AbortSignal) => Promise<CorePage<T>>) {
  const [state, setState] = useState<ReadState<T>>(() => initial<T>(''));
  const request = useRef<AbortController | null>(null);
  const activeScope = useRef('');
  const availableCursor = useRef<string | null>(null);

  const load = useCallback(async (cursor: string | null) => {
    if (!scope || activeScope.current !== scope || request.current) return;
    if (cursor !== null && cursor !== availableCursor.current) return;
    availableCursor.current = null;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    let replace = cursor === null;
    let notice = '';
    setState(previous => ({ ...(previous.scope === scope ? previous : initial<T>(scope)), loading: true, error: null, notice: '', nextCursor: null }));
    try {
      let result: CorePage<T>;
      try {
        result = await read(cursor, signal);
      } catch (error) {
        if (signal.aborted || cursor === null || !(error instanceof ApiError) || error.outcome === 'UNKNOWN'
            || !['CURSOR_INVALID', 'CURSOR_CONFLICT'].includes(error.code)) throw error;
        replace = true;
        notice = '分页已失效，已从第一页重新读取。';
        result = await read(null, signal);
      }
      if (signal.aborted) return;
      availableCursor.current = result.next_cursor;
      setState(previous => ({ scope, rows: replace ? result.items : [...previous.rows, ...result.items], loading: false, error: null, notice, nextCursor: result.next_cursor }));
    } catch (error) {
      if (signal.aborted) return;
      const failure = error instanceof ApiError ? error : new ApiError(0, 'INVALID_RESPONSE');
      const denied = failure.status === 401 || failure.status === 403 || failure.status === 404;
      // A failed continuation may already have consumed the cursor, even with NOT_APPLIED.
      setState(previous => ({ scope, rows: denied ? [] : previous.rows, loading: false, error: failure, notice: '', nextCursor: null }));
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [read, scope]);

  useEffect(() => {
    activeScope.current = scope;
    setState(initial<T>(scope));
    void load(null);
    return () => {
      activeScope.current = '';
      availableCursor.current = null;
      request.current?.abort();
      request.current = null;
    };
  }, [load, scope]);

  const current = state.scope === scope ? state : initial<T>(scope);
  return {
    ...current,
    reload: () => void load(null),
    loadMore: () => { if (current.nextCursor !== null) void load(current.nextCursor); },
  };
}
