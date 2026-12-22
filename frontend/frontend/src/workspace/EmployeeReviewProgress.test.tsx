import {act,cleanup,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {readReviewCollection,type ReviewCollection} from '../api/reviewCollections';
import {browserRegistration} from '../api/anfBrowserJobs';
import {EmployeeReviewProgress,reviewStep,pendingReviewResult,rememberReviewResult} from './EmployeeReviewProgress';

vi.mock('../api/reviewCollections',()=>({readReviewCollection:vi.fn()}));
vi.mock('../api/anfBrowserJobs',()=>({browserRegistration:vi.fn()}));
vi.mock('./AnfReviewCollectionDetail',()=>({CollectionDetail:()=> <div>查看结果文件</div>}));
const props={actorId:'owner',brandId:'ac21743329a6a4f80f7be4438c19c5ef',taskId:'task-012'};
const item=(state:string)=>({state,review_outcome:'FAIL',collection:{state:'RUNNING',source_state:'AVAILABLE',
  phase:'PRODUCTS',products:{records:15,total:300}}} as ReviewCollection);
afterEach(()=>{cleanup();sessionStorage.clear();vi.useRealTimers();vi.resetAllMocks();});

it.each([['QUEUED','等待浏览器插件接单'],['WAITING_FOR_USER','Pioneer 工作台完成登录'],['INCOMPLETE','复查结论待核实'],['FAILED','执行失败']])('插件复查按实际状态展示 %s',async(state,label)=>{
  vi.mocked(browserRegistration).mockResolvedValue('registered');
  vi.mocked(readReviewCollection).mockResolvedValue({...item(state),execution_device:'browser',execution_id:'exec',
    employee_id:props.actorId,brand_id:props.brandId,task_id:props.taskId});
  await act(async()=>{render(<EmployeeReviewProgress {...props} expires={Date.now()-1}/>);});
  expect(screen.getByRole('status').textContent).toContain(label);
  expect(screen.queryByText(/员工机|核实店铺和电脑状态|重新查看进度/)).toBeNull();
  expect(browserRegistration).toHaveBeenCalledTimes(state==='QUEUED'?1:0);
});

it('插件登记未完成、读取失败、确认已登记按进度轮询分别显示',async()=>{
  vi.useFakeTimers();
  vi.mocked(readReviewCollection).mockImplementation(async()=>({...item('QUEUED'),execution_device:'browser' as const,
    employee_id:props.actorId,brand_id:props.brandId,task_id:props.taskId,execution_id:'exec'}));
  vi.mocked(browserRegistration).mockResolvedValueOnce('missing').mockRejectedValueOnce(Error()).mockResolvedValue('registered');
  await act(async()=>{render(<EmployeeReviewProgress {...props}/>);});
  expect(screen.getByRole('status').textContent).toContain('核对自动执行登记');
  expect(document.title).not.toContain('等待浏览器插件接单');
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(screen.getByRole('status').textContent).toContain('暂时无法确认插件是否已登记');
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(screen.getByRole('status').textContent).toContain('等待浏览器插件接单');
});
it('领取前不显示正在执行，归档完成后显示真实差异并停止读取',async()=>{
  vi.useFakeTimers();
  const read=vi.mocked(readReviewCollection).mockResolvedValueOnce(item('QUEUED')).mockResolvedValueOnce(item('RUNNING'))
    .mockResolvedValueOnce(item('ARCHIVE_PENDING')).mockResolvedValue(item('COMPLETED'));
  await act(async()=>{render(<EmployeeReviewProgress {...props}/>);});
  expect(screen.getByRole('status').textContent).toBe('等待员工机领取');
  expect(read.mock.calls[0][0]).toEqual({actorId:'owner',brandId:props.brandId,view:'employee'});
  for(const label of ['正在采集商品 · 15 / 300','正在归档结果','复查完成，发现差异或冲突']){
    await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
    expect(screen.getByRole('status').textContent).toBe(label);
  }
  expect(screen.getByText('查看结果文件')).toBeTruthy();
  await act(async()=>{await vi.advanceTimersByTimeAsync(12000);});
  expect(read).toHaveBeenCalledTimes(4);
});
it('错误时保留手动刷新且卸载立即终止在途读取',async()=>{
  const read=vi.mocked(readReviewCollection).mockRejectedValueOnce(Error()).mockReturnValue(new Promise(()=>{}));
  const view=render(<EmployeeReviewProgress {...props}/>);
  await screen.findByRole('alert');
  await act(async()=>screen.getByRole('button').click());
  view.unmount();
  expect(read.mock.calls[1][2]?.aborted).toBe(true);
});
it('授权过期、登录失效和失败不误报运行中',()=>{
  expect(reviewStep(item('QUEUED'),true)).toContain('尚未确认');
  expect(reviewStep(item('AUTH_EXPIRED'),false)).toContain('登录');
  expect(reviewStep(item('FAILED'),false)).toContain('失败');
});
it('等待本人登录时优先展示商家页面操作，即使原状态仍为已领取或等待员工确认',()=>{
  for(const state of ['RUNNING','CLAIMED','WAITING_FOR_USER','QUEUED']){
    const task=item(state);
    task.collection.state='WAITING_LOGIN';
    expect(reviewStep(task,false)).toContain('商家页面完成登录');
  }
});
it('商家等待本人登录时继续读回，完成后恢复原任务的采集进度',async()=>{
  vi.useFakeTimers();
  const login=item('AUTH_EXPIRED');
  login.collection.state='WAITING_LOGIN';
  vi.mocked(readReviewCollection).mockResolvedValueOnce(login).mockResolvedValue(item('RUNNING'));
  await act(async()=>{render(<EmployeeReviewProgress {...props}/>);});
  expect(screen.getByRole('status').textContent).toContain('商家页面完成登录');
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(screen.getByRole('status').textContent).toBe('正在采集商品 · 15 / 300');
});
it('手动确认码兑换期结束后仍按服务端有效授权轮询同店排队任务',async()=>{
  vi.useFakeTimers();
  vi.mocked(readReviewCollection).mockResolvedValueOnce({...item('QUEUED'),start_status:'STORE_BUSY'}).mockResolvedValue(item('CLAIMED'));
  await act(async()=>{render(<EmployeeReviewProgress {...props} expires={Date.now()-1}/>);});
  expect(screen.getByRole('status').textContent).toContain('同店有任务占用');
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(screen.getByRole('status').textContent).toBe('员工机已领取');
});
it('员工机等登录不因兑换期限停止轮询，完成后关闭恢复入口',async()=>{
  vi.useFakeTimers();
  const task={...item('QUEUED'),employee_id:props.actorId,brand_id:props.brandId,task_id:props.taskId,execution_id:'exec',start_status:'MANUAL' as const};
  task.collection.state='WAITING_LOGIN';
  vi.mocked(readReviewCollection).mockResolvedValueOnce(task).mockResolvedValue(item('COMPLETED'));
  await act(async()=>{render(<EmployeeReviewProgress {...props} expires={Date.now()-1}/>);});
  expect(screen.getByRole('status').textContent).toContain('商家页面完成登录');
  expect(screen.getByRole('button',{name:'核实店铺和电脑状态'})).toBeTruthy();
  expect(screen.queryByText('重新查看进度')).toBeNull();
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(screen.getByText('查看结果文件')).toBeTruthy();
  expect(screen.queryByText('核实店铺和电脑状态')).toBeNull();
});
it('登录只恢复站内结果地址，不保留其他参数',()=>{
  const search='?brand_id='+props.brandId+'&task_id='+props.taskId;
  rememberReviewResult(search+'&next=https://example.invalid');
  expect(pendingReviewResult()).toBe('/workspace/review-result'+search);
  rememberReviewResult('?brand_id=test&task_id=other');
  expect(pendingReviewResult()).toBeNull();
});
