import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAnfPreview } from './workstation-preview/anf-preview.mjs';

test('ANF sample uses the calculation worker, survives restart and isolates owners',async t => {
  const dir = await mkdtemp(join(tmpdir(),'anf-daily-'));
  const storePath = join(dir,'receipts.json');
  let handle = createAnfPreview({storePath});
  const server = createServer(async (req,res) => {
    const json = (value,status=200) => { res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value)); };
    const employee = req.headers['x-preview-owner'] || 'employee-a';
    if (!await handle(req,res,new URL(req.url,'http://localhost'),json,{employee,canExecute:employee!=='viewer'})) json({},404);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(storePath, {force:true});
    await rm(storePath+'.sample.json',{force:true});
    await rmdir(dir);
  });
  const origin = 'http://127.0.0.1:'+server.address().port;
  const samples = origin+'/__fixture/anf/';
  const base = origin+'/p1/store-anf/p1-anf-hco-daily-report/api/daily-reports';
  const manifest = await (await fetch(samples+'manifest.json')).json();
  const data = new FormData();
  data.set('manifest', JSON.stringify(manifest));
  const slots = ['traffic','orders','refunds','prior-traffic','prior-orders'];
  for (const slot of slots) data.set(slot,await (await fetch(samples+slot+'.xlsx')).blob(),slot+'.xlsx');
  const post = (owner,key) => fetch(base,{method:'POST',body:data,headers:{'Idempotency-Key':key,'x-preview-owner':owner}});
  assert.equal((await post('viewer','batch')).status,403);
  const [first,replay] = await Promise.all([post('a','batch'),post('a','batch')]);
  assert.equal(first.status,200);
  const row = await first.json();
  assert.equal((await replay.json()).task_id,row.task_id);
  assert.equal(row.archive_status,'ARCHIVED');
  assert.equal(row.state,'COMPLETED');
  assert.equal(Number(row.results.current.sales),50.10);
  assert.match(row.report_text,/【ANF取消后补充】/);
  assert.equal((await fetch(base+'/'+row.task_id)).status,404);
  handle = createAnfPreview({storePath});
  assert.equal((await (await fetch(base,{headers:{'x-preview-owner':'a'}})).json()).items[0].report_text,row.report_text);
  assert.equal((await (await post('a','batch')).json()).task_id,row.task_id);
  data.set('orders',new Blob(['other']),'orders.xlsx');
  assert.equal((await post('a','second')).status,422);
});
