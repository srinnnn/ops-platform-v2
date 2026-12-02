import React from 'react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import ReviewSchedules from './ReviewSchedules';
import {bioreBrand} from '../api/p4';
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('opens the original review and reads the cancellation back',async()=>{
  let status='SCHEDULED';
  vi.stubGlobal('fetch',async(path:string,init:RequestInit)=>{
    if(init.method==='POST'){
      expect(path).toBe('/api/core/v1/automation/my-review-schedules/s1/cancellations');status='CANCELLED';
    }
    return Response.json({items:[{schedule_id:'s1',task_id:'t1',brand_id:bioreBrand,application_id:'p4-biore-review',due_at:'2035-01-01T00:00:00Z',status}]});
  });
  render(<MemoryRouter><ReviewSchedules/></MemoryRouter>);
  expect((await screen.findByRole('link')).getAttribute('href')).toBe('/workspace/p4?brand_id='+bioreBrand+'&task_id=t1');
  fireEvent.click(screen.getByText('取消复查计划'));await screen.findByText(/已取消/);
  expect(screen.queryByText('取消复查计划')).toBeNull();
});
