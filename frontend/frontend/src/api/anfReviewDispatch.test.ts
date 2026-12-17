import {it,expect,vi} from 'vitest';
import {collectDueReviews,listenForBrowserReviews} from './anfReviewDispatch';
import {checkBrowserPlugin,reconnect} from '../workspace/AnfBrowserComparison';
import {listJobs,type Job} from './anfBrowserJobs';
vi.mock('./anfBrowserJobs',()=>({listJobs:vi.fn()}));
vi.mock('../workspace/AnfBrowserComparison',()=>({checkBrowserPlugin:vi.fn(),reconnect:vi.fn()}));

it('仅接收中台已派发的正式排队任务，旧单、过期未派发计划和在途任务均不主动重领',async()=>{
  const due={status:'QUEUED',execution_id:'active'} as Job;
  vi.mocked(checkBrowserPlugin).mockResolvedValue(true);
  vi.mocked(listJobs).mockResolvedValueOnce([
    {...due,execution_id:undefined}, {...due,scheduled_for:'2020-01-01T00:00:00Z'},
    {...due,status:'RUNNING'}, {...due,status:'CANCELLED'}, due
  ]).mockResolvedValueOnce([]);
  vi.mocked(reconnect).mockResolvedValue(true);
  const ctrl=new AbortController();
  await collectDueReviews(ctrl.signal);
  expect(reconnect).toHaveBeenCalledExactlyOnceWith(due,ctrl.signal);
});
it('插件未连接不查询任务，避免占用其他工作台',async()=>{
  vi.clearAllMocks();
  vi.mocked(checkBrowserPlugin).mockResolvedValue(false);
  await collectDueReviews(new AbortController().signal);
  expect(listJobs).not.toHaveBeenCalled();
});

it('多个工作站同时连接或恢复联网仅由持锁窗口核对，退出后停止监听',async()=>{
  vi.clearAllMocks();
  const due={status:'QUEUED',execution_id:'one'} as Job;
  vi.mocked(checkBrowserPlugin).mockResolvedValue(true);
  vi.mocked(listJobs).mockResolvedValueOnce([due]).mockResolvedValue([]);
  vi.mocked(reconnect).mockResolvedValue(true);
  let active = false;
  const requests:Promise<void>[] = [];
  const request = vi.fn((name:string, options:LockOptions, callback:LockGrantedCallback<void>) => {
    expect([name,options]).toEqual(['portal-anf-dispatch',{ifAvailable:true}]);
    const granted = !active;
    if (granted) active=true;
    const pending = Promise.resolve(callback(granted ? {name,mode:'exclusive'} : null))
      .then(()=>{ if(granted) active=false; });
    requests.push(pending);
    return pending;
  });
  const original = Object.getOwnPropertyDescriptor(navigator,'locks');
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request}});
  const first=listenForBrowserReviews(), second=listenForBrowserReviews();
  try {
    window.dispatchEvent(new Event('online'));
    await Promise.all(requests);
    expect(request).toHaveBeenCalledTimes(2);
    expect(listJobs).toHaveBeenCalledTimes(2);
    expect(reconnect).toHaveBeenCalledTimes(1);
    first?.();
    window.dispatchEvent(new Event('online'));
    await Promise.all(requests);
    expect(request).toHaveBeenCalledTimes(3);
    second?.();
    window.dispatchEvent(new Event('online'));
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    first?.(); second?.();
    if(original) Object.defineProperty(navigator,'locks',original);
    else Reflect.deleteProperty(navigator,'locks');
  }
});
