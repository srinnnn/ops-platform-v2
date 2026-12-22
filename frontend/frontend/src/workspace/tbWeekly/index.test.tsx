import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import EmployeeWorkspace from '../EmployeeWorkspace';
import {ApiError, coreAll, coreRequest} from '../../api/core';
import WeeklyPanel, {type Run} from './index';
import {advance} from './collect';
import {weekEnd} from './api';

vi.mock('./collect', () => ({advance: vi.fn()}));
vi.mock('../../api/core',async original=>({...await original<typeof import('../../api/core')>(),coreAll:vi.fn(),coreRequest:vi.fn()}));
vi.mock('../../auth/AuthProvider.jsx',()=>({useAuth:()=>({logout:vi.fn()})}));
vi.mock('../../api/http.js', async original => ({
  ...await original<typeof import('../../api/http.js')>(), csrfValue: () => 'fixture-csrf',
}));

const base = '/p1/tb/p1-tb-channel-weekly/api/weekly';
const props = {brand:'tb', employee:'fixture', actions:['view', 'execute', 'file.upload', 'dictionary.read', 'file.download']};
const scope = {brand_id: props.brand, employee_id: props.employee};
const row: Run = {
  ...scope, task_id:'sample-1', start:'2023-12-31', end:'2024-01-06', state:'COLLECTING',
  counts:{}, received:[], rule_version:1, created_at:'2024-01-08T00:00:00Z', project:'ToryBurch线上精品店',
};
const done: Run = {...row, state:'COMPLETED', received:['uv','paid'], counts:{uv:60, paid:13}};
const list = (...items: Run[]) => ({...scope, latest_start: row.start, items});
const fetcher = vi.fn<typeof fetch>();
const respond = (...results: unknown[]) => results.forEach(value => {
  if (value instanceof Error) fetcher.mockRejectedValueOnce(value);
  else fetcher.mockResolvedValueOnce(value instanceof Response ? value : Response.json(value));
});
const action = (name: string) => screen.findByRole('button', {name});
const press = async (name: string) => fireEvent.click(await action(name));
const taskBody = (index: number) => JSON.parse(String(fetcher.mock.calls[index][1]?.body));

beforeEach(() => {
  vi.stubGlobal('fetch', fetcher);
  vi.mocked(advance).mockResolvedValue(done);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it('按服务端最近结束周预选，支持第 53 周和跨年，拒绝尚未结束、无效日期和非周日', async () => {
  expect(weekEnd('2023-12-31')).toBe('2024-01-06');
  expect(weekEnd('2024-02-30')).toBe('');
  expect(weekEnd('2024-12-23')).toBe('');
  expect(weekEnd('1899-12-31')).toBe('');
  expect(weekEnd('1900-01-07')).toBe('1900-01-13');
  respond(list());
  render(<WeeklyPanel {...props}/>);
  const date = await screen.findByLabelText(/起始周日/) as HTMLInputElement;
  expect(date.value).toBe(row.start);
  expect(date.min).toBe('1900-01-07');
  expect(date.validity.valid).toBe(true);
  expect(screen.getByText('至 2024-01-06（周六）')).toBeTruthy();
  expect(document.querySelectorAll('input[type="date"]')).toHaveLength(1);
  for (const value of ['1899-12-31', '2023-12-30', '2024-01-07', '']) {
    fireEvent.change(date, {target:{value}});
    expect(screen.getByRole('alert')).toBeTruthy();
    expect((await action('生成周报')).hasAttribute('disabled')).toBe(true);
  }
  fireEvent.change(date, {target:{value:'2020-12-27'}});
  expect(screen.getByText('至 2021-01-02（周六）')).toBeTruthy();
  expect((await action('生成周报')).hasAttribute('disabled')).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(advance).not.toHaveBeenCalled();
});

it('一次提交只传起始周日，按进展自动接续，避免重复生成，原任务可回读', async () => {
  respond(list(), row, done);
  let finish!: (v: Run) => void;
  vi.mocked(advance).mockImplementationOnce(async (task, _, progress) => {
    expect(task).toEqual(row);
    progress('登录后会自动继续。','等待登录腾讯有数');
    return new Promise(resolve => { finish = resolve; });
  });
  render(<WeeklyPanel {...props}/>);
  const start = await action('生成周报');
  fireEvent.click(start);
  fireEvent.click(start);
  await screen.findByText('登录后会自动继续。');
  expect(screen.getAllByText('等待登录腾讯有数')).toHaveLength(2);
  expect(screen.queryByText('已完成')).toBeNull();
  expect(advance).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [url, options] = fetcher.mock.calls[1];
  expect(url).toBe(base);
  expect(options).toMatchObject({credentials:'same-origin', redirect:'error', method:'POST'});
  expect(taskBody(1)).toEqual({start:row.start});
  expect(new Headers(options?.headers).get('X-CSRF-Token')).toBe('fixture-csrf');
  expect(new Headers(options?.headers).get('Idempotency-Key')).toMatch(/^[a-f\d-]{36}$/);
  await act(async () => { finish(done); });
  await action('下载 UV');
  await action('下载 PAID');
  await press('查看原任务');
  await screen.findByText('二级渠道明细表 · 60 行');
  expect(screen.getByText('引流渠道明细表 · 13 行')).toBeTruthy();
  expect(fetcher.mock.calls[2][0]).toBe(base + '/' + row.task_id);
  expect(sessionStorage.length).toBe(0);
});

it('创建回执丢失按同一键查回，只接续原任务，不重放创建', async () => {
  respond(list(), new TypeError('offline'), list(row));
  render(<WeeklyPanel {...props}/>);
  await press('生成周报');
  await action('下载 UV');
  const key = new Headers(fetcher.mock.calls[1][1]?.headers).get('Idempotency-Key');
  expect(fetcher.mock.calls[2][0]).toBe(base + '?key=' + key);
  expect(fetcher.mock.calls.map(call => call[1]?.method)).toEqual(['GET', 'POST', 'GET']);
  expect(advance).toHaveBeenCalledTimes(1);
});

it('受理待确认、空回查及重开面板都不放开重复建单，原任务明确后解除限制', async () => {
  respond(list(), Response.json(done, {status:202}), list(), list(), list(), list(done));
  const view = render(<WeeklyPanel {...props}/>);
  await press('生成周报');
  await action('核实原任务');
  expect(sessionStorage.length).toBe(1);
  view.unmount();
  render(<WeeklyPanel {...props}/>);
  await press('核实原任务');
  await action('下载 PAID');
  expect(fetcher.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
  expect(advance).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('建单未送达，确认原记录为空后只用原日期和原提交标识续办', async () => {
  respond(list(), new TypeError('offline'), list(), list(), row);
  render(<WeeklyPanel {...props}/>);
  await press('生成周报');
  await screen.findByText(/暂未查到原任务/);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect((screen.getByLabelText(/起始周日/) as HTMLInputElement).disabled).toBe(true);
  await press('核实原任务');
  await action('下载 UV');
  const key = (i: number) => new Headers(fetcher.mock.calls[i][1]?.headers).get('Idempotency-Key');
  expect(fetcher.mock.calls.map(call => call[1]?.method)).toEqual(['GET','POST','GET','GET','POST']);
  expect(fetcher.mock.calls[3][0]).toBe(base + '?key=' + key(1));
  expect(key(4)).toBe(key(1));
  expect(taskBody(4)).toEqual({start:row.start});
  expect(advance).toHaveBeenCalledTimes(1);
  expect(sessionStorage.length).toBe(0);
});

it.each([409,422])('建单明确拒绝 %i 后解锁选周并清除待核记录', async status => {
  respond(list(), Response.json({}, {status}));
  render(<WeeklyPanel {...props}/>);
  await press('生成周报');
  await screen.findByText(/未能创建周报/);
  const date = screen.getByLabelText(/起始周日/) as HTMLInputElement;
  expect(date.disabled).toBe(false);
  fireEvent.change(date, {target:{value:'2023-12-24'}});
  expect((await action('生成周报')).hasAttribute('disabled')).toBe(false);
  expect(sessionStorage.length).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('建单后多次核实失败仍不重复提交', async () => {
  respond(list(), new TypeError('offline'), new TypeError('offline'), new TypeError('offline'), list(row));
  render(<WeeklyPanel {...props}/>);
  await press('生成周报');
  await press('核实原任务');
  await press('核实原任务');
  await action('下载 UV');
  expect(fetcher.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
  expect(advance).toHaveBeenCalledTimes(1);
});

it('中断后先读原任务，已收到的明细交给插件接续，回执丢失时核实完成结果', async () => {
  const partial: Run = {...row, received:['uv'], counts:{uv:60}};
  respond(list(row), partial, done);
  vi.mocked(advance).mockRejectedValueOnce(new Error('读取中断'));
  render(<WeeklyPanel {...props}/>);
  await press('继续生成');
  await action('下载 UV');
  expect(vi.mocked(advance).mock.calls[0][0]).toEqual(partial);
  expect(fetcher.mock.calls.map(call => call[1]?.method)).toEqual(['GET','GET','GET']);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  {...done, received:['uv'] as Run['received']},
  {...done, counts:{uv:60, paid:0}},
  {...done, counts:{}},
])('缺一张明细或空数据时不显示完成或开放下载', async incomplete => {
  respond(list(incomplete));
  render(<WeeklyPanel {...props}/>);
  await screen.findByText('结果待确认');
  expect(screen.queryByText('已完成')).toBeNull();
  expect(screen.queryByText('下载 UV')).toBeNull();
  expect(screen.queryByText('生成周报')).toBeNull();
  expect(await action('核实原任务')).toBeTruthy();
});

it.each([{employee_id:'other'}, {brand_id:'other'}, {project:'其他店铺'}, {end:'2024-01-13'}])(
  '拒绝范围或期次不匹配的任务 %j', async mismatch => {
    respond(list({...done, ...mismatch}));
    render(<WeeklyPanel {...props}/>);
    await action('重新读取');
    expect(screen.queryByText('已完成')).toBeNull();
    expect(screen.queryByText('生成周报')).toBeNull();
  },
);

it('无查看权限不读数据，撤销执行、编辑、下载权限后隐藏旧操作，403 清除历史', async () => {
  respond(list(done), Response.json({detail:'INTERNAL_SCOPE_ERROR'}, {status:403}));
  const view = render(<WeeklyPanel {...props} actions={[]}/>);
  expect(fetcher).not.toHaveBeenCalled();
  view.rerender(<WeeklyPanel {...props} actions={['view', 'edit']}/>);
  await screen.findByText('已完成');
  expect(screen.queryByText('下载 UV')).toBeNull();
  expect(screen.queryByText('PAID 渠道分类规则')).toBeNull();
  expect(screen.queryByText('重新生成周报')).toBeNull();
  await press('查看原任务');
  await screen.findByText(/权限已变更/);
  expect(screen.queryByText('已完成')).toBeNull();
  expect(screen.queryByText(/INTERNAL/)).toBeNull();
});

it('切换品牌终止旧请求，不接受旧响应，不启动过期采集', async () => {
  respond(list());
  let finish!: (response: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  respond({...list(), brand_id:'other'});
  const view = render(<WeeklyPanel {...props}/>);
  await press('生成周报');
  const signal = fetcher.mock.calls[1][1]?.signal;
  view.rerender(<WeeklyPanel {...props} brand="other"/>);
  expect(signal?.aborted).toBe(true);
  await act(async () => { finish(Response.json(done)); });
  await action('生成周报');
  expect(screen.queryByText('已完成')).toBeNull();
  expect(advance).not.toHaveBeenCalled();
});

it.each(['uv', 'paid'])('下载 %s 先申请本人同任务文件权限，再保存指定文件名', async kind => {
  const url = class extends URL {
    static createObjectURL = vi.fn(() => 'blob:sample');
    static revokeObjectURL = vi.fn();
  };
  vi.stubGlobal('URL', url);
  let filename = '';
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    filename = this.download;
  });
  respond(list(done), {authorization_id:'temporary'}, new Response(new Uint8Array([80,75,3,4,1])));
  render(<WeeklyPanel {...props}/>);
  await press('下载 ' + kind.toUpperCase());
  await screen.findByText(/已请求下载/);
  const path = base + '/' + row.task_id + '/files/' + kind;
  expect(fetcher.mock.calls[1][0]).toBe(path + '/access');
  expect(taskBody(1)).toEqual({});
  expect(fetcher.mock.calls[2][0]).toBe(path + '?authorization_id=temporary');
  expect(fetcher.mock.calls[2][1]?.credentials).toBe('same-origin');
  expect(filename).toBe('TB-' + row.start + '-' + kind.toUpperCase() + '.xlsx');
});

it('下载返回登录页面时不保存为周报', async () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
  respond(list(done), {authorization_id:'temporary'}, new Response('<html>请登录</html>'));
  render(<WeeklyPanel {...props}/>);
  await press('下载 UV');
  await screen.findByText(/未能取得文件/);
  expect(click).not.toHaveBeenCalled();
});

it('提交时切到有数，恢复后按原标识先查回执再续办，不接受过时响应', async () => {
  respond(list());
  let late!: (response:Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  respond(list(row), list(row), row);
  const view = render(<WeeklyPanel {...props}/>);
  await press('生成周报');
  const key = new Headers(fetcher.mock.calls[1][1]?.headers).get('Idempotency-Key');
  view.rerender(<WeeklyPanel {...props} suspended/>);
  expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  view.rerender(<WeeklyPanel {...props}/>);
  await action('下载 UV');
  await act(async () => { late(Response.json(row)); });
  expect(fetcher.mock.calls.slice(2).map(([path])=>path)).toEqual([base, base + '?key=' + key, base + '/' + row.task_id]);
  expect(advance).toHaveBeenCalledTimes(1);
  expect(screen.getByText('已完成')).toBeTruthy();
  expect(sessionStorage.length).toBe(0);
});

it('历史满 20 条时说明展示范围，创建新任务后仍仅保留最近 20 条', async () => {
  respond(list(...Array.from({length:20}, (_, i) => ({...done, task_id:'old-' + i}))), row);
  render(<WeeklyPanel {...props}/>);
  await screen.findByText('仅显示最近 20 条周报记录。');
  await press('重新生成周报');
  await action('重新生成周报');
  expect(screen.getAllByText('已完成')).toHaveLength(20);
  expect(screen.getByText('仅显示最近 20 条周报记录。')).toBeTruthy();
});

it('原任务进度查询晚于继续生成时，不允许旧数据覆盖完成的周报', async () => {
  respond(list(row));
  let finish!: (r: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  respond(row);
  render(<WeeklyPanel {...props}/>);
  await press('查看原任务');
  await press('继续生成');
  await action('下载 PAID');
  await act(async () => { finish(Response.json(row)); });
  expect(screen.getByText('已完成')).toBeTruthy();
  expect(screen.queryByText('继续生成')).toBeNull();
});

const initial = {version:1, rules:[{prefix:'推广', channel:'旧分类'}], created_at:''};
const revised = {version:2, rules:[{prefix:'推广', channel:'朋友圈'}], created_at:'2024-01-08T00:00:00Z'};
const trial = {preview_id:'trial-1', groups:[
  {channel:'朋友圈', amount:'1200.00', uv:0, orders:0},
  {channel:null, amount:null, uv:null, orders:null},
  {channel:'总计', amount:'1200.00', uv:0, orders:0},
]};
async function rules() {
  render(<WeeklyPanel {...props} actions={[...props.actions, 'edit']}/>);
  fireEvent.click(await screen.findByText('PAID 渠道分类规则'));
  const channel = await screen.findByLabelText('第 1 条周报渠道');
  fireEvent.change(channel, {target:{value:'朋友圈'}});
  return channel;
}

it('只能用所选周本人已完成任务试算，草稿变化作废旧试算，核实新版本后才提示生效', async () => {
  respond(list(done), {versions:[initial]}, trial, trial, {versions:[revised, initial]}, {versions:[revised, initial]});
  const channel = await rules();
  await press('试算规则');
  await action('确认启用规则');
  expect(screen.getByText('未命中')).toBeTruthy();
  expect(screen.getAllByText('空白')).toHaveLength(3);
  expect(screen.getAllByText('0')).toHaveLength(4);
  expect(screen.getAllByText('1,200.00')).toHaveLength(2);
  fireEvent.change(channel, {target:{value:'订阅号'}});
  expect(screen.queryByText('确认启用规则')).toBeNull();
  fireEvent.change(channel, {target:{value:'朋友圈'}});
  await press('试算规则');
  await press('确认启用规则');
  await screen.findByText(/已核实第 2 版/);
  expect(fetcher.mock.calls[2][0]).toBe(base + '/rules/preview');
  expect(taskBody(2)).toEqual({task_id:row.task_id, version:1, rules:revised.rules});
  expect(fetcher.mock.calls[4][0]).toBe(base + '/rules/publish');
  expect(taskBody(4)).toEqual({...taskBody(2), preview_id:'trial-1'});
  expect(fetcher.mock.calls[5][0]).toBe(base + '/rules');
  expect(screen.getByText(/规则第 1 版/)).toBeTruthy();
  expect(screen.getByText('初始规则')).toBeTruthy();
});

it('重复前缀或切到无完整周报的日期时不可试算，不发送写请求', async () => {
  respond(list(done), {versions:[initial]});
  await rules();
  fireEvent.change(screen.getByLabelText('第 2 条渠道描述前缀'), {target:{value:'推广'}});
  fireEvent.change(screen.getByLabelText('第 2 条周报渠道'), {target:{value:'新分类'}});
  expect(screen.getByText(/重复/)).toBeTruthy();
  expect((await action('试算规则')).hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByLabelText(/起始周日/), {target:{value:'2023-12-24'}});
  expect(screen.queryByText('试算规则')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('发布响应丢失后仅重新读取，版本不符不报成功，禁止重复发布', async () => {
  const other = {...revised, rules:[{prefix:'其他', channel:'其他'}]};
  respond(list(done), {versions:[initial]}, trial, new Error('offline'), {versions:[initial]}, {versions:[other, initial]});
  await rules();
  await press('试算规则');
  await press('确认启用规则');
  await press('核对启用结果');
  await screen.findByText(/当前规则已变更/);
  expect(screen.queryByText(/已核实第/)).toBeNull();
  expect(screen.queryByText('确认启用规则')).toBeNull();
  expect(fetcher.mock.calls.filter(call => call[0] === base + '/rules/publish')).toHaveLength(1);
});

it('其他试算覆盖当前试算，发布冲突且版本未变时保留草稿并允许重新试算', async () => {
  respond(list(done), {versions:[initial]}, trial, Response.json({}, {status:409}), {versions:[initial]},
    {...trial, preview_id:'trial-2'}, {versions:[revised, initial]}, {versions:[revised, initial]});
  const field = await rules() as HTMLInputElement;
  await press('试算规则');
  await press('确认启用规则');
  await screen.findByText(/上次试算已失效/);
  expect(field.value).toBe('朋友圈');
  expect(field.disabled).toBe(false);
  expect(screen.queryByText('确认启用规则')).toBeNull();
  expect(screen.queryByText('核对启用结果')).toBeNull();
  await press('试算规则');
  await press('确认启用规则');
  await screen.findByText(/已核实第 2 版/);
  expect(taskBody(6).preview_id).toBe('trial-2');
});

it('试算发生版本冲突时保留草稿，重新读取后按新版本再试算', async () => {
  const other = {...revised, rules:[{prefix:'其他', channel:'其他'}]};
  respond(list(done), {versions:[initial]}, Response.json({detail:'VERSION_CONFLICT'}, {status:409}),
    {versions:[other, initial]}, trial);
  const field = await rules();
  await press('试算规则');
  await press('重新读取规则');
  await screen.findByText(/已保留草稿/);
  expect((field as HTMLInputElement).value).toBe('朋友圈');
  await press('试算规则');
  await action('确认启用规则');
  expect(taskBody(4)).toEqual({task_id:row.task_id, version:2, rules:revised.rules});
});

async function startFromWorkspace() {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
  }
  const user = {employee_id:props.employee, name:'合成员工', status:'ACTIVE', revision:1, is_superadmin:false} as const;
  const brand = {brand_id:props.brand, name:'ToryBurch', status:'ACTIVE', access_epoch:1, revision:1};
  const ids = {application_id:'p1-tb-channel-weekly', module_id:'P1'};
  const app = {...ids, name:'渠道周报', active:true, revision:1, actions:[...props.actions, 'edit']};
  const entry = vi.fn(async () => ({...ids, brand_id:props.brand, entry:'TB_CHANNEL_WEEKLY', reason:'AVAILABLE'}));
  vi.mocked(coreAll).mockImplementation(async path => path === '/brands' ? [brand] : [app]);
  vi.mocked(coreRequest).mockImplementation(async path => {
    if (path.startsWith('/me/permissions?')) return {
      ...scope, permissions:app.actions.map(action=>({...ids, action})), authorization_revision:1,
    };
    if (path.startsWith('/me/workbench-task-entry?')) return entry();
    return {source:'core_executions', items:[], next_cursor:null};
  });
  const pending = {...row, task_id:'accepted'};
  respond(list(done), {versions:[initial]}, pending);
  vi.mocked(advance).mockImplementationOnce(async (_, signal, progress) => {
    progress('等待登录腾讯有数');
    return new Promise((_, reject) => signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  render(<MemoryRouter initialEntries={['/workspace/workbench-p1?brand_id=tb']}>
    <Routes><Route path="/workspace/:section" element={<EmployeeWorkspace user={user}/>}/></Routes>
  </MemoryRouter>);
  fireEvent.click(await screen.findByRole('link',{name:'为渠道周报创建任务'}));
  fireEvent.click(await screen.findByText('PAID 渠道分类规则'));
  expect(screen.queryByText(/选择品牌、业务工作台和应用/)).toBeNull();
  const field = await screen.findByLabelText('第 1 条周报渠道') as HTMLInputElement;
  fireEvent.change(field, {target:{value:'待确认分类'}});
  await press('重新生成周报');
  await screen.findByText('等待登录腾讯有数');
  const hidden = vi.spyOn(document,'hidden','get');
  function visibility(value:boolean) {
    hidden.mockReturnValue(value);
    fireEvent(document,new Event('visibilitychange'));
  }
  visibility(true);
  expect(vi.mocked(advance).mock.calls[0][1].aborted).toBe(true);
  expect(screen.queryByRole('region',{name:'ToryBurch 渠道周报'})).toBeNull();
  return {field, entry, pending, visibility};
}

it('员工工作站切到有数及 60 秒权限重验时暂停，获准后自动接续同一任务并保留规则草稿', async () => {
  const {field, entry, pending, visibility} = await startFromWorkspace();
  const partial: Run = {...pending, received:['uv'], counts:{uv:60}};
  respond(partial, partial);
  vi.mocked(advance).mockImplementationOnce(async (_, signal, progress) => {
    progress('正在读取引流渠道明细…');
    return new Promise((_, reject) => signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }).mockResolvedValueOnce({...done,task_id:pending.task_id});
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  await act(async () => { visibility(false); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByText('正在读取引流渠道明细…')).toBeTruthy();
  expect(entry).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText('第 1 条周报渠道')).toBe(field);
  expect(field.value).toBe('待确认分类');
  let authorize!: () => void;
  entry.mockImplementationOnce(() => new Promise(resolve => { authorize = () => resolve({
    application_id:'p1-tb-channel-weekly', module_id:'P1', brand_id:props.brand, entry:'TB_CHANNEL_WEEKLY', reason:'AVAILABLE',
  }); }));
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(entry).toHaveBeenCalledTimes(3);
  expect(vi.mocked(advance).mock.calls[1][1].aborted).toBe(true);
  expect(screen.queryByRole('region',{name:'ToryBurch 渠道周报'})).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(4);
  await act(async () => { authorize(); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getAllByText('已完成')).toHaveLength(2);
  expect(screen.getByLabelText('第 1 条周报渠道')).toBe(field);
  expect(field.value).toBe('待确认分类');
  expect(vi.mocked(advance).mock.calls.map(([task])=>task)).toEqual([pending, partial, partial]);
  expect(fetcher.mock.calls.slice(3).map(([path])=>path)).toEqual([base + '/accepted', base + '/accepted']);
  expect(fetcher.mock.calls.filter(call=>call[1]?.method === 'POST')).toHaveLength(1);
});

it('员工工作站复核拒绝时销毁旧面板，重新获准也不自动接续已失效的操作', async () => {
  const {field, entry, pending, visibility} = await startFromWorkspace();
  entry.mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  visibility(false);
  await screen.findByText('当前账号无权使用该应用创建任务。');
  expect(field.isConnected).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(3);
  respond(list(pending,done), {versions:[initial]});
  visibility(true);
  visibility(false);
  await action('继续生成');
  fireEvent.click(await screen.findByText('PAID 渠道分类规则'));
  expect((await screen.findByLabelText('第 1 条周报渠道') as HTMLInputElement).value).toBe('旧分类');
  expect(advance).toHaveBeenCalledTimes(1);
});
