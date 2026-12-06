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

const adjustApp = 'p3-bape-price-adjustment';
function bapeRelease(app: string) {
  const path = '/api/core/v1/application-toolkits/' + bape.code + '/' + app;
  const item = packageItem('bape-catalog-collector', path);
  return {...item, version: 'bape-setup-1.0.0-' + item.sha256.slice(0, 12), path: item.path + '/' + item.sha256};
}
it.each([bapeApp, adjustApp])('offers one pinned employee installer for the selected application %s', async app => {
  history.replaceState({}, '', '/downloads?brand_id=' + bape.code + '&application_id=' + app);
  const item = bapeRelease(app);
  const fetcher = vi.fn().mockResolvedValue(Response.json({brand_id:bape.code, application_id:app, items:[item]}));
  vi.stubGlobal('fetch', fetcher);
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[bape]} />);
  expect((await screen.findByRole('link', {name:/下载 BAPE 员工执行工具/})).getAttribute('href')).toBe(item.path);
  expect(document.querySelectorAll('a[download]')).toHaveLength(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('resolves the general brand link for a P3-only employee', async () => {
  history.replaceState({}, '', '/downloads?brand_id=' + bape.code);
  const item = bapeRelease(adjustApp);
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null,{status:403}))
    .mockResolvedValueOnce(Response.json({brand_id:bape.code, application_id:adjustApp, items:[item]}));
  vi.stubGlobal('fetch', fetcher);
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[bape]} />);
  expect((await screen.findByRole('link', {name:/下载 BAPE 员工执行工具/})).getAttribute('href')).toBe(item.path);
  expect(screen.getByRole('link',{name:'打开 BAPE 价格调整工作区'}).getAttribute('href')).toContain(adjustApp);
});

it.each(['v24', 'split', 'old collector', 'mixed', 'unpinned'])('suppresses obsolete or inconsistent BAPE downloads (%s)', async reason => {
  history.replaceState({}, '', '/downloads?brand_id=' + bape.code);
  const item = bapeRelease(bapeApp);
  const items = reason === 'split' ? [v24,packageItem(workerId,bapePath)]
    : reason === 'old collector' ? [packageItem(item.id,bapePath)]
    : reason === 'mixed' ? [v24,item]
    : reason === 'unpinned' ? [{...item,path:item.path.slice(0, -65)}] : [v24];
  const response = Response.json({brand_id:bape.code,application_id:bapeApp,items});
  const read = vi.spyOn(response,'json');
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(response));
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[bape]} />);
  await waitFor(()=>expect(read).toHaveBeenCalledOnce());
  expect(document.querySelectorAll('a[download]')).toHaveLength(0);
});

it.each([anf, hco])('offers the single shared installer under the authorized $name route', async (brand) => {
  history.replaceState({}, '', '/downloads?brand_id=' + brand.code);
  const path = '/api/core/v1/application-toolkits/' + brand.code + '/' + anfHcoApp;
  const installer = packageItem(workerId, path);
  installer.path += '/' + installer.sha256;
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    brand_id: brand.code, application_id: anfHcoApp, items: [installer],
  })));
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[anf, hco]} />);
  const download = await screen.findByRole('link', {name: /下载 ANF \/ HCO 员工执行工具/});
  expect(download.getAttribute('href')).toBe(installer.path);
  expect(document.querySelectorAll('a[download]')).toHaveLength(1);
  expect(screen.queryByText('P4 Windows 执行程序')).toBeNull();
});

it.each(['legacy', 'cross-brand'])('rejects an incompatible ANF installer catalogue (%s)', async reason => {
  history.replaceState({}, '', '/downloads?brand_id=' + anf.code);
  const path = '/api/core/v1/application-toolkits/' + anf.code + '/' + anfHcoApp;
  const items = reason === 'legacy' ? [packageItem(toolId, path), packageItem(workerId, path)]
    : [packageItem(workerId, path.replace(anf.code, hco.code))];
  const response = Response.json({brand_id: anf.code, application_id: anfHcoApp, items});
  const read = vi.spyOn(response, 'json');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[anf, hco]} />);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  if (reason === 'legacy') {
    const workbench = await screen.findByRole('link', {name: '打开 ANF 活动复查工作区'});
    expect(workbench.getAttribute('href')).toBe('/brands/' + anf.code + '/applications/' + anfHcoApp);
    expect(screen.getByRole('button', {name: '刷新版本'})).toBeTruthy();
  }
  expect(document.querySelectorAll('a[download]')).toHaveLength(0);
});

it.each([403, 404, 503])('keeps unpublished or unauthorized BAPE downloads hidden (%s)', async (status) => {
  history.replaceState({}, '', '/downloads?brand_id=' + bape.code);
  const fetcher = vi.fn().mockResolvedValue(new Response(null, {status}));
  vi.stubGlobal('fetch', fetcher);
  render(<DownloadsPage onRetryDirectory={undefined} spaceTheme initialCatalog={[bape, ...brands]} />);
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(bapePath, expect.anything()));
  expect(screen.queryByRole('link', {name: /下载 BAPE V24/})).toBeNull();
});
