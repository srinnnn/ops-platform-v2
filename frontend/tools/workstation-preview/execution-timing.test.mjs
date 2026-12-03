import test from 'node:test';
import assert from 'node:assert/strict';
import {executionTiming} from './execution-timing.mjs';

test('uses Beijing date at completion and samples each metric independently',()=>{
  const query=new URLSearchParams({from:'2026-12-03',to:'2026-12-03',brand_id:'a'});
  const rows=[
    {brand:'a',finishedAt:'2026-12-02T16:00:00Z',timing:{executionMs:0,deliveryMs:120}},
    {brand:'a',deliveryFinishedAt:'2026-12-03T15:59:59Z',timing:{deliveryMs:200}},
    {brand:'a',finishedAt:'2026-12-03T16:00:00Z',timing:{executionMs:999}},
    {brand:'b',finishedAt:'2026-12-02T16:00:00Z',timing:{deliveryMs:999}},
  ];
  const report=executionTiming(query,rows);
  assert.equal(report.execution_count,1);assert.equal(report.execution_avg_ms,0);
  assert.equal(report.delivery_count,2);assert.equal(report.delivery_avg_ms,160);
  assert.equal(executionTiming(query,[]).delivery_avg_ms,null);
  query.set('from','2026-02-31');assert.equal(executionTiming(query,rows),null);
});
