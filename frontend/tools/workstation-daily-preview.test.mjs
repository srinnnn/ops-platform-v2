import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDailyPreview } from './workstation-preview/daily-preview.mjs';

test('fixed samples reach the real pipeline and return its blocked result only to the submitter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daily-preview-test-'));
  const storePath = join(root,'jobs.json');
  const handle = createDailyPreview({ storePath });
  const server = createServer((req,res) => handle(req,res,new URL(req.url,'http://localhost'),
    (v,status=200) => { res.writeHead(status, { 'content-type':'application/json' });res.end(JSON.stringify(v)); },
    {employee:req.headers['x-owner'] || 'a', canExecute:req.headers['x-view-only'] !== 'true'}));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(storePath,{ force:true });
    await rmdir(root);
  });
  const base = 'http://127.0.0.1:'+server.address().port+'/p1/f394db42f21dc0b14546113c6bad3224/p1-biore-daily-report/';
  const form = new FormData();
  form.set('report_date','2035-01-08');
  for (const name of ['template.xlsx','page.json','core.xlsx','rank.xlsx','orders.xlsx','children.xlsx']) {
    const file = await fetch(base+'samples/'+name);
    assert.equal(file.status,200);
    form.append(name === 'template.xlsx' ? 'template' : name === 'page.json' ? 'page_input' : 'inputs', await file.blob(), name);
  }
  const headers = {'x-csrf-token':'sample-token',cookie:'__Host-ops-core-csrf=sample-token','idempotency-key':'test'};
  const post = extra => fetch(base+'api/runs',{method:'POST',body:form,headers:{...headers,...extra}});
  assert.equal((await post({'x-view-only':'true'})).status,403);
  assert.equal((await post({'x-csrf-token':'bad'})).status,403);
  const response = await post({});
  assert.equal(response.status,202);
  const job = await response.json();
  assert.equal(job.state,'failed');
  assert.ok(job.issues.some(i => i.message.includes('sku_mapping_adjustments.yaml')));
  assert.deepEqual(Object.keys(job.downloads).sort(),['exceptions','manifest']);
  assert.equal((await (await post({})).json()).job_id,job.job_id);
  assert.equal((await (await fetch(base+'api/runs')).json()).length,1);
  assert.deepEqual(await (await fetch(base+'api/runs',{headers:{'x-owner':'b'}})).json(),[]);
  const file = base+'api/runs/'+job.job_id+'/files/exceptions';
  const auth = await fetch(file+'/access-authorizations',{method:'POST',headers});
  const id = (await auth.json()).authorization_id;
  const result = await fetch(file+'?authorization_id='+id);
  assert.equal(Buffer.from(await result.arrayBuffer()).subarray(0,2).toString(),'PK');
  assert.equal((await fetch(file+'?authorization_id='+id,{headers:{'x-owner':'b'}})).status,404);
  form.set('page_input',new Blob(['{}']),'page.json');
  assert.equal((await post({})).status,422);
});
