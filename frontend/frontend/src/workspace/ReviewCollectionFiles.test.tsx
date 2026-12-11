import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,render,screen} from '@testing-library/react';
import ReviewCollectionFiles from './ReviewCollectionFiles';
import type {ReviewCollection} from '../api/reviewCollections';
vi.mock('./ReviewArchive',()=>({FileDownload:({label,storageKey,reason}:{label:string;storageKey:string;reason:string})=><button data-storage={storageKey} data-reason={reason}>{'下载'+label}</button>}));
const task=()=>({task_id:'synthetic-task',employee_id:'owner',brand_id:'brand',application_id:'p4-anf-hco-review',
 file_archive:{state:'PENDING',inputs:{state:'VERIFIED',files:[{file_id:'input-id'}]},output:{state:'PENDING',files:[{file_id:'output-id'}]}}} as ReviewCollection);
afterEach(cleanup);
it('独立已核验文件才可下载，未确认结果不会变成可下载',()=>{
  render(<ReviewCollectionFiles task={task()} actorId="current-actor"/>);
  expect(screen.getByRole('button',{name:'下载原表'})).toBeTruthy();expect(screen.queryByRole('button',{name:'下载结果包'})).toBeNull();
  expect(screen.getByText('归档结果待核实')).toBeTruthy();
});
it('同一Core下载组件按当前操作者及任务隔离授权键，审计理由不冒充任务本人',()=>{
  const {rerender}=render(<ReviewCollectionFiles task={task()} actorId="admin-1"/>);
  const first=screen.getByRole('button',{name:'下载原表'}).getAttribute('data-storage');
  expect(screen.getByRole('button',{name:'下载原表'}).getAttribute('data-reason')).toBe('核对复查任务的原表');
  rerender(<ReviewCollectionFiles task={task()} actorId="owner"/>);
  expect(screen.getByRole('button',{name:'下载原表'}).getAttribute('data-storage')).not.toBe(first);
});
it('重复引用或缺失文件不允许下载',()=>{
  const value=task();value.file_archive!.output!.files=[{file_id:'input-id'}];
  const {rerender}=render(<ReviewCollectionFiles task={value} actorId="actor"/>);
  expect(screen.getByRole('alert')).toBeTruthy();expect(screen.queryByRole('button')).toBeNull();
  rerender(<ReviewCollectionFiles task={{...task(),file_archive:undefined}} actorId="actor"/>);
  expect(screen.queryByRole('button')).toBeNull();
});
