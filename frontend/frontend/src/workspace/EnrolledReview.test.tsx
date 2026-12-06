import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import EnrolledReview from './EnrolledReview';
import type { Shop } from './reviewEnrollment';

vi.mock('../api/http.js',async original=>({...await original<typeof import('../api/http.js')>(),csrfValue:()=> 'fixture-csrf'}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const shop:Shop={tool:'rapido',brand_id:'fixture-brand',application_id:'fixture-app',shop_id:'fixture-shop',label:'测试店铺'};
const task={...shop,employee_id:'fixture-employee',operation:'coupon',task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),state:'PREPARED'};
const actions=['view','execute','file.upload'];

it.each([true,false])('按原任务取回采集单并核对标准摘要（匹配 %s）',async matching=>{
  const transport=vi.fn(async(path:string,options:RequestInit)=>{
    if(path.includes('/tasks?'))return Response.json({items:[task]});
    if(path.endsWith('/'+task.task_id))return Response.json(task);
    if(!path.endsWith('/'+task.task_id+'/resume'))throw Error('意外创建了新任务');
    expect(options.method).toBe('POST');
    expect(options.body).toBeUndefined();
    expect(new Headers(options.headers).has('X-CSRF-Token')).toBe(true);
    return Response.json({...task,standard_sha256:matching?task.standard_sha256:'c'.repeat(64),coupon_ids:['123456']});
  });
  vi.stubGlobal('fetch',transport);
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={actions} onDenied={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:/优惠券核对 · aaaaaaaa/}));
  fireEvent.click(await screen.findByRole('button',{name:'取回原任务采集单'}));
  if(matching)expect(await screen.findByRole('button',{name:'下载优惠券采集单'})).toBeTruthy();
  else {
    expect((await screen.findByRole('alert')).textContent).toContain('采集单与所选任务不符');
    expect(screen.queryByRole('button',{name:'下载优惠券采集单'})).toBeNull();
  }
});

it('查看权限可读历史且无提交控件，其他员工的任务不可打开',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[{...task,employee_id:'other'}]})));
  render(<EnrolledReview shops={[shop]} employee={task.employee_id} actions={['view']} onDenied={()=>{}}/>);
  expect((await screen.findByRole('alert')).textContent).toContain('任务记录与当前品牌或员工不符');
  expect(screen.queryByRole('button',{name:/创建任务|aaaaaaaa/})).toBeNull();
});
