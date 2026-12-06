import React from 'react';
import {afterEach, expect, it} from 'vitest';
import {cleanup,render,screen} from '@testing-library/react';
import {EffortTrend,EffortContributions} from './EffortBreakdown';

afterEach(cleanup);
it('按上海周一展示累计值，跨缺样本周断线并保留负节省',()=>{
  const weeks=[
    {week_start:'2025-12-29',sample_count:1,saved_ms:10000,cumulative_saved_ms:10000},
    {week_start:'2026-01-05',sample_count:1,saved_ms:-12000,cumulative_saved_ms:-2000},
    {week_start:'2026-01-19',sample_count:1,saved_ms:2000,cumulative_saved_ms:0},
  ];
  const view=render(<EffortTrend weeks={weeks} count={3} saved={0}/>);
  const svg=screen.getByRole('img',{name:'累计节省人工工时趋势'});
  expect(svg.querySelectorAll('circle')).toHaveLength(3);
  expect(svg.querySelector('.effort-line')?.getAttribute('d')).toMatch(/^M[^L]+L[^M]+M/);
  expect(svg.querySelector('desc')?.textContent).toContain('2026-01-05 当周累计 增加 2 秒');
  view.rerender(<EffortTrend weeks={weeks.map((w,i)=>i===1?{...w,cumulative_saved_ms:0}:w)} count={3} saved={0}/>);
  expect(screen.queryByRole('img')).toBeNull();
});
it('按确认版顺序显示四域，将观察到的零节省与无样本区分',()=>{
  const groups=[{module_id:'P4',sample_count:2,saved_ms:-2000},{module_id:'P1',sample_count:1,saved_ms:0}];
  const view=render(<EffortContributions groups={groups} count={3} saved={-2000} moduleId=""/>);
  expect([...view.container.querySelectorAll('strong')].map(n=>n.textContent)).toEqual(['数据工作台','素材工作台','配置工作台','复查工作台']);
  expect([...view.container.querySelectorAll('b')].map(n=>n.textContent)).toEqual(['0 秒','—','—','增加 2 秒']);
  view.rerender(<EffortContributions groups={groups} count={3} saved={-2000} moduleId="P4"/>);
  expect(screen.getByText('暂无可核验的分业务域人工工时明细。')).toBeTruthy();
});
