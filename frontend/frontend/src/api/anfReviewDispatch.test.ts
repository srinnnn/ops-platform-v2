import {it,expect,vi} from 'vitest';
import {collectDueReviews} from './anfReviewDispatch';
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
