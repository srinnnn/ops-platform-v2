// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {act, screen} from '@testing-library/react';

let root;
vi.mock('react-dom/client', async importOriginal => {
  const client = await importOriginal();
  return {...client, createRoot(container) {
    root = client.createRoot(container);
    return root;
  }};
});
afterEach(() => {
  root?.unmount();
  document.getElementById('root')?.remove();
  window.history.replaceState({}, '', '/');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('登录后打开工作总览和插件下载，联网恢复和定时刷新不启动业务通信', async () => {
  const container = document.createElement('div');
  container.id = 'root';
  document.body.appendChild(container);
  window.history.replaceState({}, '', '/login');
  vi.useFakeTimers({toFake:['setInterval', 'clearInterval']});
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const listen = vi.spyOn(window, 'addEventListener');
  const send = vi.spyOn(window, 'postMessage');
  const request = vi.fn(async path => Response.json(path === '/api/core/v1/me' ? {
    employee_id:'synthetic-employee', name:'测试员工', status:'ACTIVE', revision:1, is_superadmin:false,
  } : {items:[], next_cursor:null}));
  vi.stubGlobal('fetch', request);

  await import('./main.jsx');
  await screen.findByText('今天，把重要的工作交给系统。');
  expect(location.pathname).toBe('/workspace');
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60000);
    window.history.pushState({}, '', '/downloads');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await screen.findByText('暂无有效的 Chrome 扩展登记。');
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60000);
  });
  expect(request.mock.calls.some(([url]) => url === '/api/core/v1/me/device-bindings?client=chrome')).toBe(true);
  expect(request.mock.calls.every(([url, options]) =>
    url.startsWith('/api/core/v1/') && (options?.method ?? 'GET') === 'GET')).toBe(true);
  expect.soft(listen.mock.calls.filter(([event]) => event === 'message')).toHaveLength(0);
  expect.soft(send.mock.calls.filter(([data]) => data?.type?.startsWith('OPS_'))).toHaveLength(0);
}, 30000);
