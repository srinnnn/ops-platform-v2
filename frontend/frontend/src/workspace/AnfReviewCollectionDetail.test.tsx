import {act,cleanup,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {browserRegistration} from '../api/anfBrowserJobs';
import type {ReviewCollection} from '../api/reviewCollections';
import {CollectionDetail} from './AnfReviewCollectionDetail';

vi.mock('../api/anfBrowserJobs',()=>({browserRegistration:vi.fn()}));
vi.mock('./ReviewInputDetail',()=>({default:()=>null}));
vi.mock('./ReviewResultDetail',()=>({default:()=>null}));
vi.mock('./ReviewCollectionFiles',()=>({default:()=>null}));
vi.mock('./TaskNotificationHistory',()=>({default:()=>null}));
afterEach(()=>{cleanup();vi.resetAllMocks();});

const task={
  module_id:'P4',application_id:'p4-anf-hco-review',brand_id:'e4df136a99874a164cf5910e8f8921c9',
  employee_id:'owner',task_id:'task-1',execution_id:'exec-1',execution_device:'browser',revision:1,
  state:'QUEUED',review_outcome:'UNKNOWN',collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'},
} as ReviewCollection;

it('原建单页刷新核对本人登记，重新登记期间不沿用旧提示，成功时复用已核实的回执',async()=>{
  vi.mocked(browserRegistration).mockResolvedValue('missing');
  const view=render(<CollectionDetail task={task} actorId="owner"/>);
  await screen.findByText(/插件尚未登记.*核对并继续原任务/);
  expect(screen.queryByText(/等待浏览器插件接单|排队中/)).toBeNull();
  view.rerender(<CollectionDetail task={task} actorId="owner" registration="checking"/>);
  expect(screen.getByText('正在核对插件执行登记…')).toBeTruthy();
  view.rerender(<CollectionDetail task={task} actorId="owner" registration="registered"/>);
  expect(screen.getByText(/等待浏览器插件接单/)).toBeTruthy();
  expect(browserRegistration).toHaveBeenCalledTimes(1);
});

it('跨账号不查询，原任务滞后的回执不能覆盖后续任务',async()=>{
  let resolve!:(status:'registered')=>void;
  vi.mocked(browserRegistration).mockImplementation(()=>new Promise(done=>{resolve=done;}));
  const view=render(<CollectionDetail task={task} actorId="owner"/>);
  view.rerender(<CollectionDetail task={{...task,employee_id:'other',task_id:'task-2'}} actorId="owner"/>);
  expect(vi.mocked(browserRegistration).mock.calls[0][1].aborted).toBe(true);
  await act(async()=>resolve('registered'));
  expect(screen.getByText(/暂时无法确认插件是否已登记/)).toBeTruthy();
  expect(browserRegistration).toHaveBeenCalledTimes(1);
});

it('合成联调与真实查询区分，只有本人或管理员可核实员工机占用',()=>{
  const review:ReviewCollection={...task,execution_device:undefined,start_status:'STORE_BUSY',
    collection_source_mode:'SIT_SYNTHETIC_ACCEPTANCE',collection:{
      source_state:'AVAILABLE',schema_version:1,state:'RUNNING',phase:'PRODUCTS',source:'DATA_QUERY',
      updated_at:'2026-12-01T00:00:00Z',started_at:null,finished_at:null,error_code:null,
      products:{records:1,total:2,pages:1,complete:false},
      activities:{records:null,total:null,complete:null,details_read:null,details_total:null}}};
  const view=render(<CollectionDetail task={review} actorId="owner"/>);
  expect(screen.getByText(/同店有任务占用/)).toBeTruthy();
  expect(screen.getByText('SIT合成联调')).toBeTruthy();
  expect(screen.queryByText('业务系统查询')).toBeNull();
  expect(screen.getByRole('button',{name:'核实店铺和电脑状态'})).toBeTruthy();
  view.rerender(<CollectionDetail task={{...review,collection_source_mode:undefined}} actorId="other"/>);
  expect(screen.getByText('业务系统查询')).toBeTruthy();
  expect(screen.queryByText('核实店铺和电脑状态')).toBeNull();
  view.rerender(<CollectionDetail task={review} actorId="admin" admin/>);
  expect(screen.getByText('核实店铺和电脑状态')).toBeTruthy();
  view.rerender(<CollectionDetail task={task} actorId="admin" admin/>);
  expect(screen.queryByText('核实店铺和电脑状态')).toBeNull();
  expect(browserRegistration).not.toHaveBeenCalled();
});
