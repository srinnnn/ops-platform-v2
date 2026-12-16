import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import PilotHandoffPage from './PilotHandoffPage';
import { clearPilotLogin, parsePilotHandoff, pendingPilotLoginPath, rememberPilotLogin, pilotLaunchUrl } from './pilotHandoff';

const scope = { brand_id: 'test-brand', application_id: 'p4-anf-hco-review', task_id: 'task-123', code_challenge: 'A'.repeat(43) };
const hash = '#' + new URLSearchParams(scope);
const path = '/api/core/v1/automation/my-review-session-grants';

test('原AF入口保留，新三品牌统一使用同一客户端协议', () => {
  for (const brand of ['e4df136a99874a164cf5910e8f8921c9', 'ac21743329a6a4f80f7be4438c19c5ef']) {
    const url = new URL(pilotLaunchUrl({ brand_id: brand, application_id: 'p4-anf-hco-review', task_id: 'task-123' }));
    expect(url.protocol).toBe('ops-p4-review:');
    expect(url.hostname).toBe('start');
    expect(Object.fromEntries(url.searchParams)).toEqual({ brand_id: brand, application_id: 'p4-anf-hco-review', task_id: 'task-123' });
  }
  for(const application_id of ['p4-bape-price-verification','p4-rapido-review','p4-columbia-review'] as const)
    expect(pilotLaunchUrl({brand_id:'synthetic',application_id,task_id:'task-123'})).toContain('ops-p4-review://start?');
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function openHandoff(response: () => Response, csrf = true) {
  vi.spyOn(document, 'cookie', 'get').mockReturnValue(csrf ? '__Host-ops-core-csrf=synthetic-csrf' : '');
  const fetcher = vi.fn(async (url: string, _options: RequestInit) => url === path
    ? response()
    : Response.json({brand_id: 'test-brand', name: '试点品牌', status: 'ACTIVE'}));
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter><PilotHandoffPage handoff={parsePilotHandoff(hash)}/></MemoryRouter>);
  return fetcher;
}

test('requires explicit consent, sends only the scoped challenge with current CSRF and links to the same task', async () => {
  const fetcher = openHandoff(() => Response.json({ expires_at: new Date(Date.now() + 60_000).toISOString() }));
  await screen.findByText('试点品牌 · 活动复查 · 任务 task-123');
  expect(fetcher.mock.calls.filter(([url]) => url === path)).toHaveLength(0);
  const button = screen.getByRole('button', {name:'允许本机执行'});
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText('已授权。执行程序领取任务后，进度会更新在原任务。');
  const requests = fetcher.mock.calls.filter(([url]) => url === path);
  expect(requests).toHaveLength(1);
  const options = requests[0][1];
  expect(options).toMatchObject({method:'POST', credentials:'same-origin', redirect:'error'});
  expect(new Headers(options.headers).get('X-CSRF-Token')).toBe('synthetic-csrf');
  expect(JSON.parse(String(options.body))).toEqual(scope);
  expect(screen.getByRole('link', {name:'返回任务'}).getAttribute('href')).toBe(
    '/brands/test-brand/applications/p4-anf-hco-review?task_id=task-123',
  );
});

test('does not send the grant when the employee CSRF cookie is missing', async () => {
  const fetcher = openHandoff(() => Response.json({}), false);
  fireEvent.click(await screen.findByRole('button', {name:'允许本机执行'}));
  expect(screen.getByRole('alert').textContent).toContain('请重新登录');
  expect(fetcher.mock.calls.filter(([url]) => url === path)).toHaveLength(0);
});

test.each([
  [409, 'REVIEW_START_CONFLICT', '本次任务已登记自动执行'],
  [409, 'REVIEW_TASK_NOT_QUEUED', '任务已被领取、正在执行或已结束'],
  [403, 'PERMISSION_DENIED', '当前账号无法授权这笔复核任务'],
  [404, 'HTTP_404', '本机接续暂不可用'],
  [503, 'REVIEW_CLOSURE_TRUST_UNAVAILABLE', '本品牌的本机授权暂不可用'],
])('rejects an unavailable handoff using the returned task status %i', async (status, code, message) => {
  const fetcher = openHandoff(() => Response.json({error:{code,outcome:'NOT_APPLIED'}}, {status}));
  fireEvent.click(await screen.findByRole('button', {name:'允许本机执行'}));
  const notice = await screen.findByRole('alert');
  expect(notice.textContent).toContain(message);
  expect(screen.queryByRole('button', {name:'允许本机执行'})).toBeNull();
  expect(fetcher.mock.calls.filter(([url]) => url === path)).toHaveLength(1);
  expect(screen.getByRole('link', {name:'返回任务'})).toBeTruthy();
});

test('rejects malformed fragments, duplicate fields, unsupported apps and noncanonical challenges', () => {
  expect(parsePilotHandoff(hash + '&task_id=other')).toBeNull();
  expect(parsePilotHandoff(hash.replace('test-brand', '..'))).toBeNull();
  expect(parsePilotHandoff(hash.replace('p4-anf-hco-review', 'p4-biore-review'))).toBeNull();
  expect(parsePilotHandoff(hash.slice(0,-1)+'B')).toBeNull();
});

test('stores only a short-lived public SSO continuation in the current tab and clears it after return', () => {
  vi.spyOn(Date, 'now').mockReturnValue(10_000);
  rememberPilotLogin(hash);
  expect(pendingPilotLoginPath()).toBe('/p4/connect' + hash);
  expect(localStorage.length).toBe(0);
  clearPilotLogin();
  expect(pendingPilotLoginPath()).toBeNull();
  rememberPilotLogin(hash);
  vi.spyOn(Date, 'now').mockReturnValue(200_000);
  expect(pendingPilotLoginPath()).toBeNull();
});
