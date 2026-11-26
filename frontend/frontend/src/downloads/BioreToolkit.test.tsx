import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import DownloadsPage from '../pages/DownloadsPage.jsx';
import { bioreBrand } from '../api/p4';

const other = { code: 'other', name: '其他品牌', tools: [] };
const brands = [other, { code: bioreBrand, name: '碧柔', tools: [] }];
const toolkitPath = '/api/core/v1/brand-toolkits/' + bioreBrand;
const worker = {
  id: 'biore-worker',
  available: true,
  version: '1.0',
  size: 123,
  sha256: 'b'.repeat(64),
  path: toolkitPath + '/biore-worker/content',
};
const chrome = { id: 'biore-chrome', available: false, path: null, sha256: null, size: null, version: null };
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState({}, '', '/');
});

it('shows signed-in employees the two Biore components under 按品牌找工具 and retains the overview', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify({ brand_id: bioreBrand, items: [worker, chrome] })));
  vi.stubGlobal('fetch', fetch);
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={brands} />);
  expect(await screen.findByRole('region', { name: '按品牌找工具' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '查看碧柔工具包' }));
  const download = await screen.findByRole('link', { name: /下载 碧柔 Windows 执行程序/ });
  expect(download.getAttribute('href')).toBe(worker.path);
  expect(fetch).toHaveBeenCalledWith(
    toolkitPath,
    expect.objectContaining({ credentials: 'same-origin' }),
  );
  expect(screen.getByText('安装包待发布')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /下载.*Chrome/ })).toBeNull();
  for (const name of ['使用指南', '运营客户端', 'Chrome 扩展'])
    expect(screen.getByRole('heading', { name })).toBeTruthy();
});

it.each(['https://wrong.invalid/package', '/api/p4/v2/toolkits/biore-worker/content'])(
  'rejects a different brand or a package URL outside the Core catalogue route (%s)',
  async (path) => {
    history.replaceState({}, '', '/downloads?brand_id=' + bioreBrand);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ brand_id: 'other', items: [worker, chrome] })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            brand_id: bioreBrand,
            items: [{ ...worker, path }, chrome],
          }),
        ),
      );
    vi.stubGlobal('fetch', fetch);
    render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={brands} />);
    await screen.findByText(/组件目录与当前品牌不匹配/);
    fireEvent.click(screen.getByText('刷新版本'));
    await screen.findByText(/组件版本信息无效/);
    expect(screen.queryByRole('link', { name: /下载 / })).toBeNull();
  },
);

it('restricts a Biore deep link to the brands in the current employee directory', async () => {
  history.replaceState({}, '', '/downloads?brand_id=' + bioreBrand);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[other]} />);
  await screen.findByRole('heading', { name: '品牌工具集' });
  expect(screen.queryByRole('region', { name: '碧柔复查安装组件' })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

const bape = {code: 'test-bape', name: 'BAPE', tools: []};
const bapeApp = 'p4-bape-price-verification';
const bapePath = '/api/core/v1/application-toolkits/' + bape.code + '/' + bapeApp;
const v24 = {
  id: 'bape-v24', available: true, version: '24',
  size: 123, sha256: 'c'.repeat(64), path: bapePath + '/bape-v24/content',
};

const anf = {code: 'e4df136a99874a164cf5910e8f8921c9', name: 'ANF', tools: []};
const hco = {code: 'ac21743329a6a4f80f7be4438c19c5ef', name: 'HCO', tools: []};
const anfHcoApp = 'p4-anf-hco-review';
const workerId = 'p4-pilot-worker';
const toolId = 'anf-hco-review-tool';

const packageItem = (id: string, path: string) => ({
  ...v24, id, version: '1.0.0', path: path + '/' + id + '/content',
});

it('offers the published BAPE package under the employee’s BAPE brand', async () => {
  history.replaceState({}, '', '/downloads?brand_id=' + bape.code);
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
    brand_id: bape.code, application_id: bapeApp, items: [v24],
  })));
  vi.stubGlobal('fetch', fetcher);
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[bape, ...brands]} />);
  const download = await screen.findByRole('link', {name: /下载 BAPE V24/});
  expect(download.getAttribute('href')).toBe(v24.path);
  expect(fetcher).toHaveBeenCalledWith(bapePath, expect.objectContaining({credentials: 'same-origin'}));
  expect(screen.queryByRole('region', {name: '碧柔复查安装组件'})).toBeNull();
});

it('offers the P4 executor alongside BAPE V24 when Core publishes both', async () => {
  history.replaceState({}, '', '/downloads?brand_id=' + bape.code);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
    brand_id: bape.code, application_id: bapeApp, items: [v24, packageItem(workerId, bapePath)],
  }))));
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[bape]} />);
  expect((await screen.findByRole('link', {name: /下载 P4 Windows 执行程序/})).getAttribute('href'))
    .toBe(bapePath + '/' + workerId + '/content');
  expect(screen.getByRole('link', {name: /下载 BAPE V24/}).getAttribute('href')).toBe(v24.path);
});

it.each([anf, hco])('loads authorized installer links within $name only', async (brand) => {
  history.replaceState({}, '', '/downloads?brand_id=' + brand.code);
  const path = '/api/core/v1/application-toolkits/' + brand.code + '/' + anfHcoApp;
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
    brand_id: brand.code, application_id: anfHcoApp, items: [packageItem(toolId, path), packageItem(workerId, path)],
  })));
  vi.stubGlobal('fetch', fetcher);
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[anf, hco, bape]} />);
  const download = await screen.findByRole('link', {name: new RegExp('下载 ' + brand.name + ' 活动复查本机工具')});
  expect(download.getAttribute('href')).toBe(path + '/' + toolId + '/content');
  expect(screen.getByRole('link', {name: /下载 P4 Windows 执行程序/}).getAttribute('href'))
    .toBe(path + '/' + workerId + '/content');
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledWith(path, expect.objectContaining({credentials: 'same-origin'}));
});

it('rejects an HCO download URL returned for an ANF catalog', async () => {
  history.replaceState({}, '', '/downloads?brand_id=' + anf.code);
  const anfPath = '/api/core/v1/application-toolkits/' + anf.code + '/' + anfHcoApp;
  const hcoPath = '/api/core/v1/application-toolkits/' + hco.code + '/' + anfHcoApp;
  const result = new Response(JSON.stringify({
    brand_id: anf.code, application_id: anfHcoApp, items: [packageItem(toolId, hcoPath), packageItem(workerId, anfPath)],
  }));
  const readCatalog = vi.spyOn(result, 'json');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(result));
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[anf, hco]} />);
  await waitFor(() => expect(readCatalog).toHaveBeenCalledOnce());
  expect(screen.queryByRole('link', {name: /下载 .*工具/})).toBeNull();
  expect(screen.queryByRole('link', {name: /下载 P4 Windows 执行程序/})).toBeNull();
});

it.each([403, 404, 503])('keeps unpublished or unauthorized BAPE downloads hidden (%s)', async (status) => {
  history.replaceState({}, '', '/downloads?brand_id=' + bape.code);
  const fetcher = vi.fn().mockResolvedValue(new Response(null, {status}));
  vi.stubGlobal('fetch', fetcher);
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[bape, ...brands]} />);
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(bapePath, expect.anything()));
  expect(screen.queryByRole('link', {name: /下载 BAPE V24/})).toBeNull();
});
