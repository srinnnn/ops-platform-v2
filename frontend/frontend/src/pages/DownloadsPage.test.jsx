// @vitest-environment jsdom
import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import DownloadsPage from './DownloadsPage.jsx';
import {downloadCatalog} from '../downloads/catalog.js';
import {apiFetch} from '../api/http.js';

vi.mock('../api/http.js',()=>({API:'/api/v1',apiFetch:vi.fn()}));
beforeEach(()=>apiFetch.mockReset());
afterEach(cleanup);
const response=brands=>({ok:true,json:async()=>({brands})});

it('uses brand artwork and a name fallback without exposing opaque Core brand IDs', async()=>{
  const coachId='a'.repeat(64);
  const secondId='b'.repeat(64);
  render(<DownloadsPage spaceTheme initialCatalog={[
    {code:coachId,name:'Coach',tools:[]}, {code:secondId,name:'Loro Piana',tools:[]},
    {code:'c'.repeat(64),name:'未收录品牌',tools:[]},
  ]}/>);
  for(const title of ['使用指南','运营客户端','Chrome 扩展']) expect(screen.getByRole('heading',{name:title})).toBeTruthy();
  const wall=await screen.findByRole('region',{name:'按品牌找工具'});
  expect(wall.querySelectorAll('.brand-loop-lane')).toHaveLength(2);
  const coach=await screen.findByRole('button',{name:'查看Coach工具包'});
  const other=screen.getByRole('button',{name:'查看Loro Piana工具包'});
  expect(coach.querySelector('svg[data-brand="COACH"]')).toBeTruthy();
  expect(other.querySelector('svg[data-brand="LORO_PIANA"]')).toBeTruthy();
  expect(screen.getByRole('button',{name:'查看未收录品牌工具包'}).querySelector('.brand-name-mark')?.textContent).toBe('未收录品牌');
  expect(screen.queryByText(coachId)).toBeNull();
  expect(screen.queryByText(secondId)).toBeNull();
  fireEvent.click(coach);
  expect((await screen.findByRole('region',{name:'品牌工具详情'})).querySelector('svg[data-brand="COACH"]')).toBeTruthy();
  expect(screen.queryByRole('button',{name:'展示全部工具包'})).toBeNull();
  expect(screen.queryByRole('button',{name:'上传工具包'})).toBeNull();
});

it('loads authenticated brands, supplies real brand icons and filters without fake downloads',async()=>{
  apiFetch.mockResolvedValue(response(downloadCatalog));
  render(<DownloadsPage available/>);
  await waitFor(()=>expect(screen.queryByText('正在读取工具目录…')).toBeNull());
  expect(screen.queryByRole('article')).toBeNull();
  expect(screen.getAllByRole('button',{name:/^查看.*工具包$/})).toHaveLength(12);
  fireEvent.click(screen.getByRole('button',{name:'展示全部工具包'}));
  expect(await screen.findAllByRole('article')).toHaveLength(12);
  expect(screen.getAllByRole('img',{name:/Logo/})).toHaveLength(12);
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'筛选下载品牌'}));
  fireEvent.click(screen.getByRole('option',{name:'ECCO 爱步',exact:true}));
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(()=>expect(screen.getAllByRole('article')).toHaveLength(1));
  fireEvent.click(await screen.findByRole('button',{name:'上传工具包',exact:true}));
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByLabelText('工具名称')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'关闭上传窗口'}));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('offers newest and historical downloads and binds new releases to their existing tool',async()=>{
  const releases=['2.0.0','1.0.0'].map((version,i)=>({id:`r${i}`,version,filename:'工具.zip',size:100,
    uploaded_at:'2026-10-20T08:00:00Z',uploaded_by:'member',notes:`版本${version}`,url:`/api/v1/tool-packages/releases/r${i}/download`}));
  const brands=[{code:'ECCO',name:'ECCO 爱步',tools:[{id:'tool',name:'日报工具',latest:releases[0],releases}]}];
  apiFetch.mockResolvedValue(response(brands));
  render(<DownloadsPage available/>);
  fireEvent.click(await screen.findByRole('button',{name:'查看ECCO 爱步工具包'}));
  const download=await screen.findByRole('button',{name:'下载日报工具，选择版本'});
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(download);
  const panel=screen.getByRole('dialog',{name:'日报工具 · 版本下载'});
  expect(panel.parentElement).toBe(document.body);
  expect(panel.closest('article')).toBeNull();
  expect(screen.getByRole('link',{name:'下载日报工具 2.0.0'}).getAttribute('href')).toBe(releases[0].url);
  expect(screen.getByRole('link',{name:'下载日报工具 1.0.0'}).getAttribute('href')).toBe(releases[1].url);
  fireEvent.keyDown(document.activeElement,{key:'Escape'});
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(download);
  fireEvent.click(screen.getByRole('button',{name:'上传新版本'}));
  expect(screen.getByLabelText('工具名称').disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('版本号'),{target:{value:'3.0.0'}});
  const file=new File(['PK test'],'日报.zip',{type:'application/zip'});
  fireEvent.change(screen.getByLabelText('压缩包'),{target:{files:[file]}});
  apiFetch.mockResolvedValueOnce({ok:false,json:async()=>({detail:'该工具的版本号已存在'})});
  fireEvent.submit(screen.getByRole('button',{name:'上传并发布'}).closest('form'));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent','该工具的版本号已存在');
  const call=apiFetch.mock.calls.find(([url])=>url.includes('/ECCO/releases?'));
  expect(call[0]).toContain('tool_id=tool');
  expect(call[1].body).toBe(file);
});

it('refreshes the catalog after a successful release and reports load errors honestly',async()=>{
  apiFetch.mockResolvedValueOnce(response(downloadCatalog));
  render(<DownloadsPage available/>);
  await waitFor(()=>expect(screen.queryByText('正在读取工具目录…')).toBeNull());
  fireEvent.click(screen.getByRole('button',{name:'筛选下载品牌'}));
  fireEvent.click(screen.getByRole('option',{name:'ECCO 爱步',exact:true}));
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(await screen.findByRole('button',{name:'上传工具包',exact:true}));
  fireEvent.change(screen.getByLabelText('工具名称'),{target:{value:'新工具'}});
  fireEvent.change(screen.getByLabelText('版本号'),{target:{value:'1.0.0'}});
  fireEvent.change(screen.getByLabelText('压缩包'),{target:{files:[new File(['zip'],'工具.zip')]}});
  apiFetch.mockResolvedValueOnce({ok:true,json:async()=>({id:'r1'})});
  apiFetch.mockResolvedValueOnce(response(downloadCatalog));
  fireEvent.submit(screen.getByRole('button',{name:'上传并发布'}).closest('form'));
  expect(await screen.findByText('工具包已发布，最新版本和历史记录均可下载。')).toBeTruthy();
  await waitFor(()=>expect(apiFetch).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('searches Chinese and English brands in an overlay and supports keyboard dismissal',async()=>{
  apiFetch.mockResolvedValue(response(downloadCatalog));
  render(<DownloadsPage available/>);
  await waitFor(()=>expect(screen.queryByText('正在读取工具目录…')).toBeNull());
  const trigger=screen.getByRole('button',{name:'筛选下载品牌'});
  fireEvent.click(trigger);
  const search=screen.getByLabelText('搜索下载品牌');
  expect(document.activeElement).toBe(search);
  expect(screen.getByRole('dialog',{name:'选择下载品牌'}).parentElement).toBe(document.body);
  fireEvent.change(search,{target:{value:'赫妍'}});
  const option=screen.getByRole('option',{name:/Innisfree/});
  expect(screen.getAllByRole('option')).toHaveLength(1);
  fireEvent.keyDown(search,{key:'ArrowDown'});
  expect(document.activeElement).toBe(option);
  fireEvent.click(option);
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(()=>expect(screen.getAllByRole('article')).toHaveLength(1));
  expect(screen.getByRole('heading',{name:/Innisfree.*工具包/})).toBeTruthy();
  fireEvent.click(trigger);
  fireEvent.change(screen.getByLabelText('搜索下载品牌'),{target:{value:'coach'}});
  expect(screen.getByRole('option',{name:/雪花秀/})).toBeTruthy();
  fireEvent.pointerDown(document.body);
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});

it('previews composite logos compactly and reveals every brand on hover without stealing focus',async()=>{
  apiFetch.mockResolvedValue(response(downloadCatalog));
  render(<DownloadsPage available/>);
  await waitFor(()=>expect(screen.queryByText('正在读取工具目录…')).toBeNull());
  fireEvent.click(screen.getByRole('button',{name:'展示全部工具包'}));
  await screen.findAllByRole('article');
  const logo=screen.getByRole('img',{name:/Innisfree.*Logo/});
  expect(logo.querySelectorAll('svg')).toHaveLength(1);
  expect(logo.textContent).toContain('…');
  expect(screen.queryByRole('tooltip')).toBeNull();
  const trigger=screen.getByRole('button',{name:'筛选下载品牌'});
  trigger.focus();
  fireEvent.mouseEnter(logo.closest('.brand-preview'));
  const tooltip=screen.getByRole('tooltip',{name:'完整品牌信息'});
  expect(tooltip.parentElement).toBe(document.body);
  expect(tooltip.querySelectorAll('svg')).toHaveLength(4);
  expect(tooltip.textContent).toContain('HERA 赫妍');
  expect(tooltip.textContent).toContain('AESTURA 瑷丝特兰');
  expect(document.activeElement).toBe(trigger);
  fireEvent.keyDown(document.activeElement,{key:'Escape'});
  await waitFor(()=>expect(screen.queryByRole('tooltip')).toBeNull());
});

it('opens a brand from the default automatic loop and animates both catalog transitions',async()=>{
  apiFetch.mockResolvedValue(response(downloadCatalog));
  render(<DownloadsPage available/>);
  const brand=await screen.findByRole('button',{name:'查看Swisse 斯维诗工具包'});
  expect(screen.queryByRole('button',{name:/轮播/})).toBeNull();
  fireEvent.click(brand);
  expect(await screen.findByRole('region',{name:'品牌工具详情'})).toBeTruthy();
  await waitFor(()=>expect(screen.getAllByRole('article')).toHaveLength(1));
  expect(screen.getByRole('heading',{name:'Swisse 斯维诗 工具包'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'暂停轮播'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'返回品牌巡览'}));
  expect(await screen.findByRole('button',{name:'查看Swisse 斯维诗工具包'})).toBeTruthy();
  expect(screen.queryByRole('article')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'展示全部工具包'}));
  expect(await screen.findAllByRole('article')).toHaveLength(12);
  fireEvent.click(screen.getByRole('button',{name:'返回品牌巡览'}));
  expect(await screen.findByRole('group',{name:'可联动拖动的品牌巡览'})).toBeTruthy();
  expect(screen.queryByRole('article')).toBeNull();
});

it('does not present a loaded brand showcase when the authenticated catalog fails',async()=>{
  apiFetch.mockResolvedValue({ok:false,json:async()=>({message:'工具目录读取失败'})});
  render(<DownloadsPage available/>);
  expect(await screen.findByRole('alert')).toHaveProperty('textContent','工具目录读取失败重新加载');
  expect(screen.queryByRole('button',{name:/^查看.*工具包$/})).toBeNull();
  expect(screen.getByRole('button',{name:'重新加载'})).toBeTruthy();
});
