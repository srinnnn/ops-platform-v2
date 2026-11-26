// @vitest-environment jsdom
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {expect,it,vi} from 'vitest';
import {CollectionStatus} from './collection_status';

it('shows a waiting hint instead of invented progress, then stops timing at failure',async()=>{
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  vi.useFakeTimers();vi.setSystemTime(100000);
  document.body.innerHTML='<div id="root"></div>';const root=createRoot(document.getElementById('root')!);
  try{
    await act(async()=>root.render(<CollectionStatus stage="collecting" startedAt={100000}
      progress={{mini_program:{channel:'mini_program',phase:'identity',updatedAt:100000}}}/>));
    expect(document.querySelector('progress')?.hasAttribute('value')).toBe(false);
    await act(async()=>vi.advanceTimersByTime(16000));
    expect(document.body.textContent).toContain('后台已 16 秒未返回新的进度');
    await act(async()=>root.render(<CollectionStatus stage="error" startedAt={100000} endedAt={117000} progress={{}}/>));
    await act(async()=>vi.advanceTimersByTime(10000));
    expect(document.body.textContent).toContain('已用时 0 分 17 秒');
    expect(document.body.textContent).toContain('本次核验未完成');
  }finally{await act(async()=>root.unmount());vi.useRealTimers();}
});
